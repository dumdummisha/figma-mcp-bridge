import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ToolError } from '@dumdummisha/mcp-kit'
import { connectInMemory, createCliStubs, PNG_BYTES } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'

import { type BridgeStatus } from '../src/bridge.js'
import { BRIDGE_PORT } from '../src/protocol.js'
import { FigmaApi, verifyToken } from '../src/rest/api.js'
import { cacheDirectory } from '../src/rest/config.js'
import { FigmaFiles } from '../src/rest/files.js'
import { createServer, loadGuide } from '../src/server.js'
import { FILE_KEY, renderOf, startFigmaStandIn } from './figma-stand-in.js'

const TOKEN = 'figd_example-token'

// claude for describe: reads the one stream-json user message the vision call sends and answers with the node each
// attached image carries (its trailing bytes, see renderOf), the nodes the legend names and the request.
const DESCRIBING_CLAUDE = `let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const blocks = JSON.parse(input.trim()).message.content
  const text = blocks.find((block) => block.type === 'text').text
  const images = blocks
    .filter((block) => block.type === 'image')
    .map((block) => Buffer.from(block.source.data, 'base64').subarray(${PNG_BYTES.length}).toString())
  const legend = [...text.matchAll(/\\(node ([^)]+)\\)/g)].map((match) => match[1])
  const request = text.slice(text.indexOf('Request: ') + 'Request: '.length)
  const result = 'images ' + images.join(',') + ' legend ' + legend.join(',') + ' asked ' + request
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result }) + '\\n')
})`

const skills = await loadGuide()
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const idleBridge = {
  status: (): Promise<BridgeStatus> => Promise.resolve({ role: 'hub', port: BRIDGE_PORT, sessions: [] }),
  request: () => Promise.reject(new Error('the reading tools never reach the bridge')),
}

// The real factory over an in-memory pair, its reader pointed at a stand-in for Figma's REST API, with a private cache
// and working folder per test.
const connectReader = async (readToken: (signal: AbortSignal) => Promise<string> = () => Promise.resolve(TOKEN)) => {
  const standIn = await startFigmaStandIn((cleanup) => cleanups.push(cleanup))
  const root = mkdtempSync(join(tmpdir(), 'misha-figma-reader-'))
  cleanups.push(() => Promise.resolve(rmSync(root, { recursive: true, force: true })))
  const cache = join(root, 'cache')

  const files = new FigmaFiles({
    api: new FigmaApi({ baseUrl: standIn.baseUrl, readToken, cacheDirectory: () => cache }),
    workingDirectory: root,
    cacheDirectory: () => cache,
  })

  const client = await connectInMemory(
    () =>
      createServer(idleBridge, { files, tokenStatus: () => Promise.resolve({ file: 'x', state: 'stored' }) }, skills),
    (cleanup) => cleanups.push(cleanup)
  )

  return { client, standIn, cache, root }
}

const textOf = (result: Awaited<ReturnType<Client['callTool']>>): string => {
  const [block] = result.content

  return block?.type === 'text' ? block.text : ''
}

const errorOf = (result: Awaited<ReturnType<Client['callTool']>>): { message: string; code?: string } =>
  (JSON.parse(textOf(result)) as { error: { message: string; code?: string } }).error

