import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { MAX_LINE_BYTES } from '@dumdummisha/mcp-kit'
import { connectInMemory, toolNameProblem } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { afterEach, describe, expect, it } from 'vitest'

import { Bridge, type BridgeStatus } from '../src/bridge.js'
import { BRIDGE_PORT, type Command, type CommandResult } from '../src/protocol.js'
import { FigmaApi } from '../src/rest/api.js'
import { FigmaFiles } from '../src/rest/files.js'
import { type PersonalAccessTokenStatus } from '../src/rest/token.js'
import { SERVER_INFO } from '../src/server-info.js'
import {
  BRIDGE_GUIDE_URI,
  createServer,
  type IReading,
  loadGuide,
  SKILLS_DIRECTORY,
  WORKFLOW_GUIDE_URI,
} from '../src/server.js'
import { TOKEN_PATH } from '../src/token.js'

interface IRecordedRequest {
  session: string | null
  command: Command
  timeoutMs: number
}

// The guides as shipped, read once like the CLI does; the catalog is shared by every connection.
const skills = await loadGuide()
const guideText = (name: string): string => readFileSync(join(SKILLS_DIRECTORY, name, 'SKILL.md'), 'utf8')

const GUIDES = [
  { uri: BRIDGE_GUIDE_URI, name: 'figma-bridge' },
  { uri: WORKFLOW_GUIDE_URI, name: 'workflow-figma' },
]

// Where Claude Code cuts one skill description in its listing (write-skill, Description Rules).
const MAX_DESCRIPTION_CHARACTERS = 1536

const TOKEN_STATUS: PersonalAccessTokenStatus = {
  file: '/home/user/.misha-figma/personal-access-token',
  state: 'stored',
}

