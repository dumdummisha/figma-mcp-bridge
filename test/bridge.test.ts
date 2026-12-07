import { readFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'

import { boundPort, listenSilently } from '@dumdummisha/mcp-kit/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { Bridge, HANDSHAKE_TIMEOUT_MS, Hub, isMissingIpv6 } from '../src/bridge.js'
import { createNonce, createProof, isValidProof } from '../src/handshake.js'
import { BRIDGE_PORT, type CommandResult, MAX_MESSAGE_BYTES, MAX_TIMEOUT_MS } from '../src/protocol.js'
import { listenAsImpostor, listenAsSilentHub } from './listeners.js'

const TOKEN = createNonce()

// The IPv6 loopback tests need a ::1 address on the machine running them.
const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === '::1')

const TIMEOUT_MS = 2000
// Antigravity, the strictest measured client, sends SIGKILL about 300 ms after closing stdin (develop-mcp-servers,
// clients.md), so closing the hub fits inside that.
const SHUTDOWN_BUDGET_MS = 300
// A signal for requests no test cancels.
const UNCANCELLED = new AbortController().signal

const CANCELLED_AFTER_SENDING: CommandResult = {
  ok: false,
  error: {
    message:
      'The request was cancelled after it was sent. The command may have run: inspect the file before running it again.',
  },
  logs: [],
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const startHub = async (): Promise<{ hub: Hub; port: number }> => {
  const hub = new Hub(TOKEN)
  const port = await hub.listen(0)
  cleanups.push(() => hub.close())

  return { hub, port }
}

const startBridge = async (port: number): Promise<Bridge> => {
  const bridge = new Bridge(() => Promise.resolve(TOKEN), port)
  cleanups.push(() => bridge.close())
  await bridge.start()

  return bridge
}

// A first session takes a free port as the hub; the port it reports is the one a second session joins.
const startHubBridge = async (): Promise<{ bridge: Bridge; port: number }> => {
  const bridge = await startBridge(0)
  const status = await bridge.status(UNCANCELLED)

  if (status.role !== 'hub') {
    throw new Error(`The first bridge did not become the hub: ${JSON.stringify(status)}`)
  }

  return { bridge, port: status.port }
}

const openSocket = (port: number): WebSocket => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`)
  cleanups.push(() => socket.terminate())

  return socket
}

// Runs the client side of the handshake with `token`, and resolves once the hub has proved it knows TOKEN.
const handshake = (socket: WebSocket, role: 'plugin' | 'agent', token = TOKEN): Promise<void> =>
  new Promise((resolve, reject) => {
    const clientNonce = createNonce()
    let hubNonce = ''

    const onMessage = (data: Buffer): void => {
      const message = JSON.parse(data.toString()) as { type: string; nonce: string; proof: string }

      if (message.type === 'challenge') {
        hubNonce = message.nonce
        const proof = createProof(token, role, hubNonce, clientNonce)
        socket.send(JSON.stringify({ type: 'hello', role, nonce: clientNonce, proof }))
        return
      }

      if (message.type === 'welcome') {
        socket.off('message', onMessage)

        if (isValidProof(message.proof, TOKEN, 'hub', hubNonce, clientNonce)) {
          resolve()
        } else {
          reject(new Error('The hub sent a wrong proof'))
        }
      }
    }

    socket.on('message', onMessage)
    socket.once('error', reject)
  })

// A stand-in for the Figma plugin: it authenticates, then answers every request with `answer`.
const connectPlugin = async (
  port: number,
  fileKey: string | null,
  answer: (command: unknown, id: string) => CommandResult | null = () => ({ ok: true, value: 'done', logs: [] })
): Promise<WebSocket> => {
  const socket = openSocket(port)
  await handshake(socket, 'plugin')

  await new Promise<void>((resolve) => {
    socket.once('message', () => resolve())
    socket.send(JSON.stringify({ type: 'register', file: { key: fileKey, name: 'Design' } }))
  })

  socket.on('message', (data) => {
    const message = JSON.parse(data.toString()) as { id: string; command: unknown }
    const result = answer(message.command, message.id)

    if (result !== null) {
      socket.send(JSON.stringify({ type: 'response', id: message.id, result }))
    }
  })

  return socket
}

// A stand-in for another session's server, talking the agent protocol directly.
const connectAgent = async (port: number): Promise<WebSocket> => {
  const socket = openSocket(port)
  await handshake(socket, 'agent')

  return socket
}

const agentRequest = (socket: WebSocket, id: string, code = ''): Promise<CommandResult> =>
  new Promise((resolve) => {
    const onMessage = (data: Buffer): void => {
      const message = JSON.parse(data.toString()) as { id: string; result: CommandResult }

      if (message.id === id) {
        socket.off('message', onMessage)
        resolve(message.result)
      }
    }

    socket.on('message', onMessage)

    socket.send(
      JSON.stringify({
        type: 'request',
        id,
        session: null,
        command: { kind: 'run', code },
        timeoutMs: TIMEOUT_MS,
      })
    )
  })

const closeCode = (socket: WebSocket): Promise<number> =>
  new Promise((resolve) => socket.once('close', (code) => resolve(code)))

describe('Hub', () => {
  it('forwards a command to the connected plugin and returns its result', async () => {
    const { hub, port } = await startHub()
    await connectPlugin(port, 'file-1', (command) => ({ ok: true, value: command, logs: ['ran'] }))

    const result = await hub.request(null, { kind: 'run', code: 'return 1' }, TIMEOUT_MS, UNCANCELLED)

    expect(result).toEqual({ ok: true, value: { kind: 'run', code: 'return 1' }, logs: ['ran'] })
  })

  it('closes a socket whose proof was made with another token', async () => {
    const { port } = await startHub()
    const socket = openSocket(port)
    const closed = closeCode(socket)

    void handshake(socket, 'agent', createNonce()).catch(() => undefined)

    expect(await closed).toBe(4001)
  })

  it('refuses a connection from a web page origin', async () => {
    const { port } = await startHub()
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'https://example.com' } })
    // The refused handshake also surfaces as an error event; the status code is what this test checks.
    socket.on('error', () => undefined)

    const status = await new Promise<number | undefined>((resolve) =>
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode))
    )

    expect(status).toBe(401)
  })

  it.runIf(hasIpv6Loopback)('accepts plugins on both loopback addresses that localhost resolves to', async () => {
    const { hub, port } = await startHub()
    const socket = new WebSocket(`ws://[::1]:${port}`)
    cleanups.push(() => socket.terminate())

    await handshake(socket, 'plugin')

    expect(hub.sessions()).toHaveLength(0)
  })

  it.runIf(hasIpv6Loopback)(
    'does not start when another program holds the port on the IPv6 loopback address',
    async () => {
      const squatter = createServer()
      squatter.listen(0, '::1')
      const port = await boundPort(squatter)
      cleanups.push(() => new Promise<void>((done) => squatter.close(() => done())))
      const hub = new Hub(TOKEN)

      await expect(hub.listen(port)).rejects.toThrow(`EADDRINUSE: address already in use ::1:${port}`)
    }
  )

  it('survives a client that sends an invalid WebSocket frame', async () => {
    const { hub, port } = await startHub()
    await connectPlugin(port, 'file-1')
    const broken = openSocket(port)
    await new Promise((resolve) => broken.once('open', resolve))
    const closed = closeCode(broken)

    // A frame with the reserved RSV2 bit set is a protocol error on the receiving side.
    ;(Reflect.get(broken, '_socket') as Socket).write(Buffer.from([0xa1, 0x80, 0, 0, 0, 0]))
    await closed
    const result = await hub.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    expect(result).toEqual({ ok: true, value: 'done', logs: [] })
  })

  it('reports when no file is connected, and that nothing was sent', async () => {
    const { hub } = await startHub()

    const result = await hub.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    expect(result).toStrictEqual({
      ok: false,
      error: {
        message:
          'No Figma file is connected: run the Figma MCP Bridge plugin in the file, in the Figma desktop app ' +
          '(Plugins › Development). ' +
          'The command was not sent to Figma.',
      },
      logs: [],
    })
  })

  it('asks for a session when several files are connected, and routes by session', async () => {
    const { hub, port } = await startHub()
    await connectPlugin(port, 'file-1', () => ({ ok: true, value: 'one', logs: [] }))
    await connectPlugin(port, 'file-2', () => ({ ok: true, value: 'two', logs: [] }))
    const second = hub.sessions().find((session) => session.file.key === 'file-2')

    const ambiguous = await hub.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)
    const routed = await hub.request(second?.session ?? '', { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    expect(ambiguous.ok).toBe(false)
    expect(routed).toEqual({ ok: true, value: 'two', logs: [] })
  })

  it('replaces the session of a plugin that reconnects from the same file', async () => {
    const { hub, port } = await startHub()
    const first = await connectPlugin(port, 'file-1')
    const replaced = closeCode(first)

    await connectPlugin(port, 'file-1')

    expect(await replaced).toBe(4002)
    expect(hub.sessions()).toHaveLength(1)
  })

  it('fails a pending request when its plugin disconnects, warning that the command may have run', async () => {
    const { hub, port } = await startHub()
    const plugin = await connectPlugin(port, 'file-1', () => null)

    const pending = hub.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)
    plugin.close()

    expect(await pending).toStrictEqual({
      ok: false,
      error: {
        message:
          'The Figma plugin disconnected before answering. ' +
          'The command may have run: inspect the file before running it again.',
      },
      logs: [],
    })
  })

  it('releases a cancelled request before its timeout', async () => {
    // Arrange - the plugin receives the request and never answers
    const { hub, port } = await startHub()
    const ids: string[] = []

    await connectPlugin(port, 'file-1', (_command, id) => {
      ids.push(id)

      return null
    })

    const cancel = new AbortController()
    const pending = hub.request(null, { kind: 'run', code: '' }, MAX_TIMEOUT_MS, cancel.signal)
    await expect.poll(() => ids.length).toBe(1)

    // Act
    cancel.abort()

    // Assert
    expect(await pending).toStrictEqual(CANCELLED_AFTER_SENDING)
  })

  it('times a request out, and drops the late answer instead of giving it to the next request', async () => {
    const { hub, port } = await startHub()
    const ids: string[] = []

    const plugin = await connectPlugin(port, 'file-1', (_command, id) => {
      ids.push(id)

      return null
    })

    const late = await hub.request(null, { kind: 'run', code: '' }, 50, UNCANCELLED)
    const next = hub.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)
    await expect.poll(() => ids.length).toBe(2)

    for (const [index, id] of ids.entries()) {
      plugin.send(JSON.stringify({ type: 'response', id, result: { ok: true, value: `answer ${index}`, logs: [] } }))
    }

    expect(late.ok).toBe(false)
    expect(await next).toEqual({ ok: true, value: 'answer 1', logs: [] })
  })

  it('gives each agent its own answer when two agents use the same request id', async () => {
    const { port } = await startHub()
    await connectPlugin(port, 'file-1', (command) => ({ ok: true, value: command, logs: [] }))
    const one = await connectAgent(port)
    const two = await connectAgent(port)
    const id = '00000000-0000-4000-8000-000000000000'

    const [first, second] = await Promise.all([agentRequest(one, id, 'one'), agentRequest(two, id, 'two')])

    expect(first).toEqual({ ok: true, value: { kind: 'run', code: 'one' }, logs: [] })
    expect(second).toEqual({ ok: true, value: { kind: 'run', code: 'two' }, logs: [] })
  })

  // This shows the hub releases its bookkeeping for a cancelled id. It is not a promise that reusing an id at once is
  // safe: a response the hub already wrote can still be in transit. The shipped agent never reuses an id.
  it('releases a request an agent cancels, so its id can be used again', async () => {
    // Arrange - the plugin leaves the first request unanswered and answers the second
    const { port } = await startHub()
    const ids: string[] = []

    await connectPlugin(port, 'file-1', (_command, id) => {
      ids.push(id)

      return ids.length === 1 ? null : { ok: true, value: 'second', logs: [] }
    })

    const agent = await connectAgent(port)
    const id = '00000000-0000-4000-8000-000000000003'
    void agentRequest(agent, id)
    await expect.poll(() => ids.length).toBe(1)

    // Act
    agent.send(JSON.stringify({ type: 'cancel', id }))
    const result = await agentRequest(agent, id)

    // Assert
    expect(result).toStrictEqual({ ok: true, value: 'second', logs: [] })
  })

  it('closes an agent connection that reuses an id still waiting for an answer', async () => {
    const { port } = await startHub()
    await connectPlugin(port, 'file-1', () => null)
    const agent = await connectAgent(port)
    const closed = closeCode(agent)
    const id = '00000000-0000-4000-8000-000000000001'

    void agentRequest(agent, id)
    void agentRequest(agent, id)

    expect(await closed).toBe(4003)
  })

  it(
    'drops a plugin that proves the token but never registers its file',
    async () => {
      // Arrange
      const { hub, port } = await startHub()
      const socket = openSocket(port)
      await handshake(socket, 'plugin')
      const closed = closeCode(socket)

      // Act + Assert - terminated by the handshake deadline, never listed
      expect(await closed).toBe(1006)
      expect(hub.sessions()).toHaveLength(0)
    },
    // The handshake deadline, plus as long again for the close to arrive.
    HANDSHAKE_TIMEOUT_MS * 2
  )

  it('closes an HTTP connection that never upgraded within the shutdown budget', async () => {
    // Arrange - a complete request answered with 426, then half of a second one on the same connection
    const { hub, port } = await startHub()
    const socket = connect(port, '127.0.0.1')

    cleanups.push(() => {
      socket.destroy()
    })

    const closed = new Promise((resolve) => socket.once('close', resolve))
    const answered = new Promise((resolve) => socket.once('data', resolve))
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\nGET / HTTP/1.1\r\nHost: localhost\r\n')
    await answered

    // Act
    const started = performance.now()
    await hub.close()
    await closed

    // Assert
    expect(performance.now() - started).toBeLessThan(SHUTDOWN_BUDGET_MS)
  })

  it('does not register a plugin before it names its file, and refuses anything else in its place', async () => {
    const { hub, port } = await startHub()
    const socket = openSocket(port)
    await handshake(socket, 'plugin')
    const registeredBefore = hub.sessions().length
    const closed = closeCode(socket)

    socket.send(JSON.stringify({ type: 'response', id: '00000000-0000-4000-8000-000000000002', result: {} }))

    expect(registeredBefore).toBe(0)
    expect(await closed).toBe(4003)
  })
})

