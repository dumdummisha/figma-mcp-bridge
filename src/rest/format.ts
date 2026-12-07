import { basename } from 'node:path'

import { MarkdownBuilder } from '@dumdummisha/mcp-kit'

import { NOTE_PREVIEW_CHARS, SEARCH_MAX_MATCHES } from './config.js'
import { groupBy, isVisible, type NodeKind, nodeKind, quotePreview, sizeLabel, sortByReadingOrder } from './nodes.js'
import {
  type IFigmaFileResponse,
  type IFigmaMetaResponse,
  type IFigmaNode,
  type IFigmaTarget,
  type IRenderSummary,
} from './types.js'

const INDENT = '  '

const KIND_LABELS: Readonly<Record<Exclude<NodeKind, 'container'>, string>> = {
  frame: 'frames',
  text: 'notes',
  shape: 'shapes',
  other: 'other',
}

export interface ISearchMatch {
  node: IFigmaNode
  screen: IFigmaNode | null
}

interface IOutlineView {
  target: IFigmaTarget
  fileName: string
  root: IFigmaNode
  // Figma returns `children: []` at the depth boundary, so emptiness cannot tell "empty" from "not fetched".
  depth: number
  rawPath: string
  shouldIncludeHidden?: boolean
}

interface ISearchView {
  target: IFigmaTarget
  fileName: string
  scope: IFigmaNode
  query: string
  depth: number
  matches: ISearchMatch[]
}

// Results end with a `next:` line of follow-up calls with real ids, so the output teaches the call order; a search
// with no match says how to widen it instead.
export const formatOverview = (
  target: IFigmaTarget,
  meta: IFigmaMetaResponse,
  file: IFigmaFileResponse,
  rawPath: string
): string => {
  const info = meta.file
  const pages = file.document.children ?? []
  const editor = info.last_touched_by ? ` by ${info.last_touched_by.handle}` : ''

  const facts = [
    info.folder_name === undefined ? null : `folder "${info.folder_name}"`,
    `edited ${(info.last_touched_at ?? file.lastModified).slice(0, 10)}${editor}`,
    info.creator ? `created by ${info.creator.handle}` : null,
    `version ${file.version}`,
    `ref ${target.fileRef}`,
  ].filter((fact) => fact !== null)

  const md = MarkdownBuilder.create()
    .heading(info.name, 2)
    .text(facts.join(' · '))
    .blank()
    .text(`pages (${pages.length}):`)

  for (const page of pages) {
    md.bullet(`${page.id} "${page.name}" · ${countChildren(page)}`)
  }

  return md
    .blank()
    .text(`raw: ${rawPath}`)
    .text(
      `next: figma_outline file=${target.fileRef} node=${pages[0]?.id ?? '<page id>'} (list a page) · ` +
        `figma_outline file=${target.fileRef} query=<text> (find a screen by name or copy)`
    )
    .build()
}

export const formatOutline = (input: IOutlineView): string => {
  const { root, target } = input
  const lines = outlineChildren(root, 1, input)
  const size = root.absoluteBoundingBox ? ` ${sizeLabel(root)}` : ''

  return MarkdownBuilder.create()
    .heading(`${input.fileName} › ${root.name}`, 2)
    .text(`${root.type} ${root.id}${size} · ${(root.children ?? []).length} children`)
    .blank()
    .text(lines.length > 0 ? lines.join('\n') : '(no children)')
    .blank()
    .text(`raw: ${input.rawPath}`)
    .text(`next: ${outlineHints(root, target.fileRef).join(' · ')}`)
    .build()
}

export const formatSearch = ({ target, fileName, scope, query, depth, matches }: ISearchView): string => {
  const md = MarkdownBuilder.create()
    .heading(fileName, 2)
    .text(
      `query "${query}" in ${scope.type} "${scope.name}" ${scope.id} (depth ${depth}): ` +
        `${Math.min(matches.length, SEARCH_MAX_MATCHES)} of ${matches.length} matches`
    )
    .blank()

  if (matches.length === 0) {
    return md
      .text(
        `No node name or text contains "${query}". Text nested deeper than depth ${depth} is not ` +
          'searched: search a narrower node (a section or screen id) or raise depth.'
      )
      .build()
  }

  for (const match of matches.slice(0, SEARCH_MAX_MATCHES)) {
    md.bullet(formatMatch(match))
  }

  const screenId = matches.find((match) => match.screen !== null)?.screen?.id ?? matches[0]?.node.id

  return md
    .blank()
    .text(
      `next: figma_inspect file=${target.fileRef} node=${screenId} (exact copy, colors, fonts) · ` +
        `figma_render file=${target.fileRef} nodes=${screenId} includeImages=true (see it)`
    )
    .build()
}

export const formatRender = (summary: IRenderSummary, attachedCount: number): string => {
  const rendered = summary.nodes.filter((node) => node.path !== null)
  const failed = summary.nodes.filter((node) => node.error !== null)

  const md = MarkdownBuilder.create().text(
    `Rendered ${rendered.length}/${summary.nodes.length} as ${summary.format} @${summary.scale}x → ${summary.directory}`
  )

  for (const node of rendered) {
    md.text(`${String(node.index).padStart(2, '0')} ${node.id} "${node.name}" → ${basename(node.path)}`)
  }

  for (const node of failed) {
    md.text(`failed ${node.id} "${node.name}": ${node.error}`)
  }

  if (attachedCount > 0) {
    md.text(`attached images: the first ${attachedCount} above`)
  }

  if (summary.descriptions.length > 0) {
    md.blank().heading(`Described by ${summary.model} (${summary.variant})`, 3)

    for (const description of summary.descriptions) {
      md.heading(description.label, 4).text(description.reply).blank()
    }
  }

  return md
    .blank()
    .text(
      `next: figma_inspect file=${summary.fileRef} node=${rendered[0]?.id ?? '<id>'} (exact copy, colors, fonts) · ` +
        `open the folder for the user: open "${summary.directory}"`
    )
    .build()
}