// The plugin tools' tests never reach the reader, so its API points at a port nothing serves.
const READING: IReading = {
  files: new FigmaFiles({
    api: new FigmaApi({
      baseUrl: 'http://127.0.0.1:9',
      readToken: () => Promise.reject(new Error('not read in these tests')),
      cacheDirectory: () => '/nonexistent',
    }),
    workingDirectory: '/nonexistent',
    cacheDirectory: () => '/nonexistent',
  }),
  tokenStatus: () => Promise.resolve(TOKEN_STATUS),
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const fakeBridge = (result: CommandResult) => {
  const requests: IRecordedRequest[] = []

  const bridge = {
    status: (): Promise<BridgeStatus> => Promise.resolve({ role: 'hub', port: BRIDGE_PORT, sessions: [] }),
    request: (session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> => {
      requests.push({ session, command, timeoutMs })

      return Promise.resolve(result)
    },
  }

  return { bridge, requests }
}

// The real factory with the real serving options, over an in-memory pair. Clients probe with server/discover first
// ('auto'); a 'legacy' client sends only the 2025 initialize handshake. `sent` collects each line the server writes.
const connect = (
  bridge: Parameters<typeof createServer>[0],
  mode: 'auto' | 'legacy' = 'auto',
  sent: string[] = []
): Promise<Client> =>
  connectInMemory(
    () => createServer(bridge, READING, skills),
    (cleanup) => cleanups.push(cleanup),
    { mode, sent }
  )

// A JSON result or domain error is exactly one text block.
const parseText = (result: Awaited<ReturnType<Client['callTool']>>): { error: { message: string } } => {
  expect(result.content).toStrictEqual([{ type: 'text', text: expect.any(String) }])
  const [block] = result.content

  return JSON.parse(block?.type === 'text' ? block.text : 'null') as { error: { message: string } }
}

describe('createServer', () => {
  it('serves protocol 2026-07-28 with brief instructions, annotated tools and the package version', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)

    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }

    const { tools } = await client.listTools()

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(client.getServerVersion()?.version).toBe(version)
    // 512 characters is this server's brevity target for instructions; the full guide is the skill they name.
    expect(client.getServerVersion()?.name).toBe('misha-figma')
    expect(client.getInstructions()).toContain('figma_status')
    expect(client.getInstructions()).toContain(BRIDGE_GUIDE_URI)
    expect(client.getInstructions()).toContain(WORKFLOW_GUIDE_URI)
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(512)

    expect(tools.map((tool) => [tool.name, tool.annotations])).toStrictEqual([
      ['figma_status', { readOnlyHint: true, openWorldHint: false }],
      ['figma_run_script', { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
      ['figma_export_png', { readOnlyHint: true, openWorldHint: false }],
      ['figma_outline', { readOnlyHint: true, openWorldHint: true }],
      ['figma_inspect', { readOnlyHint: true, openWorldHint: true }],
      ['figma_render', { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }],
    ])

    expect(tools.map((tool) => toolNameProblem(SERVER_INFO.name, tool.name))).toStrictEqual(tools.map(() => undefined))
  })

  it('serves strictly loaded guides named after their folders, with descriptions inside the listing limit', () => {
    expect(skills.entries.map((entry) => entry.frontmatter.name)).toStrictEqual(GUIDES.map((guide) => guide.name))

    for (const entry of skills.entries) {
      expect(entry.frontmatter.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARACTERS)
    }
  })

  it('serves the guides through the skills extension', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)
    const skillsClient = new SkillsClient(client)

    const listing = await skillsClient.list()
    const guides = await Promise.all(listing.skills.map((entry) => skillsClient.read(entry)))

    expect(skillsClient.supported).toBe(true)
    expect(listing.skills.map((skill) => skill.uri)).toStrictEqual(GUIDES.map((guide) => guide.uri))
    expect(guides).toMatchObject(GUIDES.map(({ uri, name }) => ({ uri, text: guideText(name), verified: true })))
  })

  it('lists the guides as resources that resources/read returns whole', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)

    const { resources } = await client.listResources()
    const contents = await Promise.all(GUIDES.map(({ uri }) => client.readResource({ uri })))

    expect(resources).toStrictEqual(
      GUIDES.map(({ uri, name }, index) => ({
        uri,
        name,
        description: skills.entries[index]?.frontmatter.description,
        mimeType: 'text/markdown',
        size: Buffer.byteLength(guideText(name)),
      }))
    )

    expect(contents.map((result) => result.contents)).toStrictEqual(
      GUIDES.map(({ uri, name }) => [{ uri, mimeType: 'text/markdown', text: guideText(name) }])
    )
  })

  it('refuses a client that speaks only the 2025 handshake with the unsupported-protocol error', async () => {
    const connecting = connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, 'legacy')

    await expect(connecting).rejects.toMatchObject({
      code: -32022,
      data: { supported: ['2026-07-28'], requested: '2025-11-25' },
    })
  })

  it('returns a failed session listing as an error result that keeps the personal access token state', async () => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })

    const client = await connect({
      ...bridge,
      status: () => Promise.reject(new Error('The bridge hub did not list the sessions')),
    })

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(result.isError).toBe(true)

    expect(parseText(result)).toStrictEqual({
      error: { message: 'The bridge hub did not list the sessions' },
      personalAccessToken: TOKEN_STATUS,
    })
  })

  it('runs a script with the timeout in whole milliseconds and returns its value and logs', async () => {
    const { bridge, requests } = fakeBridge({ ok: true, value: { id: '1:2' }, logs: ['hello'] })
    const client = await connect(bridge)

    const result = await client.callTool({
      name: 'figma_run_script',
      arguments: { code: 'return 1', timeoutSeconds: 1.2345, session: 'file-1' },
    })

    expect(requests).toEqual([{ session: 'file-1', command: { kind: 'run', code: 'return 1' }, timeoutMs: 1235 }])
    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({ value: { id: '1:2' }, logs: ['hello'] })
  })

  it('returns a failed script as an error result with its logs', async () => {
    const error = { message: 'boom' }
    const client = await connect(fakeBridge({ ok: false, error, logs: ['before'] }).bridge)

    const result = await client.callTool({
      name: 'figma_run_script',
      arguments: { code: 'throw 1', timeoutSeconds: 1 },
    })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({ error, logs: ['before'] })
  })

  it.for([
    ['zero', 0],
    ['negative', -1],
    ['above the longest timer', 2_147_484],
    ['not a number', '5'],
  ])('rejects a %s timeout without reaching the bridge', async ([, timeoutSeconds]) => {
    const { bridge, requests } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect(bridge)

    const result = await client.callTool({ name: 'figma_run_script', arguments: { code: 'return 1', timeoutSeconds } })

    expect(result.isError).toBe(true)
    expect(requests).toStrictEqual([])
  })

  it('returns a failed export as an error result', async () => {
    const error = { message: 'Node 1:2 does not exist or cannot be exported' }
    const client = await connect(fakeBridge({ ok: false, error, logs: [] }).bridge)

    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 1, timeoutSeconds: 5 },
    })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({ error, logs: [] })
  })

  it('aborts the bridge request when the client cancels the call', async () => {
    // Arrange - a bridge that answers only once its signal is aborted
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const signals: AbortSignal[] = []

    const client = await connect({
      ...bridge,
      request: (_session, _command, _timeoutMs, signal) => {
        signals.push(signal)

        return new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ ok: false, error: { message: 'cancelled' }, logs: [] }))
        )
      },
    })

    const cancel = new AbortController()

    const call = client.callTool(
      { name: 'figma_run_script', arguments: { code: 'return 1', timeoutSeconds: 60 } },
      { signal: cancel.signal }
    )

    await expect.poll(() => signals.length).toBe(1)

    // Act
    cancel.abort()

    // Assert
    await expect(call).rejects.toThrow()
    await expect.poll(() => signals[0]?.aborted).toBe(true)
  })

  it.for<[string, BridgeStatus]>([
    ['starting', { role: 'starting', next: 'The bridge is loading its token; try again in a moment' }],
    [
      'connecting after a failure',
      {
        role: 'connecting',
        lastError: 'connect ECONNREFUSED',
        next: 'The bridge retries every 1 s.',
        port: BRIDGE_PORT,
      },
    ],
    ['a hub with no files', { role: 'hub', port: BRIDGE_PORT, sessions: [], next: 'No Figma file is connected' }],
  ])('reports the state of a bridge that is %s, with both tokens', async ([, snapshot]) => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect({ ...bridge, status: () => Promise.resolve(snapshot) })

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(result.isError).toBe(false)

    expect(parseText(result)).toStrictEqual({
      ...snapshot,
      bridgeTokenFile: TOKEN_PATH,
      personalAccessToken: TOKEN_STATUS,
    })
  })

  it('returns a token error with its recovery from every tool, figma_status included', async () => {
    // Arrange - a bridge whose token file is unsafe
    const bridge = new Bridge(() => Promise.reject(new Error('The token file is a symbolic link. Delete it.')), 0)
    cleanups.push(() => bridge.close())
    await bridge.start()
    const client = await connect(bridge)

    // Act
    const results = await Promise.all([
      client.callTool({ name: 'figma_status', arguments: {} }),
      client.callTool({ name: 'figma_run_script', arguments: { code: 'return 1', timeoutSeconds: 1 } }),
      client.callTool({ name: 'figma_export_png', arguments: { nodeId: '1:2', scale: 1, timeoutSeconds: 1 } }),
    ])

    // Assert
    const message = 'The bridge could not load its token: The token file is a symbolic link. Delete it.'

    expect(results.map((result) => [result.isError, parseText(result).error.message])).toStrictEqual([
      [true, message],
      [true, message],
      [true, message],
    ])
  })

  it('measures the line it sends: a result at the budget goes out whole, one byte longer is replaced', async () => {
    // Arrange - a probe call gives the line length around an empty value
    const sent: string[] = []
    let size = 0
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })

    const client = await connect(
      { ...bridge, request: () => Promise.resolve({ ok: true, value: 'x'.repeat(size), logs: [] }) },
      'auto',
      sent
    )

    const run = () => client.callTool({ name: 'figma_run_script', arguments: { code: 'return x', timeoutSeconds: 5 } })
    await run()
    const probe = sent.at(-1) ?? ''
    const probeId = (JSON.parse(probe) as { id: number }).id
    size = MAX_LINE_BYTES - Buffer.byteLength(probe) - (String(probeId + 1).length - String(probeId).length)

    // Act
    const atBudget = await run()
    const atBudgetLine = sent.at(-1) ?? ''
    size += 1
    const overBudget = await run()

    // Assert
    expect(Buffer.byteLength(atBudgetLine)).toBe(MAX_LINE_BYTES)
    expect(parseText(atBudget)).toStrictEqual({ value: 'x'.repeat(size - 1), logs: [] })
    expect(overBudget.isError).toBe(true)
  })

  it.for<[string, string, Partial<Parameters<typeof createServer>[0]>, string]>([
    [
      'status',
      'figma_status',
      {
        status: () =>
          Promise.resolve({
            role: 'hub',
            port: BRIDGE_PORT,
            sessions: [{ session: 's', file: { key: null, name: 'n'.repeat(MAX_LINE_BYTES) }, connectedAt: 'now' }],
          }),
      },
      'The status is too large for one MCP response.',
    ],
    [
      'script error',
      'figma_run_script',
      { request: () => Promise.resolve({ ok: false, error: { message: 'boom' }, logs: ['l'.repeat(MAX_LINE_BYTES)] }) },
      'The script failed, and its error and logs are too large for one MCP response.',
    ],
    [
      'script result',
      'figma_run_script',
      { request: () => Promise.resolve({ ok: true, value: 'v'.repeat(MAX_LINE_BYTES), logs: [] }) },
      'The script ran, but its result is too large for one MCP response, so only the result was not delivered.',
    ],
    [
      'PNG',
      'figma_export_png',
      {
        request: () =>
          Promise.resolve({ ok: true, value: { base64: 'A'.repeat(MAX_LINE_BYTES), width: 1, height: 1 }, logs: [] }),
      },
      'The PNG is too large for one MCP response: export the node at a smaller scale.',
    ],
  ])('replaces an oversized %s with its advice', async ([, name, override, advice]) => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect({ ...bridge, ...override })
    const args = name === 'figma_status' ? {} : { code: 'x', nodeId: '1:2', scale: 1, timeoutSeconds: 5 }

    const result = await client.callTool({ name, arguments: args })

    expect(result.isError).toBe(true)

    expect(parseText(result).error.message).toMatch(
      new RegExp(
        `^${advice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.* It comes to \\d+ bytes; one response carries ${MAX_LINE_BYTES}\\.$`
      )
    )
  })

  it('never echoes caller input in a replacement', async () => {
    const nodeId = 'n'.repeat(MAX_LINE_BYTES)

    const client = await connect(
      fakeBridge({ ok: true, value: { base64: 'iVBO', width: 1, height: 1 }, logs: [] }).bridge
    )

    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId, scale: 1, timeoutSeconds: 5 },
    })

    expect(result.isError).toBe(true)
    expect(parseText(result).error.message).not.toContain('nnnn')
  })

  it('returns an export as an image with its size', async () => {
    const { bridge, requests } = fakeBridge({ ok: true, value: { base64: 'iVBO', width: 20, height: 10 }, logs: [] })
    const client = await connect(bridge)

    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 2, timeoutSeconds: 5 },
    })

    expect(requests).toEqual([{ session: null, command: { kind: 'export', nodeId: '1:2', scale: 2 }, timeoutMs: 5000 }])

    expect(result.content).toEqual([
      { type: 'image', data: 'iVBO', mimeType: 'image/png' },
      { type: 'text', text: 'Node 1:2 at scale 2: 20 × 10 px' },
    ])
  })
})