describe('isMissingIpv6', () => {
  it('treats a missing ::1 address or a missing IPv6 family as nothing to hold, and a held port as a conflict', () => {
    const withCode = (code: string): Error => Object.assign(new Error(code), { code })

    expect(isMissingIpv6(withCode('EADDRNOTAVAIL'))).toBe(true)
    expect(isMissingIpv6(withCode('EAFNOSUPPORT'))).toBe(true)
    expect(isMissingIpv6(withCode('EADDRINUSE'))).toBe(false)
  })
})

describe('Bridge', () => {
  it('lets a second session reach the plugin through the first one, and take over when it exits', async () => {
    const { bridge: first, port } = await startHubBridge()
    const second = await startBridge(port)
    await connectPlugin(port, 'file-1')

    const throughHub = await second.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)
    await first.close()
    await expect.poll(async () => (await second.status(UNCANCELLED)).role, { timeout: TIMEOUT_MS }).toBe('hub')

    expect(throughHub).toEqual({ ok: true, value: 'done', logs: [] })
  })

  it("gives a session that reaches the plugin through the hub the hub's timeout message", async () => {
    // Arrange
    const { port } = await startHubBridge()
    const agent = await startBridge(port)
    await connectPlugin(port, 'file-1', () => null)

    // Act
    const result = await agent.request(null, { kind: 'run', code: '' }, 50, UNCANCELLED)

    // Assert
    expect(result.ok ? null : result.error.message).toBe(
      'Figma did not answer within 0.05 s, and Figma cannot stop a command that is still running. ' +
        'The command may have run: inspect the file before running it again.'
    )
  })

  it('sends nothing for a request cancelled before it is dispatched', async () => {
    // Arrange
    const { bridge, port } = await startHubBridge()
    const commands: unknown[] = []

    await connectPlugin(port, 'file-1', (command) => {
      commands.push(command)

      return { ok: true, value: 'done', logs: [] }
    })

    const cancel = new AbortController()
    cancel.abort()

    // Act - a known command follows, so its answer proves the plugin has seen everything sent before it
    const result = await bridge.request(null, { kind: 'run', code: 'cancelled' }, TIMEOUT_MS, cancel.signal)
    await bridge.request(null, { kind: 'run', code: 'known' }, TIMEOUT_MS, UNCANCELLED)

    // Assert
    expect(result.ok ? null : result.error.message).toBe(
      'The request was cancelled. The command was not sent to Figma.'
    )

    expect(commands).toStrictEqual([{ kind: 'run', code: 'known' }])
  })

  it("gives up on a hub that never answers at the caller's timeout, and tells it to release the request", async () => {
    // Arrange - a hub that authenticates and then stays silent
    const hub = await listenAsSilentHub(TOKEN)
    cleanups.push(() => hub.close())
    const bridge = await startBridge(hub.port)

    // Act
    const result = await bridge.request(null, { kind: 'run', code: '' }, 50, UNCANCELLED)

    // Assert
    expect(result.ok ? null : result.error.message).toBe(
      'Figma did not answer within 0.05 s, and Figma cannot stop a command that is still running. ' +
        'The command may have run: inspect the file before running it again.'
    )

    await expect.poll(() => hub.received).toHaveLength(2)
    const [request, cancel] = hub.received as { type: string; id: string }[]
    expect(cancel).toStrictEqual({ type: 'cancel', id: request?.id })
  })

  it('tells the hub to release a request its caller cancels', async () => {
    // Arrange
    const hub = await listenAsSilentHub(TOKEN)
    cleanups.push(() => hub.close())
    const bridge = await startBridge(hub.port)
    const cancel = new AbortController()
    const pending = bridge.request(null, { kind: 'run', code: '' }, MAX_TIMEOUT_MS, cancel.signal)
    await expect.poll(() => hub.received).toHaveLength(1)

    // Act
    cancel.abort()

    // Assert
    expect(await pending).toStrictEqual(CANCELLED_AFTER_SENDING)
    await expect.poll(() => hub.received).toHaveLength(2)
    const [request, cancelMessage] = hub.received as { type: string; id: string }[]
    expect(cancelMessage).toStrictEqual({ type: 'cancel', id: request?.id })
  })

  it('closes a hub connection that sends a malformed reply, ending the waits on it', async () => {
    // Arrange
    const hub = await listenAsSilentHub(TOKEN)
    cleanups.push(() => hub.close())
    const bridge = await startBridge(hub.port)
    const pending = bridge.request(null, { kind: 'run', code: '' }, MAX_TIMEOUT_MS, UNCANCELLED)
    await expect.poll(() => hub.received).toHaveLength(1)
    const [agent] = hub.agents
    const closed = new Promise((resolve) => agent?.once('close', resolve))

    // Act
    agent?.send('{"type":"response"}')

    // Assert
    expect(await closed).toBe(4003)

    expect(await pending).toStrictEqual({
      ok: false,
      error: {
        message:
          'Lost the connection to the bridge hub before Figma answered. ' +
          'The command may have run: inspect the file before running it again.',
      },
      logs: [],
    })
  })

  it('does not trust a listener that cannot prove it knows the token', async () => {
    const impostor = await listenAsImpostor()
    cleanups.push(() => impostor.close())

    const bridge = await startBridge(impostor.port)
    const result = await bridge.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    const lastError = `The process listening on port ${impostor.port} could not prove it knows the bridge token`

    const next =
      `The bridge retries every 1 s. If this persists, the program holding port ${impostor.port} is not a bridge ` +
      `hub with this session's token (an older agent session or another program); lsof -nP -iTCP:${impostor.port} ` +
      'names it. Running the Figma plugin does not fix this'

    expect(await bridge.status(UNCANCELLED)).toStrictEqual({ role: 'connecting', lastError, next, port: impostor.port })

    expect(result.ok ? null : result.error.message).toBe(
      `The bridge is not connected: ${lastError}. ${next}. The command was not sent to Figma.`
    )

    expect(JSON.stringify(impostor.hellos)).not.toContain(TOKEN)
  })

  it(
    'gives up on a listener that accepts the connection but never answers, and takes over once it is gone',
    async () => {
      // Arrange - start() returns once the first attempt has hit the handshake deadline
      const silent = await listenSilently()
      cleanups.push(() => silent.close())
      const bridge = await startBridge(silent.port)
      const result = await bridge.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

      // Act
      await silent.close()

      // Assert
      expect(result.ok ? null : result.error.message).toContain('did not complete the handshake')
      await expect.poll(async () => (await bridge.status(UNCANCELLED)).role, { timeout: TIMEOUT_MS }).toBe('hub')
    },
    // The handshake deadline, plus as long again for the retry to take the port.
    HANDSHAKE_TIMEOUT_MS * 2
  )
})

