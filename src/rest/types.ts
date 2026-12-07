import { VISION_DEFAULTS_DESCRIPTION } from '@dumdummisha/mcp-kit'
import { z } from 'zod'

import {
  FILE_ARG_DESCRIPTION,
  MAX_ATTACHED_IMAGES,
  OUTLINE_MAX_DEPTH,
  RENDER_DEFAULT_FORMAT,
  RENDER_DEFAULT_SCALE,
  RENDER_FORMATS,
  SEARCH_DEFAULT_DEPTH,
  SEARCH_MAX_DEPTH,
} from './config.js'

// Figma REST API shapes, limited to the fields the reading tools use. r/g/b/a are the API's field names.
export interface IFigmaColor {
  r: number
  g: number
  b: number
  a: number
}

interface IFigmaVector {
  x: number
  y: number
}

export interface IFigmaRect {
  x: number
  y: number
  width: number
  height: number
}

interface IFigmaColorStop {
  color: IFigmaColor
  position: number
}

export interface IFigmaPaint {
  type: string
  visible?: boolean
  opacity?: number
  color?: IFigmaColor
  gradientHandlePositions?: IFigmaVector[]
  gradientStops?: IFigmaColorStop[]
  scaleMode?: string
}

export interface IFigmaEffect {
  type: string
  visible?: boolean
  radius?: number
  spread?: number
  color?: IFigmaColor
  offset?: IFigmaVector
}

export interface IFigmaTypeStyle {
  fontFamily?: string
  fontWeight?: number
  fontSize?: number
  italic?: boolean
  lineHeightPx?: number
  lineHeightUnit?: string
  letterSpacing?: number
  textCase?: string
  textDecoration?: string
  textAlignHorizontal?: string
}

export interface IFigmaAction {
  type: string
  destinationId?: string | null
  navigation?: string
  url?: string
}

interface IFigmaInteraction {
  trigger?: { type: string } | null
  actions?: (IFigmaAction | null)[]
}

export interface IFigmaNode {
  id: string
  name: string
  type: string
  visible?: boolean
  children?: IFigmaNode[]
  absoluteBoundingBox?: IFigmaRect | null
  fills?: IFigmaPaint[]
  strokes?: IFigmaPaint[]
  strokeWeight?: number
  effects?: IFigmaEffect[]
  opacity?: number
  cornerRadius?: number
  rectangleCornerRadii?: number[]
  clipsContent?: boolean
  layoutMode?: string
  layoutWrap?: string
  itemSpacing?: number
  paddingLeft?: number
  paddingRight?: number
  paddingTop?: number
  paddingBottom?: number
  primaryAxisAlignItems?: string
  counterAxisAlignItems?: string
  characters?: string
  style?: IFigmaTypeStyle
  characterStyleOverrides?: number[]
  styles?: Record<string, string>
  componentId?: string
  interactions?: IFigmaInteraction[]
}

interface IFigmaComponentMeta {
  name: string
  componentSetId?: string
}

interface IFigmaStyleMeta {
  name: string
  styleType: string
}

export interface IFigmaNodeEntry {
  document: IFigmaNode
  components: Record<string, IFigmaComponentMeta>
  componentSets: Record<string, IFigmaComponentMeta>
  styles: Record<string, IFigmaStyleMeta>
}

export interface IFigmaNodesResponse {
  name: string
  lastModified: string
  version: string
  nodes: Record<string, IFigmaNodeEntry | null>
}

export interface IFigmaFileResponse {
  name: string
  lastModified: string
  version: string
  editorType?: string
  document: IFigmaNode
}

export interface IFigmaMetaResponse {
  file: {
    name: string
    folder_name?: string
    last_touched_at?: string
    last_touched_by?: { handle: string } | null
    creator?: { handle: string } | null
    version?: string
    editorType?: string | null
  }
}

export interface IFigmaImagesResponse {
  err: string | null
  images: Record<string, string | null>
}

const shouldRefreshParameter = z.boolean().optional().describe('Bypass the 10-minute response cache.')

