import {
  clientName,
  fitted,
  type IServerInfo,
  type IVisionModel,
  progressOf,
  ToolError,
  visionModel,
} from '@dumdummisha/mcp-kit'
import { type CallToolResult, type McpServer } from '@modelcontextprotocol/server'

import { MAX_ATTACHED_IMAGES, RENDER_DEFAULT_FORMAT, RENDER_DEFAULT_SCALE, RENDER_MAX_NODES } from './config.js'
import { type FigmaFiles } from './files.js'
import { InspectInputSchema, OutlineInputSchema, RenderInputSchema } from './types.js'

const plainText = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] })

// The kit's refusal names its own argument, `model`; this tool's argument is `describeModel`.
const describeVision = (
  model: string | undefined,
  variant: string | undefined,
  client: string | undefined
): IVisionModel => {
  try {
    return visionModel({ model, variant }, client)
  } catch (error) {
    if (error instanceof ToolError) {
      throw new ToolError(error.message.replaceAll('`model`', '`describeModel`'), error.code, { cause: error })
    }

    throw error
  }
}

// The three tools that read a file through Figma's REST API with a personal access token. They need neither the Figma
// desktop app nor the plugin. Failures are JSON error results with a code (the kit's fitted).
export const registerReadingTools = (server: McpServer, files: FigmaFiles, serverInfo: IServerInfo): void => {
  server.registerTool(
    'figma_outline',
    {
      title: 'Outline a Figma file',
      description:
        'Start here for any Figma request. No node: file overview (folder, pages). With a node: its children in ' +
        'canvas reading order, screens grouped by size with ready-to-copy ids, designer notes quoted. query= finds ' +
        'a screen by name or copy. Then figma_inspect (exact copy, colors, fonts, layout) or figma_render (images). ' +
        "Reads through Figma's REST API with a personal access token; the Figma desktop app is not needed.",
      inputSchema: OutlineInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    fitted(
      serverInfo,
      () => 'The outline is too large for one MCP response: outline a narrower node or lower depth.',
      async (args, ctx) =>
        plainText(await files.outline({ ...args, signal: ctx.mcpReq.signal, onProgress: progressOf(ctx) }))
    )
  )

  server.registerTool(
    'figma_inspect',
    {
      title: 'Inspect a Figma screen',
      description:
        'Implementation spec of one Figma screen or element, from the design data (exact, no vision): a tokens ' +
        'header (colors, type styles, fonts, with Figma style names) and the elements in reading order with text, ' +
        'CSS-ready values (hex, px, linear-gradient, flex/gap/padding, radius, shadows), positions and prototype ' +
        'links. Component instances collapse to one line. Use for copy, styles and layout; not for pages or sections.',
      inputSchema: InspectInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    fitted(
      serverInfo,
      () => 'The spec is too large for one MCP response: inspect a narrower element.',
      async (args, ctx) =>
        plainText(await files.inspect({ ...args, signal: ctx.mcpReq.signal, onProgress: progressOf(ctx) }))
    )
  )

  server.registerTool(
    'figma_render',
    {
      title: 'Render Figma nodes to images',
      description:
        `Render Figma nodes to image files (at most ${RENDER_MAX_NODES}), one file per node named NN-name-id, and ` +
        'return their paths. You can always open a path yourself; includeImages=true attaches them in this call; ' +
        'describe= asks a cheap vision model instead. For exact text and styles use figma_inspect, not vision.',
      inputSchema: RenderInputSchema,
      // Writes image files to the cache folder or outDir; nothing in Figma changes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    fitted(
      serverInfo,
      () =>
        `The attached images are too large for one MCP response. The files are rendered on disk: call again without ` +
        `includeImages for their paths, or at a smaller scale (up to ${MAX_ATTACHED_IMAGES} images are attached).`,
      async ({ format = RENDER_DEFAULT_FORMAT, scale = RENDER_DEFAULT_SCALE, ...args }, ctx) => {
        // Resolved before any request, so a client with no default model fails before anything is rendered.
        const vision =
          args.describe === undefined ? null : describeVision(args.describeModel, args.describeVariant, clientName(ctx))

        const { text, images } = await files.render({
          ...args,
          format,
          scale,
          vision,
          signal: ctx.mcpReq.signal,
          onProgress: progressOf(ctx),
        })

        return {
          content: [{ type: 'text', text }, ...images.map((image) => ({ type: 'image' as const, ...image }))],
        }
      }
    )
  )
}