describe('Bridge startup', () => {
  it('gives a bind failure other than a taken port its own remedy', async () => {
    // Arrange - a port outside the TCP range fails to bind without any program holding it
    const bridge = await startBridge(65_536)

    // Act
    const status = await bridge.status(UNCANCELLED)

    // Assert
    expect(status).toStrictEqual({
      role: 'connecting',
      lastError: expect.stringContaining('65536'),
      next:
        'The bridge retries every 1 s. If this persists, check that the loopback interface is up and that this ' +
        'process may listen on it. Running the Figma plugin does not fix this',
      port: 65_536,
    })
  })

  it('opens no socket and reports why when the token cannot be loaded', async () => {
    // Arrange - a listener on the port would see any attempt to join it
    const silent = await listenSilently()
    cleanups.push(() => silent.close())
    const bridge = new Bridge(() => Promise.reject(new Error('The token file is a symbolic link.')), silent.port)
    cleanups.push(() => bridge.close())

    // Act
    await bridge.start()
    const result = await bridge.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    // Assert
    expect(await bridge.status(UNCANCELLED)).toStrictEqual({
      role: 'unavailable',
      error: 'The bridge could not load its token: The token file is a symbolic link.',
    })

    expect(result.ok ? null : result.error.message).toBe(
      'The bridge could not load its token: The token file is a symbolic link.'
    )

    expect(silent.connections()).toBe(0)
  })

  it('aborts an in-flight token load on close and waits for it to finish', async () => {
    // Arrange - a load the test settles
    let finish = (_token: string): void => undefined
    let loadSignal: AbortSignal | undefined

    const bridge = new Bridge((signal) => {
      loadSignal = signal

      return new Promise((resolve) => (finish = resolve))
    }, 0)

    void bridge.start()
    let isClosed = false

    // Act
    const closing = bridge.close().then(() => (isClosed = true))
    await new Promise((resolve) => setImmediate(resolve))
    const wasClosedBeforeLoadEnded = isClosed
    finish(TOKEN)
    await closing

    // Assert
    expect(loadSignal?.aborted).toBe(true)
    expect(wasClosedBeforeLoadEnded).toBe(false)
    expect((await bridge.status(UNCANCELLED)).role).toBe('starting')
  })

  it('says it is starting while the token is loading', async () => {
    // Arrange
    // A load that ends only when the bridge closes, as a load must.
    const bridge = new Bridge(
      (signal) =>
        new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      0
    )

    cleanups.push(() => bridge.close())
    void bridge.start()

    // Act
    const result = await bridge.request(null, { kind: 'run', code: '' }, TIMEOUT_MS, UNCANCELLED)

    // Assert
    expect(await bridge.status(UNCANCELLED)).toStrictEqual({
      role: 'starting',
      next: 'The bridge is loading its token; try again in a moment',
    })

    expect(result.ok ? null : result.error.message).toBe(
      'The bridge is loading its token; try again in a moment. The command was not sent to Figma.'
    )
  })
})

describe('Plugin contract', () => {
  it('uses the server address, port, message limit and handshake deadline in the manifest and the plugin UI', () => {
    const manifest = JSON.parse(readFileSync('plugin/manifest.json', 'utf8')) as {
      networkAccess: { devAllowedDomains: string[] }
    }

    const ui = readFileSync('plugin/ui.html', 'utf8')

    expect(manifest.networkAccess.devAllowedDomains).toEqual([
      `http://localhost:${BRIDGE_PORT}`,
      `ws://localhost:${BRIDGE_PORT}`,
    ])

    expect(ui).toContain(`const PORT = ${BRIDGE_PORT}`)
    expect(ui).toContain('const SERVER_URL = `ws://localhost:${PORT}`')
    expect(ui).toContain(`const HANDSHAKE_TIMEOUT_MS = ${HANDSHAKE_TIMEOUT_MS}`)
    expect(ui).toContain(`const MAX_MESSAGE_BYTES = ${MAX_MESSAGE_BYTES / 1024 / 1024} * 1024 * 1024`)
  })
})
