import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { errorMessage, type IVisionModel, PRIVATE_DIRECTORY_MODE, readImages, ToolError } from '@dumdummisha/mcp-kit'

import { type FigmaApi } from './api.js'
import {
  DESCRIBE_BATCH_SIZE,
  MAX_ATTACHED_IMAGES,
  OUTLINE_MAX_DEPTH,
  RASTER_FORMATS,
  RENDER_IMAGES_BATCH_SIZE,
  RENDER_MAX_NODES,
  SEARCH_DEFAULT_DEPTH,
  SEARCH_MAX_DEPTH,
} from './config.js'
import { formatOutline, formatOverview, formatRender, formatSearch, type ISearchMatch } from './format.js'
import { formatInspect } from './inspect.js'
import { idSlug, nodeKind, sizeLabel, slugify, sortByReadingOrder, visibleChildren } from './nodes.js'
import { normalizeNodeId, normalizeNodeIds, resolveTarget } from './target.js'
import {
  type IFigmaNode,
  type IFigmaNodeEntry,
  type IFigmaTarget,
  type InspectInput,
  type IRenderSummary,
  type IRequestOptions,
  type OutlineInput,
  type RenderedNode,
  type RenderFormat,
  type RenderInput,
} from './types.js'

// A whole-file search walks only pages, sections and frames: text in every screen means downloading the file.
const FILE_SEARCH_DEPTH = 3
// The desktop module's length of the hash naming a multi-node render folder.
const SELECTION_HASH_LENGTH = 8
const MIME_TYPES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg' }

export interface IFigmaFilesOptions {
  readonly api: FigmaApi
  // Where aliases and a relative outDir are resolved: the folder the MCP client started the server in.
  readonly workingDirectory: string
  readonly cacheDirectory: () => string
}

export interface IRenderRequest extends Omit<RenderInput, 'format' | 'scale'>, IRequestOptions {
  format: RenderFormat
  scale: number
  // The model describe runs on, resolved before anything is rendered; null without describe.
  vision: IVisionModel | null
}

export interface IAttachedImage {
  data: string
  mimeType: string
}

export interface IRenderOutput {
  text: string
  images: IAttachedImage[]
}

interface INodeBundle {
  entry: IFigmaNodeEntry
  fileName: string
  lastModified: string
  rawPath: string
}

interface ISelection {
  nodes: IFigmaNode[]
  fileName: string
  directoryName: string
}

type RenderedImage = Extract<RenderedNode, { path: string }>

// The three reading tools' work: outline, inspect and render a file through Figma's REST API.
export class FigmaFiles {
  constructor(private readonly options: IFigmaFilesOptions) {}

  public readonly outline = async (request: OutlineInput & IRequestOptions): Promise<string> => {
    const target = await resolveTarget(request.file, request.node, this.options.workingDirectory)
    const query = request.query?.trim()

    if (query) {
      return this.search(target, query, request.depth ?? SEARCH_DEFAULT_DEPTH, request)
    }

    if (target.nodeId === null) {
      const [meta, file] = await Promise.all([
        this.options.api.getMeta(target.fileKey, request),
        this.options.api.getFile(target.fileKey, 2, request),
      ])

      return formatOverview(target, meta.data, file.data, file.rawPath)
    }

    const depth = request.depth ?? 1
    assertDepth(depth, OUTLINE_MAX_DEPTH, 'outline')
    const { entry, fileName, rawPath } = await this.fetchNode(target, target.nodeId, depth, request)

    return formatOutline({
      target,
      fileName,
      root: entry.document,
      depth,
      rawPath,
      shouldIncludeHidden: request.includeHidden,
    })
  }