describe('[rest] Reading tools - over a Figma stand-in', () => {
  it('should outline a file from a pasted URL with the token, then answer the same call from the cache', async () => {
    // Arrange
    const { client, standIn, cache } = await connectReader()
    const url = `https://www.figma.com/design/${FILE_KEY}/Example`

    // Act
    const first = await client.callTool({ name: 'figma_outline', arguments: { file: url } })
    const second = await client.callTool({ name: 'figma_outline', arguments: { file: url } })

    // Assert
    expect(first.isError).not.toBe(true)
    expect(textOf(first)).toContain('0:1 "Designs" · 1 sections')
    expect(textOf(second)).toBe(textOf(first))

    expect(standIn.requests.map(({ path, token }) => [path, token]).toSorted()).toStrictEqual([
      [`/v1/files/${FILE_KEY}`, TOKEN],
      [`/v1/files/${FILE_KEY}/meta`, TOKEN],
    ])

    expect(readdirSync(join(cache, FILE_KEY, 'api'))).toHaveLength(2)
  })

  it('should render a section in batches of 25, name the files in reading order and attach the first six', async () => {
    // Arrange
    const { client, standIn, cache } = await connectReader()

    // Act
    const result = await client.callTool({
      name: 'figma_render',
      arguments: { file: FILE_KEY, parent: '1:1', size: '393x852', scale: 2, includeImages: true },
    })

    // Assert
    const imageCalls = standIn.requests.filter(({ path }) => path.startsWith('/v1/images/'))
    const folder = join(cache, FILE_KEY, 'renders', 'onboarding-flow-1-1')

    expect(result.isError).not.toBe(true)
    // The two batches go out in parallel, so they are compared by content, not by arrival.
    const screens = (from: number, to: number): string =>
      Array.from({ length: to - from + 1 }, (_, offset) => `2:${from + offset}`).join(',')

    expect(imageCalls.map(({ query }) => [query.ids, query.scale]).toSorted()).toStrictEqual([
      [screens(1, 25), '2'],
      [screens(26, 30), '2'],
    ])

    expect(imageCalls.every(({ token }) => token === TOKEN)).toBe(true)

    // Render downloads come from storage URLs, which never receive the token.
    expect(standIn.requests.filter(({ path }) => path.startsWith('/render/')).map(({ token }) => token)).toStrictEqual(
      Array.from({ length: 30 }, () => undefined)
    )

    expect(readdirSync(folder).slice(0, 2)).toStrictEqual(['01-screen-1-2-1.png', '02-screen-2-2-2.png'])
    expect(textOf(result)).toContain(`Rendered 30/30 as png @2x → ${folder}`)

    expect(result.content.slice(1)).toStrictEqual(
      ['2:1', '2:2', '2:3', '2:4', '2:5', '2:6'].map((id) => ({
        type: 'image',
        data: renderOf(id).toString('base64'),
        mimeType: 'image/png',
      }))
    )
  })

  it('should describe the renders with one vision call per ten images on the model the call names', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('claude', DESCRIBING_CLAUDE)
    const { client } = await connectReader()

    // Act
    const result = await client.callTool({
      name: 'figma_render',
      arguments: {
        file: FILE_KEY,
        nodes: '2:1,2:2,2:3,2:4,2:5,2:6,2:7,2:8,2:9,2:10,2:11,2:12',
        describe: 'Which screen asks for a name?',
        describeModel: 'claude-haiku-5-5',
      },
    })

    // Assert
    const calls = stubs.calls('claude')

    expect(result.isError).not.toBe(true)
    expect(result.content).toStrictEqual([{ type: 'text', text: expect.any(String) }])

    expect(calls.map((args) => args[args.indexOf('--model') + 1])).toStrictEqual([
      'claude-haiku-5-5',
      'claude-haiku-5-5',
    ])

    expect(textOf(result)).toContain('### Described by claude-haiku-5-5 (medium)')

    expect(textOf(result)).toContain(
      '#### Images 1-10\n\nimages 2:1,2:2,2:3,2:4,2:5,2:6,2:7,2:8,2:9,2:10 legend 2:1,2:2,2:3,2:4,2:5,2:6,2:7,2:8,2:9,2:10 ' +
        'asked Which screen asks for a name?'
    )

    expect(textOf(result)).toContain(
      '#### Images 11-12\n\nimages 2:11,2:12 legend 2:11,2:12 asked Which screen asks for a name?'
    )
  })

  it('should refuse describe without a model in a client that has no default, before asking Figma', async () => {
    // Arrange
    const { client, standIn } = await connectReader()

    // Act
    const result = await client.callTool({
      name: 'figma_render',
      arguments: { file: FILE_KEY, nodes: '2:1', describe: 'What is this?' },
    })

    // Assert
    expect(result.isError).toBe(true)
    const { code, message } = errorOf(result)

    expect(code).toBe('VALIDATION_ERROR')
    expect(message).toMatch(/^No default vision model for the MCP client "test"\. Pass `describeModel`: /u)
    expect(message).not.toContain('`model`')
    expect(standIn.requests).toStrictEqual([])
  })

  it('should pass on a missing personal access token as the error the token reader gives', async () => {
    // Arrange
    const missing = new ToolError(
      'figma_outline, figma_inspect and figma_render need a Figma personal access token',
      'AUTH_MISSING'
    )

    const { client, standIn } = await connectReader(() => Promise.reject(missing))

    // Act
    const result = await client.callTool({ name: 'figma_inspect', arguments: { file: FILE_KEY, node: '2:1' } })

    // Assert
    expect(errorOf(result)).toStrictEqual({ code: 'AUTH_MISSING', message: missing.message })
    expect(standIn.requests).toStrictEqual([])
  })

  it('should stop at a rejected token with the login steps, naming it apart from the bridge token', async () => {
    // Arrange
    const { client, standIn } = await connectReader()
    standIn.queue.push({ status: 401, body: { status: 401, err: 'Invalid token' } })

    // Act
    const result = await client.callTool({ name: 'figma_inspect', arguments: { file: FILE_KEY, node: '2:1' } })

    // Assert
    const error = errorOf(result)

    expect(error.code).toBe('AUTH_INVALID')
    expect(error.message).toMatch(/^Figma rejected the personal access token \(Invalid token\)\. STOP/u)
    expect(error.message).toContain('file_content:read and file_metadata:read scopes')
    expect(error.message).toContain(' login')
    expect(error.message).toContain('not the bridge token the Figma plugin asks for')
    expect(error.message).not.toContain(TOKEN)
  })

  it('should sit out a short Retry-After once and then answer', async () => {
    // Arrange
    const { client, standIn } = await connectReader()

    standIn.queue.push({
      status: 429,
      body: { status: 429, err: 'Rate limit exceeded' },
      headers: { 'retry-after': '0' },
    })

    // Act
    const result = await client.callTool({ name: 'figma_inspect', arguments: { file: FILE_KEY, node: '2:1' } })

    // Assert
    expect(result.isError).not.toBe(true)
    expect(textOf(result)).toContain('## Screen 1 (FRAME 2:1) 393×852')

    expect(standIn.requests.map(({ path }) => path)).toStrictEqual([
      `/v1/files/${FILE_KEY}/nodes`,
      `/v1/files/${FILE_KEY}/nodes`,
    ])
  })

  it('should write a render to an outDir relative to the working folder', async () => {
    // Arrange
    const { client, root } = await connectReader()

    // Act
    const result = await client.callTool({
      name: 'figma_render',
      arguments: { file: FILE_KEY, nodes: '2:3', outDir: 'renders' },
    })

    // Assert
    expect(result.isError).not.toBe(true)
    expect(existsSync(join(root, 'renders', '01-screen-3-2-3.png'))).toBe(true)
  })
})

