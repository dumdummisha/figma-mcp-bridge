import { randomUUID } from 'node:crypto'
import { type IncomingMessage } from 'node:http'

import { type RawData, WebSocket, WebSocketServer } from 'ws'
import { type z } from 'zod'

import {
  AgentMessageSchema,
  type BridgeFile,
  type Command,
  type CommandResult,
  HelloSchema,
  HubToAgentSchema,
  PluginMessageSchema,
  type SessionInfo,
} from './protocol.js'
import { hasCode } from './token.js'

// An authenticated client sends its hello right after the socket opens; this bounds how long an unauthenticated
// socket may hold a connection before the hub drops it.
const HELLO_TIMEOUT_MS = 5000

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

interface IPending {
  session: string
  agent: WebSocket | null
  resolve: (result: CommandResult) => void
}

const failure = (message: string): CommandResult => ({ ok: false, error: { message }, logs: [] })

const parse = <TSchema extends z.ZodType>(schema: TSchema, data: RawData): z.infer<TSchema> | null => {
  try {
    const parsed = schema.safeParse(JSON.parse(data.toString()))

    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// The plugin UI runs in an iframe with an opaque origin and sends `Origin: null`; Node agents send none. Any http(s)
// origin is a web page, which is refused here. A sandboxed iframe on a web page can also send `null`, so the token
// is what actually authenticates; this check only keeps ordinary pages out early.
const isAllowedOrigin = (request: IncomingMessage): boolean => {
  const origin = request.headers.origin

  return origin === undefined || origin === 'null'
}

export class Hub {
  private readonly plugins = new Map<string, IPluginSession>()
  private readonly pending = new Map<string, IPending>()
  private server: WebSocketServer | null = null

  constructor(private readonly token: string) {}

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port,
        verifyClient: (info: { req: IncomingMessage }) => isAllowedOrigin(info.req),
      })

      server.once('error', reject)
      server.once('listening', () => {
        server.off('error', reject)
        this.server = server
        server.on('connection', (socket) => this.accept(socket))

        const address = server.address()
        resolve(typeof address === 'object' && address !== null ? address.port : port)
      })
    })
  }

  sessions(): SessionInfo[] {
    return [...this.plugins.entries()].map(([session, plugin]) => ({
      session,
      file: plugin.file,
      connectedAt: plugin.connectedAt.toISOString(),
    }))
  }

  request(session: string | null, command: Command): Promise<CommandResult> {
    return new Promise((resolve) => this.forward(randomUUID(), session, command, null, resolve))
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.server?.clients ?? []) {
        client.terminate()
      }

      if (this.server === null) {
        resolve()
        return
      }

      this.server.close(() => resolve())
    })
  }

  private accept(socket: WebSocket): void {
    const helloTimer = setTimeout(() => socket.close(CLOSE_UNAUTHORIZED, 'No hello received'), HELLO_TIMEOUT_MS)

    socket.once('message', (data) => {
      clearTimeout(helloTimer)
      const hello = parse(HelloSchema, data)

      if (hello === null || hello.token !== this.token) {
        socket.close(CLOSE_UNAUTHORIZED, 'Unauthorized')
        return
      }

      if (hello.role === 'plugin') {
        this.acceptPlugin(socket, hello.file)
        return
      }

      this.acceptAgent(socket)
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
    socket.send(JSON.stringify({ type: 'welcome', session }))
    socket.on('message', (data) => {
      const message = parse(PluginMessageSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      const waiting = this.pending.get(message.id)

      if (waiting === undefined || waiting.session !== session) {
        return
      }

      this.pending.delete(message.id)
      waiting.resolve(message.result)
    })
    socket.on('close', () => this.dropPlugin(session, 'The Figma plugin disconnected before answering'))
  }

  private acceptAgent(socket: WebSocket): void {
    socket.send(JSON.stringify({ type: 'welcome' }))
    socket.on('message', (data) => {
      const message = parse(AgentMessageSchema, data)

      if (message === null) {
        socket.close(CLOSE_BAD_MESSAGE, 'Malformed message')
        return
      }

      if (message.type === 'sessions') {
        socket.send(JSON.stringify({ type: 'sessions', id: message.id, sessions: this.sessions() }))
        return
      }

      this.forward(message.id, message.session, message.command, socket, (result) =>
        socket.send(JSON.stringify({ type: 'response', id: message.id, result }))
      )
    })
    socket.on('close', () => {
      for (const [id, waiting] of this.pending) {
        if (waiting.agent === socket) {
          this.pending.delete(id)
        }
      }
    })
  }

  private forward(
    id: string,
    requested: string | null,
    command: Command,
    agent: WebSocket | null,
    resolve: (result: CommandResult) => void
  ): void {
    const session = this.resolveSession(requested)

    if (typeof session !== 'string') {
      resolve(session)
      return
    }

    this.pending.set(id, { session, agent, resolve })
    this.plugins.get(session)?.socket.send(JSON.stringify({ type: 'request', id, command }))
  }

  private resolveSession(requested: string | null): string | CommandResult {
    if (requested !== null) {
      return this.plugins.has(requested) ? requested : failure(`No connected Figma file has session ${requested}`)
    }

    const [only, ...others] = this.plugins.keys()

    if (only === undefined) {
      return failure('No Figma file is connected: run the Figma MCP Bridge plugin in the file (Plugins › Development)')
    }

    if (others.length > 0) {
      return failure('Several Figma files are connected: pass the session of the one to use (see figma_status)')
    }

    return only
  }

  private dropPlugin(session: string, reason: string): void {
    this.plugins.delete(session)

    for (const [id, waiting] of this.pending) {
      if (waiting.session === session) {
        this.pending.delete(id)
        waiting.resolve(failure(reason))
      }
    }
  }
}

class RemoteAgent {
  private readonly pending = new Map<string, (message: z.infer<typeof HubToAgentSchema>) => void>()

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = parse(HubToAgentSchema, data)

      if (message === null || message.type === 'welcome') {
        return
      }

      const waiting = this.pending.get(message.id)
      this.pending.delete(message.id)
      waiting?.(message)
    })
    socket.on('close', () => {
      for (const waiting of this.pending.values()) {
        waiting({
          type: 'response',
          id: '',
          result: failure('Lost the connection to the bridge hub before it answered'),
        })
      }

      this.pending.clear()
    })
  }

  static connect(port: number, token: string): Promise<RemoteAgent> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`)

      socket.once('error', reject)
      socket.once('close', (code, reason) =>
        reject(new Error(`Hub closed the connection: ${code} ${reason.toString()}`))
      )
      socket.once('open', () => socket.send(JSON.stringify({ type: 'hello', role: 'agent', token })))
      socket.once('message', (data) => {
        const message = parse(HubToAgentSchema, data)

        if (message?.type !== 'welcome') {
          socket.close()
          return
        }

        socket.removeAllListeners('error')
        socket.removeAllListeners('close')
        resolve(new RemoteAgent(socket))
      })
    })
  }

  onClose(listener: () => void): void {
    this.socket.on('close', listener)
  }

  request(session: string | null, command: Command): Promise<CommandResult> {
    const id = randomUUID()

    return new Promise((resolve) => {
      this.pending.set(id, (message) =>
        resolve(message.type === 'response' ? message.result : failure('Unexpected reply from the hub'))
      )
      this.socket.send(JSON.stringify({ type: 'request', id, session, command }))
    })
  }

  sessions(): Promise<SessionInfo[]> {
    const id = randomUUID()

    return new Promise((resolve, reject) => {
      this.pending.set(id, (message) => {
        if (message.type !== 'sessions') {
          reject(new Error('Lost the connection to the bridge hub before it listed the sessions'))
          return
        }

        resolve(message.sessions)
      })
      this.socket.send(JSON.stringify({ type: 'sessions', id }))
    })
  }

  close(): void {
    this.socket.close()
  }
}

type BridgeState =
  { role: 'hub'; hub: Hub } | { role: 'agent'; agent: RemoteAgent } | { role: 'connecting'; lastError: string | null }

// Every MCP client (each Claude Code or OpenCode session) starts its own server process. The first to bind the port
// becomes the hub that plugins connect to; the others connect to it as agents, and one of them takes over when the hub
// exits.
export class Bridge {
  private state: BridgeState = { role: 'connecting', lastError: null }
  private isClosed = false
  private retryTimer: NodeJS.Timeout | null = null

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
      this.state = { role: 'hub', hub }
      return
    } catch (error) {
      if (!hasCode(error, 'EADDRINUSE')) {
        this.retry(error)
        return
      }
    }

    try {
      const agent = await RemoteAgent.connect(this.port, this.token)
      this.state = { role: 'agent', agent }
      agent.onClose(() => this.retry(new Error('Lost the connection to the bridge hub')))
    } catch (error) {
      this.retry(error)
    }
  }

  async request(session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> {
    if (this.state.role === 'connecting') {
      return failure(
        `The bridge is not connected yet${this.state.lastError === null ? '' : `: ${this.state.lastError}`}`
      )
    }

    const answer =
      this.state.role === 'hub' ? this.state.hub.request(session, command) : this.state.agent.request(session, command)
    let timer: NodeJS.Timeout | null = null
    const timeout = new Promise<CommandResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            failure(`Figma did not answer within ${timeoutMs / 1000} s; a script may still be running in the file`)
          ),
        timeoutMs
      )
    })

    try {
      return await Promise.race([answer, timeout])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }

  sessions(): Promise<SessionInfo[]> {
    if (this.state.role === 'connecting') {
      return Promise.resolve([])
    }

    return this.state.role === 'hub' ? Promise.resolve(this.state.hub.sessions()) : this.state.agent.sessions()
  }

  async close(): Promise<void> {
    this.isClosed = true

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

  private retry(error: unknown): void {
    this.state = { role: 'connecting', lastError: error instanceof Error ? error.message : String(error) }

    if (this.isClosed) {
      return
    }

    this.retryTimer = setTimeout(() => void this.start(), RECONNECT_DELAY_MS)
  }
}
