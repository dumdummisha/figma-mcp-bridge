import { readFileSync } from 'node:fs'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Bridge, type BridgeStatus } from '../src/bridge.js'
import { createNonce } from '../src/handshake.js'
import { type Command, type CommandResult } from '../src/protocol.js'
import { createServer, SERVE_OPTIONS } from '../src/server.js'
import { TOKEN_PATH } from '../src/token.js'
import { listenAsImpostor, listenSilently } from './listeners.js'

const TOKEN = createNonce()

interface IRecordedRequest {
  session: string | null
  command: Command
  timeoutMs: number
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
    status: (): Promise<BridgeStatus> => Promise.resolve({ role: 'hub', port: 38547, sessions: [] }),
    request: (session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> => {
      requests.push({ session, command, timeoutMs })

      return Promise.resolve(result)
    },
  }

  return { bridge, requests }
}

// serveStdio over an in-memory pair runs the same era negotiation as over stdin and stdout. Clients probe with
// server/discover first ('auto'); a 'legacy' client sends only the 2025 initialize handshake.
const connect = async (
  bridge: Parameters<typeof createServer>[0],
  mode: 'auto' | 'legacy' = 'auto'
): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const handle = serveStdio(() => createServer(bridge), { ...SERVE_OPTIONS, transport: serverTransport })
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } })

  cleanups.push(async () => {
    await client.close()
    await handle.close()
  })
  await client.connect(clientTransport)

  return client
}

const parseText = (result: Awaited<ReturnType<Client['callTool']>>) => {
  const [block] = result.content as { type: string; text: string }[]

  return JSON.parse(block?.text ?? 'null') as { error: { message: string } }
}

const startBridge = (port: number): Bridge => {
  const bridge = new Bridge(() => Promise.resolve(TOKEN), port)
  cleanups.push(() => bridge.close())
  void bridge.start()

  return bridge
}

const status = async (client: Client): Promise<unknown> =>
  parseText(await client.callTool({ name: 'figma_status', arguments: {} }))

describe('createServer', () => {
  it('serves protocol 2026-07-28 with instructions and annotated tools', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)

    const { tools } = await client.listTools()

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(client.getInstructions()).toContain('figma_status')
    expect(tools.map((tool) => [tool.name, tool.annotations])).toStrictEqual([
      ['figma_status', { readOnlyHint: true, openWorldHint: false }],
      ['figma_run_script', { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
      ['figma_export_png', { readOnlyHint: true, openWorldHint: false }],
    ])
  })

  it('refuses a client that speaks only the 2025 handshake with the unsupported-protocol error', async () => {
    const connecting = connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, 'legacy')

    await expect(connecting).rejects.toMatchObject({
      code: -32022,
      data: { supported: ['2026-07-28'], requested: '2025-11-25' },
    })
  })

  it('keeps the instructions within the server brevity target of 512 characters', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)

    expect(client.getInstructions()?.length).toBeLessThanOrEqual(512)
  })

  it('reports the package version', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge)
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }

    expect(client.getServerVersion()?.version).toBe(version)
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

  it('reports a bridge that is still connecting', async () => {
    // Arrange - the port is held by a listener that never answers, so joining stays in flight
    const silent = await listenSilently()
    cleanups.push(() => silent.close())
    const client = await connect(startBridge(silent.port))

    // Act
    const reported = await vi.waitUntil(async () => {
      const current = (await status(client)) as { role: string }
      return current.role === 'connecting' ? current : undefined
    })

    // Assert
    expect(reported).toStrictEqual({
      role: 'connecting',
      port: silent.port,
      lastError: null,
      next: 'The bridge is joining or starting the hub; call figma_status again.',
      tokenFile: TOKEN_PATH,
    })
  })

  it('reports a bridge that failed to connect, with its last error and what to do', async () => {
    // Arrange - the port is held by a listener that cannot prove it knows the token
    const impostor = await listenAsImpostor()
    cleanups.push(() => impostor.close())
    const client = await connect(startBridge(impostor.port))

    // Act
    const reported = await vi.waitUntil(async () => {
      const current = (await status(client)) as { lastError?: string | null }
      return typeof current.lastError === 'string' ? current : undefined
    })

    // Assert
    expect(reported).toStrictEqual({
      role: 'connecting',
      port: impostor.port,
      lastError: `The process listening on port ${impostor.port} could not prove it knows the bridge token`,
      next:
        `The bridge retries every 1 s. If this persists, the program holding port ${impostor.port} is not a bridge ` +
        `hub with this session's token (an older agent session or another program); lsof -nP -iTCP:${impostor.port} ` +
        'names it. Running the Figma plugin does not fix this.',
      tokenFile: TOKEN_PATH,
    })
  })

  it('reports a connected hub with no files, and how to connect one', async () => {
    // Arrange
    const client = await connect(startBridge(0))

    // Act
    const reported = await vi.waitUntil(async () => {
      const current = (await status(client)) as { role: string }
      return current.role === 'hub' ? current : undefined
    })

    // Assert
    expect(reported).toStrictEqual({
      role: 'hub',
      port: expect.any(Number),
      sessions: [],
      next: 'No Figma file is connected: run Plugins › Development › Figma MCP Bridge in the file, in the Figma desktop app.',
      tokenFile: TOKEN_PATH,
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

  it('says a script ran when only its result is too large for one stdio line', async () => {
    // Arrange
    const value = 'x'.repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE)
    const client = await connect(fakeBridge({ ok: true, value, logs: [] }).bridge)

    // Act
    const result = await client.callTool({
      name: 'figma_run_script',
      arguments: { code: 'return big', timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result).error.message).toMatch(
      /^The script ran, but its result comes to \d+ bytes, more than the 10420224 one response carries, so only the result was not delivered\. Its edits are in the file/
    )
  })

  it('names the node and suggests a smaller scale when an export is too large for one stdio line', async () => {
    // Arrange
    const base64 = 'A'.repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE)
    const client = await connect(
      fakeBridge({ ok: true, value: { base64, width: 9000, height: 9000 }, logs: [] }).bridge
    )

    // Act
    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 4, timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result).error.message).toMatch(
      /^The PNG of node 1:2 at scale 4 comes to \d+ bytes, more than the 10420224 one response carries\. Export it at a smaller scale\.$/
    )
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