  public readonly inspect = async (request: InspectInput & IRequestOptions): Promise<string> => {
    const target = await resolveTarget(request.file, request.node, this.options.workingDirectory)

    if (target.nodeId === null) {
      throw new ToolError(
        'figma_inspect needs a node: pass node=<id> from figma_outline, or a Figma URL that carries node-id.',
        'VALIDATION_ERROR'
      )
    }

    const bundle = await this.fetchNode(target, target.nodeId, null, request)
    const root = bundle.entry.document

    if (nodeKind(root) === 'container') {
      throw new ToolError(
        `${root.id} is a ${root.type} ("${root.name}"), not a screen. Run figma_outline file=${target.fileRef} ` +
          `node=${root.id} to pick a screen, then inspect that.`,
        'VALIDATION_ERROR'
      )
    }

    return formatInspect({ ...bundle, fileRef: target.fileRef, expandIds: normalizeNodeIds(request.expand) })
  }

  public readonly render = async (request: IRenderRequest): Promise<IRenderOutput> => {
    const needsRaster = request.includeImages === true || request.vision !== null

    if (needsRaster && !RASTER_FORMATS.includes(request.format)) {
      throw new ToolError('includeImages and describe need a raster format (png or jpg).', 'VALIDATION_ERROR')
    }

    const target = await resolveTarget(request.file, undefined, this.options.workingDirectory)
    const selection = await this.select(target, request)

    if (selection.nodes.length > RENDER_MAX_NODES) {
      throw new ToolError(
        `Selection has ${selection.nodes.length} nodes; render at most ${RENDER_MAX_NODES} per call. ` +
          'Pass a size= filter or an explicit nodes= list.',
        'VALIDATION_ERROR'
      )
    }

    const directory = this.prepareDirectory(target, selection.directoryName, request.outDir)
    request.onProgress(`Rendering ${selection.nodes.length} node(s) as ${request.format} @${request.scale}x`)
    const rendered = await this.renderToDisk(target, selection.nodes, directory, request)
    const images = rendered.filter((node) => node.path !== null)

    const summary: IRenderSummary = {
      fileRef: target.fileRef,
      format: request.format,
      scale: request.scale,
      directory,
      nodes: rendered,
      ...(await describe(images, selection.fileName, request)),
    }

    const attached = request.includeImages === true ? attach(images, request.format) : []

    return { text: formatRender(summary, attached.length), images: attached }
  }

  private readonly search = async (
    target: IFigmaTarget,
    query: string,
    depth: number,
    options: IRequestOptions
  ): Promise<string> => {
    assertDepth(depth, SEARCH_MAX_DEPTH, 'search')

    const { scope, fileName, searchedDepth } = await this.searchScope(target, depth, options)
    const matches = collectMatches(scope, null, query.toLowerCase())

    return formatSearch({ target, fileName, scope, query, depth: searchedDepth, matches })
  }

  private readonly fetchNode = async (
    target: IFigmaTarget,
    nodeId: string,
    depth: number | null,
    options: IRequestOptions
  ): Promise<INodeBundle> => {
    const response = await this.options.api.getNodes(target.fileKey, [nodeId], depth, options)
    const entry = response.data.nodes[nodeId]

    if (!entry) {
      throw new ToolError(
        `Node ${nodeId} not found in ${target.fileRef}. Node ids come from figma_outline or a URL's node-id.`,
        'NOT_FOUND'
      )
    }

    return { entry, fileName: response.data.name, lastModified: response.data.lastModified, rawPath: response.rawPath }
  }

  private readonly select = async (target: IFigmaTarget, request: IRenderRequest): Promise<ISelection> => {
    if (request.nodes !== undefined && request.parent !== undefined) {
      throw new ToolError('Pass either nodes= or parent=, not both.', 'VALIDATION_ERROR')
    }

    if (request.parent !== undefined) {
      return this.selectChildren(target, normalizeNodeId(request.parent), request.size, request)
    }

    const ids = normalizeNodeIds(request.nodes)

    return this.selectNodes(target, ids.length === 0 && target.nodeId !== null ? [target.nodeId] : ids, request)
  }

