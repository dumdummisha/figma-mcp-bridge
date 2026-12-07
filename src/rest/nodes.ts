import { type IFigmaNode, type IFigmaRect } from './types.js'

export type NodeKind = 'container' | 'frame' | 'text' | 'shape' | 'other'

interface IPlacedNode {
  node: IFigmaNode
  box: IFigmaRect
}

const KIND_TYPES: readonly (readonly [NodeKind, readonly string[]])[] = [
  ['container', ['DOCUMENT', 'CANVAS', 'SECTION', 'GROUP']],
  ['frame', ['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']],
  ['text', ['TEXT']],
  [
    'shape',
    [
      'VECTOR',
      'LINE',
      'ELLIPSE',
      'RECTANGLE',
      'REGULAR_POLYGON',
      'STAR',
      'BOOLEAN_OPERATION',
      'POLYGON',
      'CONNECTOR',
      'WASHI_TAPE',
      'SLICE',
    ],
  ],
]

const NODE_KINDS = new Map(KIND_TYPES.flatMap(([kind, types]) => types.map((type) => [type, kind] as const)))
// The desktop module's bound on the name part of a render's file name.
const MAX_SLUG_LENGTH = 40

export const nodeKind = (node: IFigmaNode): NodeKind => NODE_KINDS.get(node.type) ?? 'other'

export const isVisible = (node: IFigmaNode): boolean => node.visible !== false

export const visibleChildren = (node: IFigmaNode): IFigmaNode[] => (node.children ?? []).filter(isVisible)

export const sizeLabel = (node: IFigmaNode): string => {
  const box = node.absoluteBoundingBox

  if (!box) {
    return '?×?'
  }

  return `${Math.round(box.width)}×${Math.round(box.height)}`
}

// Groups in first-seen order like Map.groupBy, one array per key that each member is pushed onto.
export const groupBy = <TItem>(items: TItem[], key: (item: TItem) => string): Map<string, TItem[]> => {
  const groups = new Map<string, TItem[]>()

  for (const item of items) {
    const label = key(item)
    const members = groups.get(label)

    if (members === undefined) {
      groups.set(label, [item])
    } else {
      members.push(item)
    }
  }

  return groups
}

// Figma returns children in z-order. Screens on a canvas read in rows: a node joins the current row
// when its top edge is above the vertical midpoint of the row's first node. Nodes without a box go last.
export const sortByReadingOrder = (nodes: IFigmaNode[]): IFigmaNode[] => {
  const placed = nodes
    .flatMap((node) => (node.absoluteBoundingBox ? [{ node, box: node.absoluteBoundingBox }] : []))
    .toSorted((left, right) => left.box.y - right.box.y)

  const rows: { limit: number; items: IPlacedNode[] }[] = []

  for (const entry of placed) {
    const row = rows.at(-1)

    if (row !== undefined && entry.box.y < row.limit) {
      row.items.push(entry)
    } else {
      rows.push({ limit: entry.box.y + entry.box.height / 2, items: [entry] })
    }
  }

  return [
    ...rows.flatMap((row) => row.items.toSorted((left, right) => left.box.x - right.box.x).map((entry) => entry.node)),
    ...nodes.filter((node) => !node.absoluteBoundingBox),
  ]
}

export const slugify = (text: string): string => {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG_LENGTH)

  return slug.length > 0 ? slug : 'node'
}

export const idSlug = (id: string): string => id.replace(/[^A-Za-z0-9]+/gu, '-')

export const quotePreview = (text: string, maxChars: number): string => {
  const flat = text.replace(/\s*\n\s*/gu, ' / ')

  return `"${flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat}"`
}
