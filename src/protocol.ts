import { randomUUID } from 'node:crypto'

import { z } from 'zod'

// The plugin's manifest lists exactly this port in `networkAccess.devAllowedDomains`, so it is a contract between
// the server and the plugin, not a setting: changing it means changing plugin/manifest.json and plugin/ui.html too.
export const BRIDGE_PORT = 38547

// The largest WebSocket message either side accepts: the `ws` library's default `maxPayload` (100 MiB), set
// explicitly so the plugin UI can refuse to send a larger result (plugin/ui.html repeats it) instead of the hub
// dropping the connection.
export const MAX_MESSAGE_BYTES = 100 * 1024 * 1024

// The longest delay Node's setTimeout honours (2^31 - 1 ms); a longer one fires after 1 ms.
export const MAX_TIMEOUT_MS = 2_147_483_647

// Nonces and tokens are 32 random bytes written as lowercase hex.
const HexSecretSchema = z.string().regex(/^[0-9a-f]{64}$/)

const FileSchema = z.object({
  key: z.string().nullable(),
  name: z.string(),
})

const CommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), code: z.string() }),
  z.object({ kind: z.literal('export'), nodeId: z.string(), scale: z.number().positive() }),
])

const ResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown(), logs: z.array(z.string()) }),
  z.object({
    ok: z.literal(false),
    error: z.object({ message: z.string(), stack: z.string().optional() }),
    logs: z.array(z.string()),
  }),
])

// Handshake: the hub sends a challenge, the client answers with a hello carrying its own nonce and a proof that it
// knows the token, and the hub's welcome carries its proof in turn (src/handshake.ts). The token itself never
// crosses the socket.
export const ChallengeSchema = z.object({ type: z.literal('challenge'), nonce: HexSecretSchema })

export const HelloSchema = z.object({
  type: z.literal('hello'),
  role: z.enum(['plugin', 'agent']),
  nonce: HexSecretSchema,
  proof: HexSecretSchema,
})

export const WelcomeSchema = z.object({ type: z.literal('welcome'), proof: HexSecretSchema })

// A plugin names its file only after the hub has proved itself, so a program that is not the hub never learns it.
export const RegisterSchema = z.object({ type: z.literal('register'), file: FileSchema })

// Messages an agent sends to the hub once it is authenticated. Ids are UUIDs, which keeps them short. A cancel
// releases a request whose caller stopped waiting; the plugin still finishes the command.
export const AgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('request'),
    id: z.uuid(),
    session: z.string().nullable(),
    command: CommandSchema,
    timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS),
  }),
  z.object({ type: z.literal('sessions'), id: z.uuid() }),
  z.object({ type: z.literal('cancel'), id: z.uuid() }),
])

// The answer to one request: what a plugin sends the hub, and what the hub relays to the agent that asked.
export const ResponseSchema = z.object({ type: z.literal('response'), id: z.uuid(), result: ResultSchema })

const SessionInfoSchema = z.object({
  session: z.string(),
  file: FileSchema,
  connectedAt: z.string(),
})

// Messages the hub sends to an authenticated agent.
export const HubToAgentSchema = z.discriminatedUnion('type', [
  ResponseSchema,
  z.object({ type: z.literal('sessions'), id: z.uuid(), sessions: z.array(SessionInfoSchema) }),
])

// The size of the largest message a command crosses a socket in: an agent's request to the hub, which carries the
// session and the timeout besides the command (the hub's request to a plugin carries neither).
export const requestMessageBytes = (session: string | null, command: Command, timeoutMs: number): number =>
  Buffer.byteLength(
    JSON.stringify({
      type: 'request',
      id: randomUUID(),
      session,
      command,
      timeoutMs,
    } satisfies z.infer<typeof AgentMessageSchema>)
  )

export type BridgeFile = z.infer<typeof FileSchema>
export type Command = z.infer<typeof CommandSchema>
export type CommandResult = z.infer<typeof ResultSchema>
export type CommandFailure = Extract<CommandResult, { ok: false }>
export type SessionInfo = z.infer<typeof SessionInfoSchema>