describe('[rest] Redirects - the token stays with Figma', () => {
  it('should follow no redirect with the token, on a tool read or on the token check', async () => {
    // Arrange - a redirect to another origin answers both requests
    const { client, standIn } = await connectReader()
    const elsewhere = await startFigmaStandIn((cleanup) => cleanups.push(cleanup))
    const redirect = { status: 302, body: {}, headers: { location: `${elsewhere.baseUrl}/v1/files/${FILE_KEY}/nodes` } }
    standIn.queue.push(redirect, redirect)

    // Act
    const read = await client.callTool({ name: 'figma_inspect', arguments: { file: FILE_KEY, node: '2:1' } })
    const check = verifyToken(standIn.baseUrl, TOKEN)

    // Assert
    expect(read.isError).toBe(true)
    await expect(check).rejects.toMatchObject({ code: 'CONNECTION_ERROR' })
    expect(elsewhere.requests).toStrictEqual([])
  })
})

// The two probes, in the order the check sends them: a file that does not exist, its metadata, then its content.
const NO_FILE = '0000000000000000000000'
const METADATA_PROBE = { path: `/v1/files/${NO_FILE}/meta`, query: {}, token: TOKEN }
const CONTENT_PROBE = { path: `/v1/files/${NO_FILE}`, query: { depth: '1' }, token: TOKEN }
const NOT_FOUND = { status: 404, body: { status: 404, err: 'Not found' } }

describe('[rest] Token check - verifyToken', () => {
  it.for<[string, { status: number; body: unknown }[], string | null, (typeof METADATA_PROBE)[]]>([
    [
      'should accept a token Figma lets read file metadata and content',
      [NOT_FOUND, NOT_FOUND],
      null,
      [METADATA_PROBE, CONTENT_PROBE],
    ],
    [
      'should refuse a token Figma does not know',
      [{ status: 401, body: { status: 401, err: 'Invalid token' } }],
      'AUTH_INVALID',
      [METADATA_PROBE],
    ],
    [
      'should refuse a token without the file metadata scope',
      [{ status: 403, body: { error: true, status: 403, message: 'Invalid scope: ["file_metadata:read"]' } }],
      'AUTH_INVALID',
      [METADATA_PROBE],
    ],
    [
      'should refuse a token without the file content scope',
      [NOT_FOUND, { status: 403, body: { error: true, status: 403, message: 'Invalid scope: ["file_content:read"]' } }],
      'AUTH_INVALID',
      [METADATA_PROBE, CONTENT_PROBE],
    ],
    [
      'should report a rate limit, not a bad token',
      [{ status: 429, body: { status: 429, err: 'Rate limit exceeded' } }],
      'RATE_LIMITED',
      [METADATA_PROBE],
    ],
  ])('%s', async ([, responses, code, expectedRequests]) => {
    // Arrange
    const standIn = await startFigmaStandIn((cleanup) => cleanups.push(cleanup))
    standIn.queue.push(...responses)

    // Act
    const checking = verifyToken(standIn.baseUrl, TOKEN)

    // Assert
    if (code === null) {
      await expect(checking).resolves.toBeUndefined()
    } else {
      await expect(checking).rejects.toMatchObject({ code })
    }

    expect(standIn.requests).toStrictEqual(expectedRequests)
  })
})

describe('[rest] Cache folder - cacheDirectory', () => {
  it('should refuse a FIGMA_CACHE_DIR that is not an absolute path', () => {
    // Act + Assert
    expect(() => cacheDirectory('figma-cache')).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })
})
