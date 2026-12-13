import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MAX_LINE_BYTES } from '@dumdummisha/mcp-kit'
import { connectInMemory, toolNameProblem } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node'
import { afterEach, describe, expect, it } from 'vitest'

import { APP_NAP_ADVICE } from '../src/app-nap.js'
import { Bridge, type BridgeStatus } from '../src/bridge.js'
import { BRIDGE_PORT, type Command, type CommandResult, MAX_MESSAGE_BYTES } from '../src/protocol.js'
import { FigmaApi } from '../src/rest/api.js'
import { FigmaFiles } from '../src/rest/files.js'
import { figmaSignIn } from '../src/rest/sign-in.js'
import { SERVER_INFO } from '../src/server-info.js'
import { createServer } from '../src/server.js'
import { TOKEN_PATH } from '../src/token.js'

interface IRecordedRequest {
  session: string | null
  command: Command
  timeoutMs: number
}

// The guides as shipped, which the kit links into the clients' skill folders on every start.
const SKILLS_DIRECTORY = fileURLToPath(new URL('../skills', import.meta.url))

// Where Claude Code cuts one skill description in its listing (write-skill, Description Rules).
const MAX_DESCRIPTION_CHARACTERS = 1536

// The plugin tools' tests never reach the reader nor the sign-in's state, so both point at a port nothing serves.
const NOWHERE = 'http://127.0.0.1:9'
const SIGN_IN = figmaSignIn(NOWHERE)

const FILES = new FigmaFiles({
  api: new FigmaApi({ baseUrl: NOWHERE, signIn: SIGN_IN, cacheDirectory: () => '/nonexistent' }),
  workingDirectory: '/nonexistent',
  cacheDirectory: () => '/nonexistent',
})

// A 1 x 1 PNG, as the plugin's exportAsync returns one, base64-encoded.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const NOT_SENT = 'The command was not sent to Figma.'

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
  sent: string[] = [],
  appNap: Parameters<typeof createServer>[3] = () => Promise.resolve(null)
): Promise<Client> =>
  connectInMemory(
    () => createServer(bridge, FILES, SIGN_IN, appNap),
    (cleanup) => cleanups.push(cleanup),
    { mode, sent }
  )

