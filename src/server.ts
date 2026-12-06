import { type CallToolResult, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type Bridge } from './bridge.js'
import { type CommandResult, MAX_TIMEOUT_MS } from './protocol.js'
import { TOKEN_PATH } from './token.js'

const SERVER_VERSION = '2.0.0'

// Modern protocol only: a client that offers only the 2025 initialize handshake is refused.
export const SERVE_OPTIONS = { legacy: 'reject' } as const

// The whole text stays within 512 characters, this server's brevity target, so no client cuts off the essentials.
const INSTRUCTIONS =
  'Edits Figma files open in the Figma desktop app, through the Figma MCP Bridge development plugin. ' +
  'Call figma_status first: it lists the connected files and their sessions. figma_run_script runs Plugin API ' +
  'JavaScript in a file, and figma_export_png renders a node so you can check the result. Each file runs one ' +
  'command at a time.'

const ExportValueSchema = z.object({ base64: z.string(), width: z.number(), height: z.number() })

const sessionParameter = z
  .string()
  .optional()
  .describe('Session of the connected file to use (from figma_status). Needed only when several files are connected.')

const timeoutParameter = z
  .number()
  // 1 ms is the smallest whole delay the bridge protocol carries.
  .min(0.001)
  .max(MAX_TIMEOUT_MS / 1000)
  .describe(
    'Seconds to wait for Figma to answer. Figma cannot be interrupted, so a script that outlives this keeps running ' +
      'in the file. Your MCP client may stop waiting sooner, with the same effect.'
  )

const toMilliseconds = (seconds: number): number => Math.round(seconds * 1000)

const textResult = (value: unknown, isError = false): CallToolResult => ({
  isError,
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

const errorResult = (result: Extract<CommandResult, { ok: false }>): CallToolResult =>
  textResult({ error: result.error, logs: result.logs }, true)

// serveStdio calls this once per client connection; the bridge is shared, so it is created once outside.
export const createServer = (bridge: Pick<Bridge, 'status' | 'request'>): McpServer => {
  const server = new McpServer({ name: 'figma-mcp-bridge', version: SERVER_VERSION }, { instructions: INSTRUCTIONS })

  server.registerTool(
    'figma_status',
    {
      title: 'Connected Figma files',
      description:
        'List the Figma files connected through the Figma MCP Bridge plugin, with the session to pass to the other ' +
        'tools. A file connects when the plugin runs in it (Plugins › Development › Figma MCP Bridge in the Figma ' +
        'desktop app).',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const status = await bridge.status()

      // A token the bridge cannot use stops it for good; every tool reports it, this one included.
      if (status.role === 'unavailable') {
        return textResult({ error: { message: status.error } }, true)
      }

      return textResult({ ...status, tokenFile: TOKEN_PATH })
    }
  )

  server.registerTool(
    'figma_run_script',
    {
      title: 'Run a Figma Plugin API script',
      description:
        'Run JavaScript against the Figma Plugin API in a connected file. `code` is the body of an async function with ' +
        '`figma` and `console` in scope; `await` works and `return` sends a value back. The returned value is ' +
        'serialized as JSON: an object with a string `id`, a string `type` and a boolean `removed` (a node) becomes ' +
        '{ id, name, type }, a Uint8Array becomes a base64 string, a bigint a decimal string, and a circular reference ' +
        '"[circular]". console.log lines come back as logs. The plugin uses dynamic page loading: use ' +
        'figma.getNodeByIdAsync, figma.setCurrentPageAsync and page.loadAsync() before reading another page, and ' +
        'figma.loadFontAsync before editing text. Each plugin window runs one command at a time; a second one fails as ' +
        'busy until the first finishes, even when its caller stopped waiting. The bridge closes an undo step when a ' +
        'run returns or throws, so its edits undo together unless the script commits undo itself; an error does not ' +
        'roll them back.',
      inputSchema: z.object({ code: z.string().min(1), timeoutSeconds: timeoutParameter, session: sessionParameter }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ code, timeoutSeconds, session }, ctx) => {
      const result = await bridge.request(
        session ?? null,
        { kind: 'run', code },
        toMilliseconds(timeoutSeconds),
        ctx.mcpReq.signal
      )

      if (!result.ok) {
        return errorResult(result)
      }

      return textResult({ value: result.value, logs: result.logs })
    }
  )

  server.registerTool(
    'figma_export_png',
    {
      title: 'Export a Figma node as PNG',
      description:
        'Render a node of a connected Figma file to PNG and return the image, to look at what a script made.',
      inputSchema: z.object({
        nodeId: z.string().min(1).describe('Node id, such as 12:34'),
        scale: z.number().positive().describe('Export scale; 1 is the node at its own size in pixels'),
        timeoutSeconds: timeoutParameter,
        session: sessionParameter,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ nodeId, scale, timeoutSeconds, session }, ctx) => {
      const result = await bridge.request(
        session ?? null,
        { kind: 'export', nodeId, scale },
        toMilliseconds(timeoutSeconds),
        ctx.mcpReq.signal
      )

      if (!result.ok) {
        return errorResult(result)
      }

      const image = ExportValueSchema.parse(result.value)

      return {
        content: [
          { type: 'image', data: image.base64, mimeType: 'image/png' },
          { type: 'text', text: `${image.width} × ${image.height} px` },
        ],
      }
    }
  )

  return server
}
