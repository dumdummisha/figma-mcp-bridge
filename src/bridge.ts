import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'

import { type RawData, WebSocket, WebSocketServer } from 'ws'
import { type z } from 'zod'

import { createNonce, createProof, isValidProof } from './handshake.js'
import {
  AgentMessageSchema,
  type BridgeFile,
  ChallengeSchema,
  type Command,
  type CommandResult,
  HelloSchema,
  HubToAgentSchema,
  MAX_MESSAGE_BYTES,
  RegisterSchema,
  ResponseSchema,
  type SessionInfo,
  WelcomeSchema,
} from './protocol.js'
import { hasCode } from './token.js'

// How long a handshake or a control message (the session list) may take. Both are answered from memory over
// loopback, which takes well under a millisecond; the deadline bounds how long an unauthenticated socket can hold
// a connection, and how long a session waits on a listener that accepts connections but never answers.
export const HANDSHAKE_TIMEOUT_MS = 5000

// How soon an agent that lost its hub tries to take over or reconnect. Reconnecting to localhost is cheap, and a
// second keeps a restarted session's first tool call from failing for long.
const RECONNECT_DELAY_MS = 1000

const CLOSE_UNAUTHORIZED = 4001
const CLOSE_REPLACED = 4002
const CLOSE_BAD_MESSAGE = 4003

interface IPluginSession {
  socket: WebSocket
  file: BridgeFile
  connectedAt: Date
}

interface ITarget {
  session: string
  plugin: IPluginSession
}

interface IPending {
  session: string
  // The agent connection and its own id for the request, or null for a request made by the hub's own session.
  agent: { socket: WebSocket; id: string } | null
  resolve: (result: CommandResult) => void
  timer: NodeJS.Timeout
}

const failure = (message: string): CommandResult => ({ ok: false, error: { message }, logs: [] })

const timedOut = (timeoutMs: number): CommandResult =>
  failure(`Figma did not answer within ${timeoutMs / 1000} s; the command may still be running in the file`)

const parse = <TSchema extends z.ZodType>(schema: TSchema, data: RawData): z.infer<TSchema> | null => {
  try {
    const parsed = schema.safeParse(JSON.parse(data.toString()))

    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const send = (socket: WebSocket, message: object): void => {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message))
  }
}

// Every socket error is followed by a 'close' event, which is where connections are cleaned up. This listener only
// keeps an error (a malformed frame, an oversized message) from becoming an uncaught exception that ends the process.
const ignoreErrors = (socket: WebSocket): void => {
  socket.on('error', () => undefined)
}

// The plugin UI runs in an iframe with an opaque origin and sends `Origin: null`; Node agents send none. Any http(s)
// origin is a web page, which is refused here. A sandboxed iframe on a web page can also send `null`, so the
// handshake is what actually authenticates; this check only keeps ordinary pages out early.
const isAllowedOrigin = (request: IncomingMessage): boolean => {
  const origin = request.headers.origin

  return origin === undefined || origin === 'null'
}

// The plugin connects to "localhost" (Figma's manifest accepts no IP address), which can resolve to either loopback
// address. The hub holds the port on both, so no other program can listen on the one the hub left free and sit
// between the plugin and the hub.
const IPV4_LOOPBACK = '127.0.0.1'
const IPV6_LOOPBACK = '::1'

const listenOn = (server: Server, port: number, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : port)
    })
  })

// EADDRNOTAVAIL: the host has no ::1 address. EAFNOSUPPORT: the host has no IPv6 at all. Either way no program can
// listen on ::1, so there is nothing to hold.
export const isMissingIpv6 = (error: unknown): boolean =>
  hasCode(error, 'EADDRNOTAVAIL') || hasCode(error, 'EAFNOSUPPORT')

// close() only stops accepting and waits for open connections; one that never upgraded (a partial HTTP request) would
// keep it waiting on the peer. Upgraded sockets have left the server and are terminated separately.
const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })

export class Hub {
  private readonly plugins = new Map<string, IPluginSession>()
  private readonly pending = new Map<string, IPending>()
  private readonly sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: (info: { req: IncomingMessage }) => isAllowedOrigin(info.req),
  })
  private readonly servers: Server[] = []

  constructor(private readonly token: string) {
    this.sockets.on('connection', (socket) => this.accept(socket))
  }

  // Binds 127.0.0.1 first (port 0 picks a free port), then ::1 on the same port. A host without IPv6 loopback has
  // no ::1 for anyone to listen on, so 127.0.0.1 alone is complete there. Any other failure, EADDRINUSE included,
  // releases both and is thrown.
  async listen(port: number): Promise<number> {
    const ipv4 = this.createServer()
    const bound = await listenOn(ipv4, port, IPV4_LOOPBACK)
    this.servers.push(ipv4)

    const ipv6 = this.createServer()

    try {
      await listenOn(ipv6, bound, IPV6_LOOPBACK)
      this.servers.push(ipv6)
    } catch (error) {
      if (!isMissingIpv6(error)) {
        await this.close()
        throw error
      }
    }

    return bound
  }

  sessions(): SessionInfo[] {
    return Array.from(this.plugins, ([session, plugin]) => ({
      session,
      file: plugin.file,
      connectedAt: plugin.connectedAt.toISOString(),
    }))
  }

  request(session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> {
    return new Promise((resolve) => this.forward(session, command, timeoutMs, null, resolve))
  }

  close(): Promise<void> {
    for (const id of this.pending.keys()) {
      this.settle(id, failure('The bridge hub shut down before Figma answered'))
    }

    for (const client of this.sockets.clients) {
      client.terminate()
    }

    this.sockets.close()

    return Promise.all(this.servers.splice(0).map(closeServer)).then(() => undefined)
  }

  private createServer(): Server {
    const server = createServer((_request, response) => response.writeHead(426).end())
    server.on('upgrade', (request, socket, head) =>
      this.sockets.handleUpgrade(request, socket, head, (client) => this.sockets.emit('connection', client, request))
    )

    return server
  }

  private accept(socket: WebSocket): void {
    ignoreErrors(socket)

    const hubNonce = createNonce()
    // The deadline runs until an agent has proved the token, or a plugin has also registered its file.
    const deadline = setTimeout(() => socket.terminate(), HANDSHAKE_TIMEOUT_MS)
    socket.once('close', () => clearTimeout(deadline))
    send(socket, { type: 'challenge', nonce: hubNonce })

    socket.once('message', (data) => {
      const hello = parse(HelloSchema, data)

      if (hello === null || !isValidProof(hello.proof, this.token, hello.role, hubNonce, hello.nonce)) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized')
        return
      }

      send(socket, { type: 'welcome', proof: createProof(this.token, 'hub', hubNonce, hello.nonce) })

      if (hello.role === 'agent') {
        clearTimeout(deadline)
        this.acceptAgent(socket)
        return
      }

      socket.once('message', (registration) => {
        const message = parse(RegisterSchema, registration)

        if (message === null) {
          socket.close(CLOSE_BAD_MESSAGE, 'Expected the file registration')
          return
        }

        clearTimeout(deadline)
        this.acceptPlugin(socket, message.file)
      })
    })
  }

  private acceptPlugin(socket: WebSocket, file: BridgeFile): void {
    const session = randomUUID()

    // A plugin reconnecting from the same file replaces its stale session; only an authenticated socket gets here.
    if (file.key !== null) {
      for (const [id, plugin] of this.plugins) {
        if (plugin.file.key === file.key) {
          this.dropPlugin(id, 'The Figma plugin for this file reconnected before answering')
          plugin.socket.close(CLOSE_REPLACED, 'Replaced by a newer connection from the same file')
        }
      }
    }

    this.plugins.set(session, { socket, file, connectedAt: new Date() })
    send(socket, { type: 'registered', session })
    socket.on('message', (data) => {
      const message = parse(ResponseSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      // A late answer to a request that already timed out, or an id this session was never sent, is dropped.
      if (this.pending.get(message.id)?.session === session) {
        this.settle(message.id, message.result)
      }
    })
    socket.on('close', () => this.dropPlugin(session, 'The Figma plugin disconnected before answering'))
  }

  private acceptAgent(socket: WebSocket): void {
    socket.on('message', (data) => {
      const message = parse(AgentMessageSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      // Ids are the agent's own; one still waiting must not be reused, or its answers could not be told apart.
      if (this.isOutstanding(socket, message.id)) {
        socket.close(CLOSE_BAD_MESSAGE, `Request id ${message.id} is already waiting for an answer`)
        return
      }

      if (message.type === 'sessions') {
        send(socket, { type: 'sessions', id: message.id, sessions: this.sessions() })
        return
      }

      this.forward(message.session, message.command, message.timeoutMs, { socket, id: message.id }, (result) =>
        send(socket, { type: 'response', id: message.id, result })
      )
    })
    socket.on('close', () => {
      for (const [id, waiting] of this.pending) {
        if (waiting.agent?.socket === socket) {
          clearTimeout(waiting.timer)
          this.pending.delete(id)
        }
      }
    })
  }

  private forward(
    requested: string | null,
    command: Command,
    timeoutMs: number,
    agent: IPending['agent'],
    resolve: (result: CommandResult) => void
  ): void {
    const target = this.resolveSession(requested)

    if ('ok' in target) {
      resolve(target)
      return
    }

    // The id the plugin sees is the hub's own, so two agents that pick the same id cannot receive each other's answer.
    const id = randomUUID()
    const timer = setTimeout(() => this.settle(id, timedOut(timeoutMs)), timeoutMs)
    this.pending.set(id, { session: target.session, agent, resolve, timer })
    send(target.plugin.socket, { type: 'request', id, command })
  }

  private isOutstanding(socket: WebSocket, id: string): boolean {
    for (const waiting of this.pending.values()) {
      if (waiting.agent?.socket === socket && waiting.agent.id === id) {
        return true
      }
    }

    return false
  }

  private settle(id: string, result: CommandResult): void {
    const waiting = this.pending.get(id)

    if (waiting === undefined) {
      return
    }

    this.pending.delete(id)
    clearTimeout(waiting.timer)
    waiting.resolve(result)
  }

  private resolveSession(requested: string | null): ITarget | CommandResult {
    if (requested !== null) {
      const plugin = this.plugins.get(requested)

      return plugin === undefined
        ? failure(`No connected Figma file has session ${requested}`)
        : { session: requested, plugin }
    }

    if (this.plugins.size > 1) {
      return failure('Several Figma files are connected: pass the session of the one to use (see figma_status)')
    }

    const [only] = this.plugins

    if (only === undefined) {
      return failure('No Figma file is connected: run the Figma MCP Bridge plugin in the file (Plugins › Development)')
    }

    return { session: only[0], plugin: only[1] }
  }

  private dropPlugin(session: string, reason: string): void {
    this.plugins.delete(session)

    for (const [id, waiting] of this.pending) {
      if (waiting.session === session) {
        this.settle(id, failure(reason))
      }
    }
  }
}

interface IAgentPending {
  timer: NodeJS.Timeout
  // Called with the hub's reply, or with null when the reply will not come (timeout, lost connection).
  deliver: (message: z.infer<typeof HubToAgentSchema> | null) => void
}

class RemoteAgent {
  private readonly pending = new Map<string, IAgentPending>()

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = parse(HubToAgentSchema, data)

      if (message !== null) {
        this.settle(message.id, message)
      }
    })
    socket.on('close', () => {
      for (const id of this.pending.keys()) {
        this.settle(id, null)
      }
    })
  }

  // Connects to the process listening on the port, and accepts it as the hub only once it proves it knows the token.
  static connect(port: number, token: string, signal: AbortSignal): Promise<RemoteAgent> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { maxPayload: MAX_MESSAGE_BYTES })
      const clientNonce = createNonce()
      let hubNonce: string | null = null
      let reason: string | null = null
      ignoreErrors(socket)

      if (signal.aborted) {
        socket.terminate()
        reject(new Error('The bridge closed before connecting to the hub'))
        return
      }

      const abort = (): void => {
        reason = 'The bridge closed while connecting to the hub'
        socket.terminate()
      }
      signal.addEventListener('abort', abort, { once: true })

      const deadline = setTimeout(() => {
        reason = `The process listening on port ${port} did not complete the handshake in time`
        socket.terminate()
      }, HANDSHAKE_TIMEOUT_MS)
      const onClose = (code: number, closeReason: Buffer): void => {
        clearTimeout(deadline)
        signal.removeEventListener('abort', abort)
        reject(new Error(reason ?? `The bridge hub closed the connection: ${code} ${closeReason.toString()}`))
      }
      const onMessage = (data: RawData): void => {
        if (hubNonce === null) {
          const challenge = parse(ChallengeSchema, data)

          if (challenge === null) {
            reason = `The process listening on port ${port} is not a bridge hub`
            socket.terminate()
            return
          }

          hubNonce = challenge.nonce
          send(socket, {
            type: 'hello',
            role: 'agent',
            nonce: clientNonce,
            proof: createProof(token, 'agent', hubNonce, clientNonce),
          })
          return
        }

        const welcome = parse(WelcomeSchema, data)

        if (welcome === null || !isValidProof(welcome.proof, token, 'hub', hubNonce, clientNonce)) {
          reason = `The process listening on port ${port} could not prove it knows the bridge token`
          socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized')
          return
        }

        clearTimeout(deadline)
        signal.removeEventListener('abort', abort)
        socket.off('close', onClose)
        socket.off('message', onMessage)
        resolve(new RemoteAgent(socket))
      }

      socket.on('close', onClose)
      socket.on('message', onMessage)
    })
  }

  onClose(listener: () => void): void {
    this.socket.on('close', listener)
  }

  request(session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> {
    return new Promise((resolve) => {
      const build = (id: string): object => ({ type: 'request', id, session, command, timeoutMs })

      this.track(timeoutMs, build, (message) => {
        if (message === null) {
          resolve(failure('Lost the connection to the bridge hub, or Figma did not answer in time'))
          return
        }

        resolve(message.type === 'response' ? message.result : failure('Unexpected reply from the bridge hub'))
      })
    })
  }

  sessions(): Promise<SessionInfo[]> {
    return new Promise((resolve, reject) => {
      const build = (id: string): object => ({ type: 'sessions', id })

      this.track(HANDSHAKE_TIMEOUT_MS, build, (message) => {
        if (message?.type !== 'sessions') {
          reject(new Error('The bridge hub did not list the sessions'))
          return
        }

        resolve(message.sessions)
      })
    })
  }

  close(): void {
    this.socket.close()
  }

  private track(timeoutMs: number, build: (id: string) => object, deliver: IAgentPending['deliver']): void {
    if (this.socket.readyState !== WebSocket.OPEN) {
      deliver(null)
      return
    }

    const id = randomUUID()
    const timer = setTimeout(() => this.settle(id, null), timeoutMs)
    this.pending.set(id, { timer, deliver })
    send(this.socket, build(id))
  }

  private settle(id: string, message: z.infer<typeof HubToAgentSchema> | null): void {
    const waiting = this.pending.get(id)

    if (waiting === undefined) {
      return
    }

    this.pending.delete(id)
    clearTimeout(waiting.timer)
    waiting.deliver(message)
  }
}