const countChildren = (node: IFigmaNode): string => {
  const children = node.children ?? []

  if (children.length === 0) {
    return 'empty'
  }

  const groups = groupBy(children, (child) => {
    const kind = nodeKind(child)

    return kind === 'container' ? `${child.type.toLowerCase()}s` : KIND_LABELS[kind]
  })

  return [...groups].map(([label, members]) => `${members.length} ${label}`).join(', ')
}

const outlineChildren = (node: IFigmaNode, level: number, input: IOutlineView): string[] => {
  const pad = INDENT.repeat(level - 1)
  const isExpanded = level < input.depth
  const children = node.children ?? []
  const visible = sortByReadingOrder(children.filter(isVisible))
  const ofKind = (...kinds: NodeKind[]): IFigmaNode[] => visible.filter((child) => kinds.includes(nodeKind(child)))
  const notes = ofKind('text')

  return [
    ...ofKind('container').flatMap((container) => {
      const line = `${pad}- ${container.type} ${container.id} "${container.name}" ${sizeLabel(container)}`

      return isExpanded
        ? [`${line} · ${(container.children ?? []).length} children`, ...outlineChildren(container, level + 1, input)]
        : [line]
    }),
    ...outlineFrames(ofKind('frame'), pad),
    ...(notes.length > 0 ? [`${pad}notes:`] : []),
    ...notes.map(
      (note) => `${pad}${INDENT}- ${note.id} ${quotePreview(note.characters ?? note.name, NOTE_PREVIEW_CHARS)}`
    ),
    ...outlineMinor(
      ofKind('shape', 'other'),
      children.filter((child) => !isVisible(child)),
      pad,
      input.shouldIncludeHidden
    ),
  ]
}

// Grouped by size: a flow's screens share one device size while banners and annotations do not.
// Each multi-frame group ends with an ids line to pass straight to figma_render nodes=.
const outlineFrames = (frames: IFigmaNode[], pad: string): string[] =>
  [...groupBy(frames, sizeLabel)].flatMap(([size, members]) => {
    const [first] = members

    if (members.length === 1 && first !== undefined) {
      return [`${pad}- ${first.type} ${first.id} "${first.name}" ${size}`]
    }

    return [
      `${pad}${[...new Set(members.map((member) => member.type))].join('/')} ${size} ×${members.length}:`,
      ...members.map((member) => `${pad}${INDENT}- ${member.id} "${member.name}"`),
      `${pad}${INDENT}ids: ${members.map((member) => member.id).join(',')}`,
    ]
  })

const outlineMinor = (
  minor: IFigmaNode[],
  hidden: IFigmaNode[],
  pad: string,
  shouldIncludeHidden: boolean | undefined
): string[] => {
  if (shouldIncludeHidden) {
    return [
      ...minor.map((node) => `${pad}- ${node.type} ${node.id} "${node.name}" ${sizeLabel(node)}`),
      ...hidden.map((node) => `${pad}- hidden ${node.type} ${node.id} "${node.name}" ${sizeLabel(node)}`),
    ]
  }

  const parts = [
    ...[...groupBy(minor, (node) => node.type)].map(([type, members]) => `${members.length} ${type}`),
    ...(hidden.length > 0 ? [`${hidden.length} hidden`] : []),
  ]

  return parts.length > 0 ? [`${pad}not listed: ${parts.join(', ')} (includeHidden=true lists them)`] : []
}

const outlineHints = (root: IFigmaNode, fileRef: string): string[] => {
  const visible = (root.children ?? []).filter(isVisible)
  const frames = sortByReadingOrder(visible.filter((child) => nodeKind(child) === 'frame'))
  const [container] = sortByReadingOrder(visible.filter((child) => nodeKind(child) === 'container'))
  const [firstFrame] = frames

  const hints = [
    ...(container === undefined ? [] : [`figma_outline file=${fileRef} node=${container.id} (drill in)`]),
    ...(firstFrame === undefined
      ? []
      : [
          `figma_inspect file=${fileRef} node=${firstFrame.id} (exact spec of a screen)`,
          `figma_render file=${fileRef} parent=${root.id} size=${commonSize(frames)} (one image per screen)`,
        ]),
    ...(nodeKind(root) === 'frame'
      ? [`figma_inspect file=${fileRef} node=${root.id} (this is a screen: full spec)`]
      : []),
  ]

  return hints.length > 0 ? hints : [`figma_outline file=${fileRef} (file overview)`]
}

const commonSize = (frames: IFigmaNode[]): string => {
  const [top] = [...groupBy(frames, sizeLabel)].toSorted((left, right) => right[1].length - left[1].length)

  return (top?.[0] ?? '').replace('×', 'x')
}

const formatMatch = ({ node, screen }: ISearchMatch): string => {
  const hasDistinctText = node.characters !== undefined && node.characters !== node.name
  const text = hasDistinctText ? ` text ${quotePreview(node.characters ?? '', NOTE_PREVIEW_CHARS)}` : ''
  const location = screen === null || screen.id === node.id ? '' : ` · in ${screen.type} ${screen.id} "${screen.name}"`

  return `${node.type} ${node.id} "${node.name}"${text}${location}`
}