// A temporary folder of the test's own, removed after it.
const scratch = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'misha-figma-server-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))

  return directory
}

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
    // 512 characters is this server's brevity target for instructions; the full guides are the skills they name.
    expect(client.getServerVersion()?.name).toBe('misha-figma')
    expect(client.getInstructions()).toContain('figma_status')
    expect(client.getInstructions()).toContain('figma_login')
    expect(client.getInstructions()).toContain('reports BLOCKED')
    expect(client.getInstructions()).toContain('`workflow-figma`')
    expect(client.getInstructions()).toContain('`figma-bridge`')
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(512)

    expect(tools.map((tool) => [tool.name, tool.annotations])).toStrictEqual([
      ['figma_status', { readOnlyHint: true, openWorldHint: false }],
      ['figma_run_script', { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
      ['figma_export_png', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
      ['figma_design_tokens', { readOnlyHint: true, openWorldHint: false }],
      ['figma_layer_tree', { readOnlyHint: true, openWorldHint: false }],
      ['figma_export_pngs', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
      ['figma_outline', { readOnlyHint: true, openWorldHint: true }],
      ['figma_inspect', { readOnlyHint: true, openWorldHint: true }],
      ['figma_render', { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }],
      ['figma_login', { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }],
      ['figma_auth_status', { readOnlyHint: true, openWorldHint: true }],
      [
        'figma_login_cancel',
        { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      ],
      ['figma_logout', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
    ])

    expect(tools.map((tool) => toolNameProblem(SERVER_INFO.name, tool.name))).toStrictEqual(tools.map(() => undefined))
  })

  it('takes no target in the sign-in tools: only the attempt and the live check are arguments', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)

    const { tools } = await client.listTools()

    const schemas = tools
      .filter((tool) => ['figma_login', 'figma_auth_status', 'figma_login_cancel', 'figma_logout'].includes(tool.name))
      .map(({ name, inputSchema }) => [name, Object.keys(inputSchema.properties ?? {}), inputSchema.required ?? []])

    expect(schemas).toStrictEqual([
      ['figma_login', [], []],
      ['figma_auth_status', ['attemptId', 'checkCredential'], []],
      ['figma_login_cancel', ['attemptId'], ['attemptId']],
      ['figma_logout', [], []],
    ])
  })

  it('ships guides named after their folders, with descriptions inside the listing limit', async () => {
    const skills = await loadSkills(SKILLS_DIRECTORY, { strict: true })

    expect(skills.entries.map((entry) => entry.frontmatter.name)).toStrictEqual(['figma-bridge', 'workflow-figma'])

    for (const entry of skills.entries) {
      expect(entry.frontmatter.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARACTERS)
    }
  })

  it('refuses a client that speaks only the 2025 handshake with the unsupported-protocol error', async () => {
    const connecting = connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, 'legacy')

    await expect(connecting).rejects.toMatchObject({
      code: -32022,
      data: { supported: ['2026-07-28'], requested: '2025-11-25' },
    })
  })

  it.each([
    ['on', { state: 'on', advice: APP_NAP_ADVICE }],
    ['unreadable', { state: 'unknown', error: 'defaults: command not found' }],
  ] as const)('reports App Nap for Figma when it is %s', async (_name, appNap) => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const snapshot = { role: 'hub' as const, port: BRIDGE_PORT, sessions: [] }
    const client = await connect({ ...bridge, status: () => Promise.resolve(snapshot) }, 'auto', [], () =>
      Promise.resolve(appNap)
    )

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(parseText(result)).toStrictEqual({ ...snapshot, bridgeTokenFile: TOKEN_PATH, appNap })
  })

  it('leaves App Nap out when it is off for Figma', async () => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const snapshot = { role: 'hub' as const, port: BRIDGE_PORT, sessions: [] }
    const client = await connect({ ...bridge, status: () => Promise.resolve(snapshot) }, 'auto', [], () =>
      Promise.resolve({ state: 'off' })
    )

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(parseText(result)).toStrictEqual({ ...snapshot, bridgeTokenFile: TOKEN_PATH })
  })

  it('returns a failed session listing as an error result', async () => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })

    const client = await connect({
      ...bridge,
      status: () => Promise.reject(new Error('The bridge hub did not list the sessions')),
    })

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(result.isError).toBe(true)
    expect(result.content).toStrictEqual([{ type: 'text', text: 'The bridge hub did not list the sessions' }])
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

  it('runs the script a codeFile holds, read when the call arrives', async () => {
    // Arrange
    const { bridge, requests } = fakeBridge({ ok: true, value: 2, logs: [] })
    const client = await connect(bridge)
    const codeFile = join(await scratch(), 'script.js')
    await writeFile(codeFile, 'return 1')
    await client.callTool({ name: 'figma_run_script', arguments: { codeFile, timeoutSeconds: 1 } })
    await writeFile(codeFile, 'return 2')

    // Act
    const result = await client.callTool({ name: 'figma_run_script', arguments: { codeFile, timeoutSeconds: 1 } })

    // Assert
    expect(requests.map((request) => request.command)).toStrictEqual([
      { kind: 'run', code: 'return 1' },
      { kind: 'run', code: 'return 2' },
    ])
    expect(parseText(result)).toStrictEqual({ value: 2, logs: [] })
  })

  it.for<[string, Record<string, string>]>([
    ['both of', { code: 'return 1', codeFile: '/tmp/script.js' }],
    ['neither of', {}],
    ['an empty code with', { code: '', codeFile: '/tmp/script.js' }],
  ])('refuses %s code and codeFile without reaching the bridge', async ([, script]) => {
    const { bridge, requests } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect(bridge)

    const result = await client.callTool({ name: 'figma_run_script', arguments: { ...script, timeoutSeconds: 1 } })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      error: { message: `Pass exactly one of code and codeFile. ${NOT_SENT}` },
      logs: [],
    })
    expect(requests).toStrictEqual([])
  })

  it('refuses an empty code without reaching the bridge', async () => {
    const { bridge, requests } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect(bridge)

    const result = await client.callTool({ name: 'figma_run_script', arguments: { code: '', timeoutSeconds: 1 } })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      error: { message: `The script in code is empty. ${NOT_SENT}` },
      logs: [],
    })
    expect(requests).toStrictEqual([])
  })

  it.for<[string, (directory: string) => Promise<{ path: string; reason: string }>]>([
    ['a relative path', () => Promise.resolve({ path: 'script.js', reason: 'is not an absolute path' })],
    [
      'a missing file',
      (directory) => {
        const path = join(directory, 'missing.js')

        return Promise.resolve({ path, reason: `cannot be read: ENOENT: no such file or directory, open '${path}'` })
      },
    ],
    ['a directory', (directory) => Promise.resolve({ path: directory, reason: 'is not a regular file' })],
    [
      'a FIFO nothing writes to',
      (directory) => {
        const path = join(directory, 'fifo.js')
        execFileSync('mkfifo', [path])

        return Promise.resolve({ path, reason: 'is not a regular file' })
      },
    ],
    [
      'an empty file',
      async (directory) => {
        const path = join(directory, 'empty.js')
        await writeFile(path, '')

        return { path, reason: 'is empty' }
      },
    ],
    [
      'a file holding only a byte order mark',
      async (directory) => {
        const path = join(directory, 'bom.js')
        await writeFile(path, Buffer.from([0xef, 0xbb, 0xbf]))

        return { path, reason: 'is empty' }
      },
    ],
    [
      'a file larger than one bridge message',
      async (directory) => {
        const path = join(directory, 'large.js')
        await writeFile(path, '')
        await truncate(path, MAX_MESSAGE_BYTES + 1)

        return {
          path,
          reason: `is ${MAX_MESSAGE_BYTES + 1} bytes, more than the ${MAX_MESSAGE_BYTES} one bridge message carries`,
        }
      },
    ],
    [
      'a file whose escaped script outgrows one bridge message',
      async (directory) => {
        // Each quote doubles in JSON, so half a message of them fits on disk but not in the request.
        const path = join(directory, 'quotes.js')
        await writeFile(path, '"'.repeat(MAX_MESSAGE_BYTES / 2 + 1))

        return {
          path,
          reason: expect.stringMatching(
            new RegExp(`^makes a message of \\d+ bytes, more than the ${MAX_MESSAGE_BYTES} one bridge message carries$`)
          ),
        }
      },
    ],
    [
      'a file that is not UTF-8',
      async (directory) => {
        const path = join(directory, 'latin1.js')
        await writeFile(path, Buffer.from('return "caf\xe9"', 'latin1'))

        return { path, reason: 'is not valid UTF-8' }
      },
    ],
  ])('refuses %s as codeFile without reaching the bridge or echoing its content', async ([, arrange]) => {
    // Arrange
    const { bridge, requests } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect(bridge)
    const { path, reason } = await arrange(await scratch())

    // Act
    const result = await client.callTool({ name: 'figma_run_script', arguments: { codeFile: path, timeoutSeconds: 1 } })

    // Assert
    const { message } = parseText(result).error

    expect(result.isError).toBe(true)
    expect(message.startsWith(`The script file ${path} `)).toBe(true)
    expect(message.endsWith(`. ${NOT_SENT}`)).toBe(true)
    expect(message.slice(`The script file ${path} `.length, -`. ${NOT_SENT}`.length)).toStrictEqual(reason)
    expect(message).not.toContain('return')
    expect(message).not.toContain('""')
    expect(requests).toStrictEqual([])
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
  ])('reports the state of a bridge that is %s, with its token file', async ([, snapshot]) => {
    const { bridge } = fakeBridge({ ok: true, value: null, logs: [] })
    const client = await connect({ ...bridge, status: () => Promise.resolve(snapshot) })

    const result = await client.callTool({ name: 'figma_status', arguments: {} })

    expect(result.isError).toBe(false)

    expect(parseText(result)).toStrictEqual({ ...snapshot, bridgeTokenFile: TOKEN_PATH })
  })

  it('returns a token error with its recovery from every tool, figma_status included', async () => {
    // Arrange - a bridge whose token file is unsafe
    const bridge = new Bridge(() => Promise.reject(new Error('The token file is a symbolic link. Delete it.')), 0)
    cleanups.push(() => bridge.close())
    await bridge.start()
    const client = await connect(bridge)
    const outDir = await scratch()

    // Act
    const results = await Promise.all([
      client.callTool({ name: 'figma_status', arguments: {} }),
      client.callTool({ name: 'figma_run_script', arguments: { code: 'return 1', timeoutSeconds: 1 } }),
      client.callTool({ name: 'figma_export_png', arguments: { nodeId: '1:2', scale: 1, timeoutSeconds: 1 } }),
      client.callTool({ name: 'figma_design_tokens', arguments: { timeoutSeconds: 1 } }),
      client.callTool({ name: 'figma_layer_tree', arguments: { nodeId: '1:2', timeoutSeconds: 1 } }),
      client.callTool({
        name: 'figma_export_pngs',
        arguments: { nodeIds: ['1:2'], scale: 1, outDir, timeoutSeconds: 1 },
      }),
    ])

    // Assert
    const message = 'The bridge could not load its token: The token file is a symbolic link. Delete it.'

    expect(results.map((result) => [result.isError, parseText(result).error.message])).toStrictEqual(
      results.map(() => [true, message])
    )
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
      'The PNG is too large for one MCP response: export the node at a smaller scale, or pass outFile.',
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

  it('writes an export to outFile, creating its folders, and returns its size without the image', async () => {
    // Arrange
    const { bridge, requests } = fakeBridge({ ok: true, value: { base64: PNG_BASE64, width: 1, height: 1 }, logs: [] })
    const client = await connect(bridge)
    const directory = await scratch()
    const outFile = join(directory, 'frames', 'hero.png')

    // Act
    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 2, outFile, timeoutSeconds: 5 },
    })

    // Assert
    const png = await readFile(outFile)

    expect(requests).toEqual([{ session: null, command: { kind: 'export', nodeId: '1:2', scale: 2 }, timeoutMs: 5000 }])
    expect(result.content).toStrictEqual([
      { type: 'text', text: `Node 1:2 at scale 2: 1 × 1 px, ${png.length} bytes, written to ${outFile}` },
    ])
    expect(png.toString('base64')).toBe(PNG_BASE64)
    expect(png.subarray(0, PNG_SIGNATURE.length)).toStrictEqual(PNG_SIGNATURE)
    expect(await readdir(join(directory, 'frames'))).toStrictEqual(['hero.png'])
    expect((await stat(outFile)).mode & 0o777).toBe(0o600)
  })

  it.for<[string, (directory: string) => Promise<{ outFile: string; written: string }>]>([
    [
      'through a symbolic link followed by ..',
      async (directory) => {
        // The kernel resolves link/.. to the link target's parent, real/, where a lexical join would say directory/.
        await mkdir(join(directory, 'real', 'sub'), { recursive: true })
        await symlink(join(directory, 'real', 'sub'), join(directory, 'link'))

        return { outFile: `${join(directory, 'link')}/../hero.png`, written: join(directory, 'real', 'hero.png') }
      },
    ],
    [
      'with the longest name a folder entry takes',
      (directory) => {
        // 255 bytes is the longest file name APFS and ext4 accept.
        const written = join(directory, `${'a'.repeat(251)}.png`)

        return Promise.resolve({ outFile: written, written })
      },
    ],
  ])('writes an export to outFile %s', async ([, arrange]) => {
    // Arrange
    const client = await connect(
      fakeBridge({ ok: true, value: { base64: PNG_BASE64, width: 1, height: 1 }, logs: [] }).bridge
    )

    const directory = await scratch()
    const { outFile, written } = await arrange(directory)

    // Act
    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 1, outFile, timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBeFalsy()
    expect((await readFile(written)).toString('base64')).toBe(PNG_BASE64)
    expect((await readdir(dirname(written))).filter((name) => name.endsWith('.partial'))).toStrictEqual([])
  })

  it('reports an export it could not write as an error naming the file', async () => {
    // Arrange - a directory stands where the file should go
    const client = await connect(
      fakeBridge({ ok: true, value: { base64: PNG_BASE64, width: 1, height: 1 }, logs: [] }).bridge
    )
    const directory = await scratch()
    const outFile = join(directory, 'taken.png')
    await mkdir(outFile)

    // Act
    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 1, outFile, timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result).error.message).toMatch(
      new RegExp(`^The PNG was exported but not written to ${outFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `)
    )
    expect(await readdir(directory)).toStrictEqual(['taken.png'])
  })

  it.for([
    ['a relative', 'frames/hero.png'],
    ['a non-PNG', '/tmp/hero.jpg'],
  ])('refuses %s outFile without reaching the bridge', async ([, outFile]) => {
    const { bridge, requests } = fakeBridge({ ok: true, value: { base64: PNG_BASE64, width: 1, height: 1 }, logs: [] })
    const client = await connect(bridge)

    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 1, outFile, timeoutSeconds: 5 },
    })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      error: { message: `The output file ${outFile} is not an absolute path ending in .png. ${NOT_SENT}` },
      logs: [],
    })
    expect(requests).toStrictEqual([])
  })
})
