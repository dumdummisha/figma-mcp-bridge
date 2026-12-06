#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

import { Bridge } from './bridge.js'
import { BRIDGE_PORT, type CommandResult, MAX_TIMEOUT_MS } from './protocol.js'
import { loadToken, TOKEN_DIRECTORY, TOKEN_PATH } from './token.js'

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
    'Seconds to wait for Figma to answer. Figma cannot be interrupted, so a script that outlives this keeps running in the file.'
  )

const toMilliseconds = (seconds: number): number => Math.round(seconds * 1000)

const errorContent = (result: Extract<CommandResult, { ok: false }>) => ({
  isError: true,
  content: [{ type: 'text' as const, text: JSON.stringify({ error: result.error, logs: result.logs }, null, 2) }],
})

const main = async (): Promise<void> => {
  const bridge = new Bridge(await loadToken(TOKEN_DIRECTORY), BRIDGE_PORT)
  const server = new McpServer({ name: 'figma-mcp-bridge', version: '1.0.0' })

  server.registerTool(
    'figma_status',
    {
      description:
        'List the Figma files connected through the Figma MCP Bridge plugin, with the session to pass to the other tools. ' +
        'A file connects when the plugin runs in it (Plugins › Development › Figma MCP Bridge in the Figma desktop app).',
      inputSchema: {},
    },
    async () => {
      const sessions = await bridge.sessions()
      const status = { role: bridge.role, port: BRIDGE_PORT, tokenFile: TOKEN_PATH, sessions }

      return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] }
    }
  )

  server.registerTool(
    'figma_run_script',
    {
      description:
        'Run JavaScript against the Figma Plugin API in a connected file. `code` is the body of an async function with ' +
        '`figma` and `console` in scope; `await` works and `return` sends a value back. The returned value is serialized as ' +
        'JSON: an object with a string `id`, a string `type` and a boolean `removed` (a node) becomes { id, name, type }, ' +
        'a Uint8Array becomes a base64 string, a bigint a decimal string, and a circular reference "[circular]". ' +
        'console.log lines come back as logs. The plugin uses dynamic page loading: use figma.getNodeByIdAsync, ' +
        'figma.setCurrentPageAsync and page.loadAsync() before reading another page, and figma.loadFontAsync before ' +
        'editing text. Each plugin window runs one command at a time; a second one fails as busy until the first ' +
        'finishes, even when its caller stopped waiting. The bridge closes an undo step when a run returns or throws, so ' +
        'its edits undo together unless the script commits undo itself; an error does not roll them back.',
      inputSchema: { code: z.string().min(1), timeoutSeconds: timeoutParameter, session: sessionParameter },
    },
    async ({ code, timeoutSeconds, session }) => {
      const result = await bridge.request(session ?? null, { kind: 'run', code }, toMilliseconds(timeoutSeconds))

      if (!result.ok) {
        return errorContent(result)
      }

      return { content: [{ type: 'text', text: JSON.stringify({ value: result.value, logs: result.logs }, null, 2) }] }
    }
  )

  server.registerTool(
    'figma_export_png',
    {
      description:
        'Render a node of a connected Figma file to PNG and return the image, to look at what a script made.',
      inputSchema: {
        nodeId: z.string().min(1).describe('Node id, such as 12:34'),
        scale: z.number().positive().describe('Export scale; 1 is the node at its own size in pixels'),
        timeoutSeconds: timeoutParameter,
        session: sessionParameter,
      },
    },
    async ({ nodeId, scale, timeoutSeconds, session }) => {
      const result = await bridge.request(
        session ?? null,
        { kind: 'export', nodeId, scale },
        toMilliseconds(timeoutSeconds)
      )

      if (!result.ok) {
        return errorContent(result)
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

  // The MCP connection comes up at once; until the bridge has joined or become the hub, the tools say it is connecting.
  await server.connect(new StdioServerTransport())
  void bridge.start()

  const shutdown = (): void => {
    void bridge.close().then(() => process.exit(0))
  }

  process.stdin.on('close', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((error: unknown) => {
  process.stderr.write(`figma-mcp-bridge failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
