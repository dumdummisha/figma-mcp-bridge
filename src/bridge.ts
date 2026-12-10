import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'

import { hasErrorCode } from '@dumdummisha/mcp-kit'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import { type z } from 'zod'

import { createNonce, createProof, isValidProof } from './handshake.js'
import {
  AgentMessageSchema,
  type BridgeFile,
  ChallengeSchema,
  type Command,
  type CommandFailure,
  type CommandResult,
  HelloSchema,
  HubToAgentSchema,
  MAX_MESSAGE_BYTES,
  RegisterSchema,
  ResponseSchema,
  type SessionInfo,
  WelcomeSchema,
} from './protocol.js'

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
  session: string
  socket: WebSocket
  file: BridgeFile
  connectedAt: Date
}

interface IPending {
  plugin: IPluginSession
  // The agent connection and its own id for the request, or null for a request made by the hub's own session.
  agent: { socket: WebSocket; id: string } | null
  resolve: (result: CommandResult) => void
  timer: NodeJS.Timeout
}

const failure = (message: string): CommandFailure => ({ ok: false, error: { message }, logs: [] })

// A request that settles before reaching Figma changed nothing in the file.
export const notSent = (reason: string): CommandFailure => failure(`${reason}. The command was not sent to Figma.`)

// Once a command has reached Figma, a missing reply says nothing about whether it ran.
const lost = (reason: string): CommandResult =>
  failure(`${reason}. The command may have run: inspect the file before running it again.`)

const timedOut = (timeoutMs: number): CommandResult =>
  lost(`Figma did not answer within ${timeoutMs / 1000} s, and Figma cannot stop a command that is still running`)