  private readonly renderToDisk = async (
    target: IFigmaTarget,
    nodes: IFigmaNode[],
    directory: string,
    request: IRenderRequest
  ): Promise<RenderedNode[]> => {
    const responses = await Promise.all(
      chunk(
        nodes.map((node) => node.id),
        RENDER_IMAGES_BATCH_SIZE
      ).map((ids) => this.options.api.getImageUrls(target.fileKey, ids, request.format, request.scale, request))
    )

    const failed = responses.find((response) => response.err !== null)

    // Figma's own text stays out of the result: a provider diagnostic may quote the token the request carried.
    if (failed !== undefined) {
      throw new ToolError(
        'Figma could not render these nodes. Try fewer nodes, a smaller scale or another format.',
        'EXTERNAL_API_ERROR'
      )
    }

    const urls = new Map(responses.flatMap((response) => Object.entries(response.images)))
    request.onProgress(`Downloading ${urls.size} image(s)`)

    return Promise.all(
      nodes.map((node, position) => this.downloadOne(node, position + 1, urls.get(node.id) ?? null, directory, request))
    )
  }

  private readonly searchScope = async (
    target: IFigmaTarget,
    depth: number,
    options: IRequestOptions
  ): Promise<{ scope: IFigmaNode; fileName: string; searchedDepth: number }> => {
    if (target.nodeId === null) {
      const searchedDepth = Math.min(depth, FILE_SEARCH_DEPTH)
      const file = await this.options.api.getFile(target.fileKey, searchedDepth, options)

      return { scope: file.data.document, fileName: file.data.name, searchedDepth }
    }

    const { entry, fileName } = await this.fetchNode(target, target.nodeId, depth, options)

    return { scope: entry.document, fileName, searchedDepth: depth }
  }

  private readonly selectChildren = async (
    target: IFigmaTarget,
    parentId: string,
    size: string | undefined,
    options: IRequestOptions
  ): Promise<ISelection> => {
    const { entry, fileName } = await this.fetchNode(target, parentId, 1, options)
    const parent = entry.document

    const candidates = sortByReadingOrder(visibleChildren(parent)).filter((child) =>
      ['frame', 'container'].includes(nodeKind(child))
    )

    const wanted = size?.trim().replace(/x/giu, '×')
    const nodes = wanted ? candidates.filter((child) => sizeLabel(child) === wanted) : candidates

    if (nodes.length === 0) {
      const sizes = [...new Set(candidates.map(sizeLabel))].join(', ') || '(none)'

      throw new ToolError(
        `No frame children of ${parent.id} "${parent.name}" match size ${wanted ?? '(any)'}. Sizes present: ${sizes}.`,
        'VALIDATION_ERROR'
      )
    }

    return { nodes, fileName, directoryName: `${slugify(parent.name)}-${idSlug(parent.id)}` }
  }

  private readonly selectNodes = async (
    target: IFigmaTarget,
    ids: string[],
    options: IRequestOptions
  ): Promise<ISelection> => {
    if (ids.length === 0) {
      throw new ToolError(
        'Nothing to render: pass nodes=<ids>, parent=<section or page id>, or a Figma URL that carries node-id.',
        'VALIDATION_ERROR'
      )
    }

    const response = await this.options.api.getNodes(target.fileKey, ids, 1, options)
    const missing = ids.filter((id) => !response.data.nodes[id])

    if (missing.length > 0) {
      throw new ToolError(`Nodes not found in ${target.fileRef}: ${missing.join(', ')}.`, 'NOT_FOUND')
    }

    const nodes = ids.flatMap((id) => response.data.nodes[id]?.document ?? [])
    const [single] = nodes

    const directoryName =
      nodes.length === 1 && single !== undefined
        ? `${slugify(single.name)}-${idSlug(single.id)}`
        : `selection-${createHash('sha1').update(ids.join(',')).digest('hex').slice(0, SELECTION_HASH_LENGTH)}`

    return { nodes, fileName: response.data.name, directoryName }
  }