type BridgeState =
  { role: 'hub'; hub: Hub } | { role: 'agent'; agent: RemoteAgent } | { role: 'connecting'; lastError: string | null }

// Every MCP client (each Claude Code or OpenCode session) starts its own server process. The first to bind the port
// becomes the hub that plugins connect to; the others connect to it as agents, and one of them takes over when the hub
// exits.
export class Bridge {
  private state: BridgeState = { role: 'connecting', lastError: null }
  private retryTimer: NodeJS.Timeout | null = null
  // Aborted by close(), so a handshake still in flight ends at once instead of at its deadline.
  private readonly closing = new AbortController()

  constructor(
    private readonly token: string,
    private readonly port: number
  ) {}

  get role(): BridgeState['role'] {
    return this.state.role
  }

  async start(): Promise<void> {
    const hub = new Hub(this.token)

    try {
      await hub.listen(this.port)
    } catch (error) {
      if (hasCode(error, 'EADDRINUSE')) {
        await this.join()
        return
      }

      this.retry(error)
      return
    }

    // close() ran while the port was being bound.
    if (this.closing.signal.aborted) {
      await hub.close()
      return
    }

    this.state = { role: 'hub', hub }
  }

  request(session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> {
    if (this.state.role === 'connecting') {
      const detail = this.state.lastError === null ? '' : `: ${this.state.lastError}`

      return Promise.resolve(failure(`The bridge is not connected yet${detail}`))
    }

    return this.state.role === 'hub'
      ? this.state.hub.request(session, command, timeoutMs)
      : this.state.agent.request(session, command, timeoutMs)
  }

  sessions(): Promise<SessionInfo[]> {
    if (this.state.role === 'connecting') {
      return Promise.resolve([])
    }

    return this.state.role === 'hub' ? Promise.resolve(this.state.hub.sessions()) : this.state.agent.sessions()
  }

  async close(): Promise<void> {
    this.closing.abort()

    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
    }

    if (this.state.role === 'hub') {
      await this.state.hub.close()
    }

    if (this.state.role === 'agent') {
      this.state.agent.close()
    }
  }

  private async join(): Promise<void> {
    let agent: RemoteAgent

    try {
      agent = await RemoteAgent.connect(this.port, this.token, this.closing.signal)
    } catch (error) {
      this.retry(error)
      return
    }

    // close() ran while the handshake was in flight.
    if (this.closing.signal.aborted) {
      agent.close()
      return
    }

    this.state = { role: 'agent', agent }
    agent.onClose(() => this.retry(new Error('Lost the connection to the bridge hub')))
  }

  private retry(error: unknown): void {
    this.state = { role: 'connecting', lastError: error instanceof Error ? error.message : String(error) }

    if (this.closing.signal.aborted) {
      return
    }

    this.retryTimer = setTimeout(() => void this.start(), RECONNECT_DELAY_MS)
  }
}