export const OutlineInputSchema = z.object({
  file: z.string().describe(FILE_ARG_DESCRIPTION),
  node: z
    .string()
    .optional()
    .describe('Node id (123:456 or 123-456). Overrides the URL node-id. Omit both for a file overview.'),
  depth: z
    .number()
    .int()
    .optional()
    .describe(
      `Levels below the node: outline 1-${OUTLINE_MAX_DEPTH} (default 1); with query 1-${SEARCH_MAX_DEPTH} ` +
        `(default ${SEARCH_DEFAULT_DEPTH}).`
    ),
  query: z
    .string()
    .optional()
    .describe('Search names and text inside the node instead; returns matches with the screen that contains them.'),
  includeHidden: z.boolean().optional().describe('List shapes and hidden layers instead of counting them.'),
  shouldRefresh: shouldRefreshParameter,
})

export type OutlineInput = z.infer<typeof OutlineInputSchema>

export const InspectInputSchema = z.object({
  file: z.string().describe(FILE_ARG_DESCRIPTION),
  node: z
    .string()
    .optional()
    .describe('Screen or element id (123:456 or 123-456) from figma_outline. Overrides the URL node-id.'),
  expand: z
    .string()
    .optional()
    .describe('Comma-separated component instance ids to open instead of collapsing to one line.'),
  shouldRefresh: shouldRefreshParameter,
})

export type InspectInput = z.infer<typeof InspectInputSchema>

export const RenderInputSchema = z.object({
  file: z.string().describe(FILE_ARG_DESCRIPTION),
  nodes: z.string().optional().describe('Comma-separated node ids to render, e.g. an ids: line from figma_outline.'),
  parent: z
    .string()
    .optional()
    .describe('Section or page id: render each of its frames, one image per screen, in reading order.'),
  size: z.string().optional().describe('With parent: keep only frames of this size, e.g. 393x852.'),
  format: z.enum(RENDER_FORMATS).optional().describe(`Default ${RENDER_DEFAULT_FORMAT}.`),
  // 0.01 to 4 is the scale range Figma's image endpoint accepts.
  scale: z
    .number()
    .min(0.01)
    .max(4)
    .optional()
    .describe(`Default ${RENDER_DEFAULT_SCALE} (legible for you). Use 2 for images a human will review.`),
  includeImages: z
    .boolean()
    .optional()
    .describe(`Attach the first ${MAX_ATTACHED_IMAGES} images to this result so you see them yourself.`),
  describe: z
    .string()
    .optional()
    .describe(
      'A question for a cheap vision model about the rendered images (text answer only, no image tokens for you). ' +
        'Good for a flow overview or finding a screen; wrong for exact colors or copy.'
    ),
  describeModel: z
    .string()
    .optional()
    .describe(
      `Vision model for describe. Default by the calling client: ${VISION_DEFAULTS_DESCRIPTION}; other clients ` +
        'must name one.'
    ),
  describeVariant: z.string().optional().describe('Reasoning effort for describe. Default medium.'),
  outDir: z
    .string()
    .optional()
    .describe(
      'Write here instead of the managed cache folder (relative to the folder the MCP client started the server in).'
    ),
})

export type RenderInput = z.infer<typeof RenderInputSchema>

export interface IFigmaTarget {
  fileKey: string
  nodeId: string | null
  // The alias or key the caller used, echoed in next-step hints so follow-up calls stay short.
  fileRef: string
}

export interface IApiResult<TData> {
  data: TData
  rawPath: string
}

export interface IRequestOptions {
  shouldRefresh?: boolean
  signal: AbortSignal
  onProgress: (message: string) => void
}

export type RenderFormat = (typeof RENDER_FORMATS)[number]

export type RenderedNode = { index: number; id: string; name: string } & (
  { path: string; error: null } | { path: null; error: string }
)

export interface IRenderSummary {
  fileRef: string
  format: RenderFormat
  scale: number
  directory: string
  nodes: RenderedNode[]
  descriptions: { label: string; reply: string }[]
  model: string | null
  variant: string | null
}