  private readonly downloadOne = async (
    node: IFigmaNode,
    index: number,
    url: string | null,
    directory: string,
    request: IRenderRequest
  ): Promise<RenderedNode> => {
    const base = { index, id: node.id, name: node.name }

    if (url === null) {
      return { ...base, path: null, error: 'Figma returned no image (the node may be empty or invisible)' }
    }

    const path = join(
      directory,
      `${String(index).padStart(2, '0')}-${slugify(node.name)}-${idSlug(node.id)}.${request.format}`
    )

    try {
      await this.options.api.download(url, path, request.signal)

      return { ...base, path, error: null }
    } catch (error) {
      return { ...base, path: null, error: errorMessage(error) }
    }
  }

  // The managed folder is cleared so it never mixes renders from different calls; a caller's outDir is not.
  private readonly prepareDirectory = (
    target: IFigmaTarget,
    directoryName: string,
    outDir: string | undefined
  ): string => {
    if (outDir !== undefined) {
      const directory = resolve(this.options.workingDirectory, outDir)
      mkdirSync(directory, { recursive: true })

      return directory
    }

    const directory = join(this.options.cacheDirectory(), target.fileKey, 'renders', directoryName)
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })

    return directory
  }
}

// One vision call per DESCRIBE_BATCH_SIZE images, in parallel; the model refers to screens by node id.
const describe = async (
  images: RenderedImage[],
  fileName: string,
  { describe: question, vision, signal, onProgress }: IRenderRequest
): Promise<Pick<IRenderSummary, 'descriptions' | 'model' | 'variant'>> => {
  if (question === undefined || vision === null) {
    return { descriptions: [], model: null, variant: null }
  }

  const batches = chunk(images, DESCRIBE_BATCH_SIZE)
  onProgress(`Describing ${images.length} image(s) in ${batches.length} vision call(s)`)

  const descriptions = await Promise.all(
    batches.map(async (batch) => {
      const legend = batch.map((image, position) => `Image ${position + 1} = "${image.name}" (node ${image.id})`)

      const reply = await readImages(
        batch.map((image) => image.path),
        {
          prompt:
            `These ${batch.length} images are rendered frames from the Figma file "${fileName}", in canvas reading ` +
            `order:\n${legend.join('\n')}\n\nAnswer the request below. Refer to screens by node id so follow-up ` +
            `calls can target them. Be concise.\n\nRequest: ${question}`,
          ...vision,
          signal,
        }
      )

      const first = batch[0]?.index ?? 0

      return { label: `Images ${first}-${batch.at(-1)?.index ?? first}`, reply }
    })
  )

  return { descriptions, model: vision.model, variant: vision.variant }
}

const assertDepth = (depth: number, max: number, mode: string): void => {
  if (!Number.isInteger(depth) || depth < 1 || depth > max) {
    throw new ToolError(`${mode} depth must be an integer from 1 to ${max}, got ${depth}.`, 'VALIDATION_ERROR')
  }
}

const attach = (images: RenderedImage[], format: RenderFormat): IAttachedImage[] => {
  const mimeType = MIME_TYPES[format] ?? 'image/png'

  return images
    .slice(0, MAX_ATTACHED_IMAGES)
    .map((image) => ({ data: readFileSync(image.path).toString('base64'), mimeType }))
}

// The screen of a match is the first frame below the containers on its path: what figma_inspect wants.
const collectMatches = (node: IFigmaNode, screen: IFigmaNode | null, query: string): ISearchMatch[] => {
  const currentScreen = screen ?? (nodeKind(node) === 'frame' ? node : null)
  const isMatch = `${node.name}\n${node.characters ?? ''}`.toLowerCase().includes(query)

  return [
    ...(isMatch ? [{ node, screen: currentScreen }] : []),
    ...visibleChildren(node).flatMap((child) => collectMatches(child, currentScreen, query)),
  ]
}

const chunk = <TItem>(items: TItem[], size: number): TItem[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
