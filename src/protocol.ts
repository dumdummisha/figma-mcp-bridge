import { z } from 'zod'

// The plugin's manifest lists exactly this port in `networkAccess.devAllowedDomains`, so it is a contract between
// the server and the plugin, not a setting: changing it means changing plugin/manifest.json and plugin/ui.html too.
export const BRIDGE_PORT = 38547

export const FileSchema = z.object({
  key: z.string().nullable(),
  name: z.string(),
})

export const CommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), code: z.string() }),
  z.object({ kind: z.literal('export'), nodeId: z.string(), scale: z.number().positive() }),
])

export const ResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown(), logs: z.array(z.string()) }),
  z.object({
    ok: z.literal(false),
    error: z.object({ message: z.string(), stack: z.string().optional() }),
    logs: z.array(z.string()),
  }),
])

export const HelloSchema = z.discriminatedUnion('role', [
  z.object({ type: z.literal('hello'), role: z.literal('plugin'), token: z.string(), file: FileSchema }),
  z.object({ type: z.literal('hello'), role: z.literal('agent'), token: z.string() }),
])

// Messages an agent sends to the hub once it is authenticated.
export const AgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('request'),
    id: z.string(),
    session: z.string().nullable(),
    command: CommandSchema,
  }),
  z.object({ type: z.literal('sessions'), id: z.string() }),
])

// The message a plugin sends to the hub once it is authenticated: the answer to one request.
export const PluginMessageSchema = z.object({ type: z.literal('response'), id: z.string(), result: ResultSchema })

export const SessionInfoSchema = z.object({
  session: z.string(),
  file: FileSchema,
  connectedAt: z.string(),
})

// Messages the hub sends to an agent.
export const HubToAgentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('welcome') }),
  z.object({ type: z.literal('response'), id: z.string(), result: ResultSchema }),
  z.object({ type: z.literal('sessions'), id: z.string(), sessions: z.array(SessionInfoSchema) }),
])

export type BridgeFile = z.infer<typeof FileSchema>
export type Command = z.infer<typeof CommandSchema>
export type CommandResult = z.infer<typeof ResultSchema>
export type SessionInfo = z.infer<typeof SessionInfoSchema>