const cancelled = (): CommandResult => lost('The request was cancelled after it was sent')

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
  hasErrorCode(error, 'EADDRNOTAVAIL') || hasErrorCode(error, 'EAFNOSUPPORT')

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

  constructor(private readonly token: string) {}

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
    return Array.from(this.plugins.values(), ({ session, file, connectedAt }) => ({
      session,
      file,
      connectedAt: connectedAt.toISOString(),
    }))
  }

  // A cancelled request releases its bookkeeping; the plugin stays busy until the command really ends.
  request(session: string | null, command: Command, timeoutMs: number, signal: AbortSignal): Promise<CommandResult> {
    const plugin = this.resolveSession(session)

    if ('ok' in plugin) {
      return Promise.resolve(plugin)
    }

    return new Promise((resolve) => {
      const cancel = (): void => this.settle(id, cancelled())

      const id = this.dispatch(plugin, command, timeoutMs, null, (result) => {
        signal.removeEventListener('abort', cancel)
        resolve(result)
      })

      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  close(): Promise<void> {
    for (const id of this.pending.keys()) {
      this.settle(id, lost('The bridge hub shut down before Figma answered'))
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
      this.sockets.handleUpgrade(request, socket, head, (client) => this.accept(client))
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
      for (const stale of this.plugins.values()) {
        if (stale.file.key === file.key) {
          this.dropPlugin(stale, 'The Figma plugin for this file reconnected before answering')
          stale.socket.close(CLOSE_REPLACED, 'Replaced by a newer connection from the same file')
        }
      }
    }

    const plugin = { session, socket, file, connectedAt: new Date() }
    this.plugins.set(session, plugin)
    send(socket, { type: 'registered', session })

    socket.on('message', (data) => {
      const message = parse(ResponseSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      // A late answer to a request that already timed out, or an id this session was never sent, is dropped.
      if (this.pending.get(message.id)?.plugin === plugin) {
        this.settle(message.id, message.result)
      }
    })

    socket.on('close', () => this.dropPlugin(plugin, 'The Figma plugin disconnected before answering'))
  }

  private acceptAgent(socket: WebSocket): void {
    socket.on('message', (data) => {
      const message = parse(AgentMessageSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      const outstanding = this.findAgentRequest(socket, message.id)

      if (message.type === 'cancel') {
        if (outstanding !== undefined) {
          this.release(outstanding)
        }

        return
      }

      // Ids are the agent's own; one still waiting must not be reused, or its answers could not be told apart.
      if (outstanding !== undefined) {
        socket.close(CLOSE_BAD_MESSAGE, `Request id ${message.id} is already waiting for an answer`)
        return
      }

      if (message.type === 'sessions') {
        send(socket, { type: 'sessions', id: message.id, sessions: this.sessions() })
        return
      }

      const reply = (result: CommandResult): void => send(socket, { type: 'response', id: message.id, result })
      const plugin = this.resolveSession(message.session)

      if ('ok' in plugin) {
        reply(plugin)
        return
      }

      this.dispatch(plugin, message.command, message.timeoutMs, { socket, id: message.id }, reply)
    })

    socket.on('close', () => {
      for (const [id, waiting] of this.pending) {
        if (waiting.agent?.socket === socket) {
          this.release(id)
        }
      }
    })
  }

  private dispatch(
    plugin: IPluginSession,
    command: Command,
    timeoutMs: number,
    agent: IPending['agent'],
    resolve: (result: CommandResult) => void
  ): string {
    // The id the plugin sees is the hub's own, so two agents that pick the same id cannot receive each other's answer.
    const id = randomUUID()
    const timer = setTimeout(() => this.settle(id, timedOut(timeoutMs)), timeoutMs)
    this.pending.set(id, { plugin, agent, resolve, timer })
    send(plugin.socket, { type: 'request', id, command })

    return id
  }

  private findAgentRequest(socket: WebSocket, agentId: string): string | undefined {
    for (const [id, waiting] of this.pending) {
      if (waiting.agent?.socket === socket && waiting.agent.id === agentId) {
        return id
      }
    }

    return undefined
  }

  private release(id: string): IPending | undefined {
    const waiting = this.pending.get(id)

    if (waiting !== undefined) {
      this.pending.delete(id)
      clearTimeout(waiting.timer)
    }

    return waiting
  }

  private settle(id: string, result: CommandResult): void {
    this.release(id)?.resolve(result)
  }

  private resolveSession(requested: string | null): IPluginSession | CommandResult {
    if (requested === null && this.plugins.size > 1) {
      return notSent('Several Figma files are connected: pass the session of the one to use (see figma_status)')
    }

    const [only] = this.plugins.values()
    const plugin = requested === null ? only : this.plugins.get(requested)

    if (plugin === undefined) {
      return notSent(
        requested === null
          ? 'No Figma file is connected: run the Figma MCP Bridge plugin in the file, in the Figma desktop app (Plugins › Development)'
          : 'No connected Figma file has the given session (see figma_status)'
      )
    }

    // A plugin stays listed until its socket's close event; a request sent while it is closing would not arrive.
    if (plugin.socket.readyState !== WebSocket.OPEN) {
      return notSent('The Figma plugin for this file is disconnecting')
    }

    return plugin
  }

  private dropPlugin(plugin: IPluginSession, reason: string): void {
    this.plugins.delete(plugin.session)

    for (const [id, waiting] of this.pending) {
      if (waiting.plugin === plugin) {
        this.settle(id, lost(reason))
      }
    }
  }
}

type HubMessage = z.infer<typeof HubToAgentSchema>

// Why a wait for the hub ended without its reply.
type Unanswered = 'unsent' | 'closed' | 'expired' | 'cancelled'

class RemoteAgent {
  // Each settles one wait, with the hub's reply or with why none came.
  private readonly pending = new Map<string, (outcome: HubMessage | Unanswered) => void>()

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = parse(HubToAgentSchema, data)

      // A peer that sends something other than a reply is not a working hub; closing settles every wait.
      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      // A reply to a wait that already expired or was cancelled is dropped.
      this.pending.get(message.id)?.(message)
    })

    socket.on('close', () => {
      for (const settle of this.pending.values()) {
        settle('closed')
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

  // The agent keeps the caller's deadline itself, so a hub that stops answering cannot hold the caller past it. On
  // expiry or cancellation it tells the hub to release its side; the plugin still finishes the command.
  async request(
    session: string | null,
    command: Command,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<CommandResult> {
    const id = randomUUID()
    const outcome = await this.ask({ type: 'request', id, session, command, timeoutMs }, timeoutMs, signal)

    switch (outcome) {
      case 'unsent':
        return notSent('Lost the connection to the bridge hub')
      case 'closed':
        return lost('Lost the connection to the bridge hub before Figma answered')
      case 'expired':
        send(this.socket, { type: 'cancel', id })
        return timedOut(timeoutMs)
      case 'cancelled':
        send(this.socket, { type: 'cancel', id })
        return cancelled()
      default:
        return outcome.type === 'response' ? outcome.result : failure('Unexpected reply from the bridge hub')
    }
  }

  // The hub lists sessions synchronously, so a cancelled or expired listing only ends the local wait.
  async sessions(signal: AbortSignal): Promise<SessionInfo[]> {
    const outcome = await this.ask({ type: 'sessions', id: randomUUID() }, HANDSHAKE_TIMEOUT_MS, signal)

    if (typeof outcome === 'string' || outcome.type !== 'sessions') {
      throw new Error('The bridge hub did not list the sessions')
    }

    return outcome.sessions
  }

  close(): void {
    this.socket.close()
  }

  private ask(
    message: z.infer<typeof AgentMessageSchema>,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<HubMessage | Unanswered> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve('unsent')
    }

    return new Promise((resolve) => {
      const settle = (outcome: HubMessage | Unanswered): void => {
        this.pending.delete(message.id)
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        resolve(outcome)
      }

      const cancel = (): void => settle('cancelled')
      const timer = setTimeout(() => settle('expired'), timeoutMs)

      this.pending.set(message.id, settle)
      signal.addEventListener('abort', cancel, { once: true })
      send(this.socket, message)
    })
  }
}

// What figma_status reports. Until the bridge is connected, `next` says why a command is not sent and what to do.
export type BridgeStatus =
  | { role: 'starting'; next: string }
  | { role: 'unavailable'; error: string }
  | { role: 'connecting'; lastError: string | null; next: string; port: number }
  | { role: 'hub' | 'agent'; port: number; sessions: SessionInfo[]; next?: string }

type BridgeState =
  | { role: 'starting'; next: string }
  | { role: 'unavailable'; error: string }
  | { role: 'connecting'; lastError: string | null; next: string }
  | { role: 'hub'; hub: Hub; port: number }
  | { role: 'agent'; agent: RemoteAgent }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const NO_FILE_ADVICE =
  'No Figma file is connected: run Plugins › Development › Figma MCP Bridge in the file, in the Figma desktop app'

// The plugin cannot fix a failed election, so each remedy names what can, by the cause the bridge observed.
const portAdvice = (port: number): string =>
  `If this persists, the program holding port ${port} is not a bridge hub with this session's token (an older ` +
  `agent session or another program); lsof -nP -iTCP:${port} names it. Running the Figma plugin does not fix this`

const BIND_ADVICE =
  'If this persists, check that the loopback interface is up and that this process may listen on it. Running the ' +
  'Figma plugin does not fix this'

const HUB_LOST_ADVICE = 'The hub session ended; this session takes over or joins the next hub'

const connected = (role: 'hub' | 'agent', port: number, sessions: SessionInfo[]): BridgeStatus =>
  sessions.length === 0 ? { role, port, sessions, next: NO_FILE_ADVICE } : { role, port, sessions }

// Every MCP client (each Claude Code or OpenCode session) starts its own server process. The first to bind the port
// becomes the hub that plugins connect to; the others connect to it as agents, and one of them takes over when the hub
// exits.
export class Bridge {
  private state: BridgeState = { role: 'starting', next: 'The bridge is loading its token; try again in a moment' }
  private retryTimer: NodeJS.Timeout | undefined
  // Aborted by close(), so a handshake still in flight ends at once instead of at its deadline.
  private readonly closing = new AbortController()

  // Settles once an in-flight token load has finished, its temporary-file cleanup included.
  private loading: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly loadToken: (signal: AbortSignal) => Promise<string>,
    private readonly port: number
  ) {}

  // Loads the token, then joins or becomes the hub. A token that cannot be loaded leaves the bridge unavailable with
  // the reason, and no listener starts.
  async start(): Promise<void> {
    const loading = this.loadToken(this.closing.signal)
    let token: string

    this.loading = loading.catch(() => undefined)

    try {
      token = await loading
    } catch (error) {
      this.state = { role: 'unavailable', error: `The bridge could not load its token: ${messageOf(error)}` }
      return
    }

    if (this.closing.signal.aborted) {
      return
    }

    this.state = {
      role: 'connecting',
      lastError: null,
      next: 'The bridge is joining or starting the hub; try again in a moment',
    }

    await this.elect(token)
  }

  async status(signal: AbortSignal): Promise<BridgeStatus> {
    const { state } = this

    switch (state.role) {
      case 'hub':
        return connected('hub', state.port, state.hub.sessions())
      case 'agent':
        return connected('agent', this.port, await state.agent.sessions(signal))
      case 'connecting':
        return { ...state, port: this.port }
      default:
        return state
    }
  }

  async request(
    session: string | null,
    command: Command,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<CommandResult> {
    const { state } = this

    if (signal.aborted) {
      return notSent('The request was cancelled')
    }

    switch (state.role) {
      case 'hub':
        return state.hub.request(session, command, timeoutMs, signal)
      case 'agent':
        return state.agent.request(session, command, timeoutMs, signal)
      case 'unavailable':
        return failure(state.error)
      case 'connecting':
        return notSent(
          state.lastError === null ? state.next : `The bridge is not connected: ${state.lastError}. ${state.next}`
        )
      case 'starting':
        return notSent(state.next)
    }
  }

  async close(): Promise<void> {
    this.closing.abort()
    clearTimeout(this.retryTimer)
    await this.loading

    if (this.state.role === 'hub') {
      await this.state.hub.close()
    }

    if (this.state.role === 'agent') {
      this.state.agent.close()
    }
  }

  private async elect(token: string): Promise<void> {
    const hub = new Hub(token)
    let port: number

    try {
      port = await hub.listen(this.port)
    } catch (error) {
      if (hasErrorCode(error, 'EADDRINUSE')) {
        await this.join(token)
        return
      }

      this.retry(token, error, BIND_ADVICE)
      return
    }

    // close() ran while the port was being bound.
    if (this.closing.signal.aborted) {
      await hub.close()
      return
    }

    this.state = { role: 'hub', hub, port }
  }

  private async join(token: string): Promise<void> {
    let agent: RemoteAgent

    try {
      agent = await RemoteAgent.connect(this.port, token, this.closing.signal)
    } catch (error) {
      this.retry(token, error, portAdvice(this.port))
      return
    }

    // close() ran while the handshake was in flight.
    if (this.closing.signal.aborted) {
      agent.close()
      return
    }

    this.state = { role: 'agent', agent }
    agent.onClose(() => this.retry(token, new Error('Lost the connection to the bridge hub'), HUB_LOST_ADVICE))
  }

  private retry(token: string, error: unknown, advice: string): void {
    if (this.closing.signal.aborted) {
      return
    }

    const next = `The bridge retries every ${RECONNECT_DELAY_MS / 1000} s. ${advice}`
    this.state = { role: 'connecting', lastError: messageOf(error), next }
    this.retryTimer = setTimeout(() => void this.elect(token), RECONNECT_DELAY_MS)
  }
}
