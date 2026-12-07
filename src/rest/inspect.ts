import { MarkdownBuilder } from '@dumdummisha/mcp-kit'

import { INSPECT_INSTANCE_TEXT_SAMPLES, INSPECT_MAX_ELEMENT_LINES, INSPECT_TEXT_PREVIEW_CHARS } from './config.js'
import { nodeKind, quotePreview, sizeLabel, sortByReadingOrder, visibleChildren } from './nodes.js'
import {
  type IFigmaAction,
  type IFigmaColor,
  type IFigmaEffect,
  type IFigmaNode,
  type IFigmaNodeEntry,
  type IFigmaPaint,
  type IFigmaTypeStyle,
} from './types.js'

const CHANNEL_MAX = 255
const HEX_RADIX = 16
const PERCENT = 100
const FULL_TURN_DEGREES = 360
const HALF_TURN_DEGREES = 180
const MAX_CHILD_HINTS = 10
const INDENT = '  '

// Figma's auto-generated layer names carry no meaning, so such shapes are counted instead of listed.
const DEFAULT_SHAPE_NAME =
  /^(?:vector|rectangle|ellipse|line|polygon|star|union|subtract|intersect|exclude|shape|path)(?: \d+)?$/iu

const LAYOUT_DIRECTIONS: Readonly<Record<string, string>> = { HORIZONTAL: 'row', VERTICAL: 'column', GRID: 'grid' }

const GRADIENT_FUNCTIONS: Readonly<Record<string, string>> = {
  GRADIENT_RADIAL: 'radial-gradient',
  GRADIENT_ANGULAR: 'conic-gradient',
  GRADIENT_DIAMOND: 'diamond-gradient',
}

const BLUR_EFFECTS: Readonly<Record<string, string>> = { LAYER_BLUR: 'blur', BACKGROUND_BLUR: 'backdrop-blur' }

interface ITokenUsage {
  count: number
  styleName: string | null
}

interface IInspectContext {
  entry: IFigmaNodeEntry
  originLeft: number
  originTop: number
  expandIds: Set<string>
  colors: Map<string, ITokenUsage>
  typeStyles: Map<string, ITokenUsage>
  fonts: Set<string>
  lines: string[]
  omitted: number
  last: { indent: number; signature: string; text: string; count: number } | null
}

interface IInspectView {
  entry: IFigmaNodeEntry
  fileName: string
  fileRef: string
  lastModified: string
  rawPath: string
  expandIds: string[]
}

export const formatInspect = (input: IInspectView): string => {
  const root = input.entry.document
  const box = root.absoluteBoundingBox

  const context: IInspectContext = {
    entry: input.entry,
    originLeft: box?.x ?? 0,
    originTop: box?.y ?? 0,
    expandIds: new Set(input.expandIds),
    colors: new Map(),
    typeStyles: new Map(),
    fonts: new Set(),
    lines: [],
    omitted: 0,
    last: null,
  }

  const rootVisuals = describeBoxVisuals(context, root)
  walkChildren(context, root, 0)

  const md = MarkdownBuilder.create()
    .heading(`${root.name} (${root.type} ${root.id}) ${sizeLabel(root)}`, 2)
    .text(`file: ${input.fileName} · edited ${input.lastModified.slice(0, 10)} · raw: ${input.rawPath}`)

  if (rootVisuals.length > 0) {
    md.text(`root: ${rootVisuals.join(' · ')}`)
  }

  md.blank()
    .heading('Tokens', 3)
    .text(formatTokens(context))
    .blank()
    .heading(`Elements (reading order, @x,y relative to the ${root.type.toLowerCase()})`, 3)
    .text(context.lines.length > 0 ? context.lines.join('\n') : '(no visible elements)')

  if (context.omitted > 0) {
    md.blank().text(formatOmitted(context.omitted, root))
  }

  return md
    .blank()
    .text(
      `next: figma_render file=${input.fileRef} nodes=${root.id} includeImages=true (see it) · ` +
        `figma_inspect file=${input.fileRef} node=${root.id} expand=<instance id> (open a component)`
    )
    .build()
}

const describeBoxVisuals = (context: IInspectContext, node: IFigmaNode): string[] => {
  const fill = describePaints(context, node.fills, styleName(context, node, ['fill', 'fills']))

  return [
    describeLayout(node),
    fill === null ? null : `fill ${fill}`,
    describeRadius(node),
    describeBorder(context, node),
    ...describeEffects(context, node.effects ?? []),
    node.opacity !== undefined && node.opacity < 1 ? `opacity ${round(node.opacity)}` : null,
  ].filter((part) => part !== null)
}

const walkChildren = (context: IInspectContext, node: IFigmaNode, indent: number): void => {
  let unnamedShapes = 0

  for (const child of sortByReadingOrder(visibleChildren(node))) {
    if (nodeKind(child) === 'shape' && DEFAULT_SHAPE_NAME.test(child.name)) {
      unnamedShapes += 1
      continue
    }

    walkNode(context, child, indent)
  }

  if (unnamedShapes > 0) {
    emit(context, indent, `shapes|${unnamedShapes}`, `unnamed shapes/icons ×${unnamedShapes}`)
  }
}

const formatTokens = (context: IInspectContext): string =>
  [
    `colors: ${formatUsage(context.colors)}`,
    `type: ${formatUsage(context.typeStyles)}`,
    `fonts: ${context.fonts.size > 0 ? [...context.fonts].join(', ') : '(none)'}`,
  ].join('\n')

const formatOmitted = (omitted: number, root: IFigmaNode): string => {
  const children = sortByReadingOrder(visibleChildren(root))
    .filter((child) => nodeKind(child) !== 'text' && nodeKind(child) !== 'shape')
    .slice(0, MAX_CHILD_HINTS)
    .map((child) => `${child.id} "${child.name}"`)

  return (
    `… ${omitted} more elements not shown (limit ${INSPECT_MAX_ELEMENT_LINES} lines). ` +
    `Inspect a narrower node: ${children.join(' · ')}`
  )
}

const describePaints = (
  context: IInspectContext,
  paints: IFigmaPaint[] | undefined,
  paintStyleName: string | null
): string | null => {
  const described = (paints ?? [])
    .filter((paint) => paint.visible !== false)
    .map(describePaint)
    .filter((value) => value !== null)
  if (described.length === 0) {
    return null
  }

  for (const value of described) {
    recordColor(context, value, paintStyleName)
  }

  const joined = described.join(' + ')

  return paintStyleName === null ? joined : `${joined} "${paintStyleName}"`
}

const styleName = (context: IInspectContext, node: IFigmaNode, keys: string[]): string | null => {
  for (const key of keys) {
    const styleId = node.styles?.[key]
    const name = styleId === undefined ? undefined : context.entry.styles[styleId]?.name

    if (name !== undefined) {
      return name
    }
  }

  return null
}

const describeLayout = (node: IFigmaNode): string | null => {
  const direction = node.layoutMode === undefined ? undefined : LAYOUT_DIRECTIONS[node.layoutMode]

  if (direction === undefined) {
    return null
  }

  return [
    `flex ${direction}`,
    node.itemSpacing !== undefined && node.itemSpacing !== 0 ? `gap ${round(node.itemSpacing)}` : null,
    describePadding(node),
    alignment('justify', node.primaryAxisAlignItems),
    alignment('align', node.counterAxisAlignItems),
    node.layoutWrap === 'WRAP' ? 'wrap' : null,
  ]
    .filter((part) => part !== null)
    .join(' ')
}

const describeRadius = (node: IFigmaNode): string | null => {
  const corners = node.rectangleCornerRadii

  if (corners !== undefined && new Set(corners).size > 1) {
    return `radius ${corners.map(round).join('/')}`
  }

  return node.cornerRadius !== undefined && node.cornerRadius > 0 ? `radius ${round(node.cornerRadius)}` : null
}

const describeBorder = (context: IInspectContext, node: IFigmaNode): string | null => {
  const paint = describePaints(context, node.strokes, styleName(context, node, ['stroke', 'strokes']))

  if (paint === null || node.strokeWeight === undefined || node.strokeWeight === 0) {
    return null
  }

  return `border ${round(node.strokeWeight)} ${paint}`
}

const describeEffects = (context: IInspectContext, effects: IFigmaEffect[]): string[] =>
  effects
    .filter((effect) => effect.visible !== false)
    .map((effect) => {
      const blur = BLUR_EFFECTS[effect.type]

      return blur === undefined ? describeShadow(context, effect) : `${blur} ${round(effect.radius ?? 0)}`
    })

const round = (value: number): number => Math.round(value * PERCENT) / PERCENT

const walkNode = (context: IInspectContext, node: IFigmaNode, indent: number): void => {
  if (nodeKind(node) === 'text') {
    emitText(context, node, indent)
    return
  }

  if (node.type === 'INSTANCE' && !context.expandIds.has(node.id)) {
    emitInstance(context, node, indent)
    return
  }

  const visuals = [...describeBoxVisuals(context, node), ...describeInteractions(node)]

  if (visuals.length === 0 && visibleChildren(node).length > 0) {
    walkChildren(context, node, indent)
    return
  }

  const label = `${node.type} "${node.name}"`
  const details = visuals.length > 0 ? ` · ${visuals.join(' · ')}` : ''
  emit(context, indent, `${label}|${details}`, `${label} ${placement(context, node)}${details}`)
  walkChildren(context, node, indent + 1)
}

const emit = (context: IInspectContext, indent: number, signature: string, text: string): void => {
  const { last } = context

  if (last?.indent === indent && last.signature === signature) {
    last.count += 1
    context.lines[context.lines.length - 1] = `${last.text} ×${last.count}`
    return
  }

  if (context.lines.length >= INSPECT_MAX_ELEMENT_LINES) {
    context.omitted += 1
    return
  }

  const line = `${INDENT.repeat(indent)}- ${text}`
  context.lines.push(line)
  context.last = { indent, signature, text: line, count: 1 }
}

const formatUsage = (tokens: Map<string, ITokenUsage>): string => {
  if (tokens.size === 0) {
    return '(none)'
  }

  return [...tokens.entries()]
    .toSorted(([leftKey, left], [rightKey, right]) =>
      right.count === left.count ? leftKey.localeCompare(rightKey) : right.count - left.count
    )
    .map(([key, usage]) => `${key}${usage.styleName === null ? '' : ` "${usage.styleName}"`} ×${usage.count}`)
    .join(' · ')
}

const describePaint = (paint: IFigmaPaint): string | null => {
  const opacity = paint.opacity ?? 1

  const stops = (paint.gradientStops ?? [])
    .map((stop) => `${toHex(stop.color, opacity)} ${Math.round(stop.position * PERCENT)}%`)
    .join(', ')

  const gradientFunction = GRADIENT_FUNCTIONS[paint.type]

  if (gradientFunction !== undefined) {
    return `${gradientFunction}(${stops})`
  }

  switch (paint.type) {
    case 'SOLID':
      return paint.color === undefined ? null : toHex(paint.color, opacity)
    case 'GRADIENT_LINEAR':
      return `linear-gradient(${gradientAngle(paint)}deg, ${stops})`
    case 'IMAGE':
      return `image(${(paint.scaleMode ?? 'fill').toLowerCase()})`
    default:
      return paint.type.toLowerCase()
  }
}

const recordColor = (context: IInspectContext, value: string, colorStyleName: string | null): string => {
  record(context.colors, value, colorStyleName)

  return value
}

const describePadding = (node: IFigmaNode): string | null => {
  const padding = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map((value) =>
    round(value ?? 0)
  )

  if (padding.every((value) => value === 0)) {
    return null
  }

  return `pad ${new Set(padding).size === 1 ? padding[0] : padding.join('/')}`
}

const alignment = (property: string, value: string | undefined): string | null =>
  value === undefined || value === 'MIN' ? null : `${property} ${value.toLowerCase()}`

const describeShadow = (context: IInspectContext, effect: IFigmaEffect): string => {
  const color = effect.color === undefined ? null : recordColor(context, toHex(effect.color, 1), null)

  return [
    effect.type === 'INNER_SHADOW' ? 'inset-shadow' : 'shadow',
    ...[effect.offset?.x ?? 0, effect.offset?.y ?? 0, effect.radius ?? 0].map(round),
    ...(effect.spread !== undefined && effect.spread !== 0 ? [round(effect.spread)] : []),
    color,
  ]
    .filter((part) => part !== null)
    .join(' ')
}

const emitText = (context: IInspectContext, node: IFigmaNode, indent: number): void => {
  const preview = quotePreview(node.characters ?? node.name, INSPECT_TEXT_PREVIEW_CHARS)

  const parts = [
    describeText(context, node),
    ...describeInteractions(node),
    ...((node.characterStyleOverrides ?? []).some((override) => override !== 0) ? ['mixed styles'] : []),
  ]

  const details = parts.join(' · ')
  emit(context, indent, `TEXT|${preview}|${details}`, `TEXT ${preview} ${placement(context, node)} · ${details}`)
}

const emitInstance = (context: IInspectContext, node: IFigmaNode, indent: number): void => {
  const label = instanceLabel(context, node)

  const parts = [
    ...describeBoxVisuals(context, node),
    ...describeInstanceTexts(context, node),
    ...describeInteractions(node),
  ]

  const details = parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
  emit(context, indent, `INSTANCE|${label}|${details}`, `INSTANCE ${label} ${placement(context, node)}${details}`)
}

const describeInteractions = (node: IFigmaNode): string[] =>
  (node.interactions ?? []).flatMap((interaction) => {
    const trigger = interaction.trigger?.type ?? 'ON_CLICK'
    const prefix = trigger === 'ON_CLICK' ? '→' : `on ${trigger.replace(/^ON_/u, '').toLowerCase()} →`

    return (interaction.actions ?? [])
      .filter((action) => action !== null)
      .map((action) => `${prefix} ${describeAction(action)}`)
  })

const placement = (context: IInspectContext, node: IFigmaNode): string => {
  const box = node.absoluteBoundingBox

  if (!box) {
    return node.id
  }

  return `${node.id} ${sizeLabel(node)} @${Math.round(box.x - context.originLeft)},${Math.round(box.y - context.originTop)}`
}

const toHex = (color: IFigmaColor, opacity: number): string => {
  const channel = (value: number): string =>
    Math.round(value * CHANNEL_MAX)
      .toString(HEX_RADIX)
      .padStart(2, '0')

  const alpha = color.a * opacity

  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}${alpha < 1 ? channel(alpha) : ''}`.toUpperCase()
}

// Figma gives gradient handles in the node's unit box; CSS measures the angle clockwise from "to top",
// so a top-to-bottom gradient is 180deg.
const gradientAngle = (paint: IFigmaPaint): number => {
  const [start, end] = paint.gradientHandlePositions ?? []

  if (start === undefined || end === undefined) {
    return HALF_TURN_DEGREES
  }

  const degrees = (Math.atan2(end.x - start.x, -(end.y - start.y)) * HALF_TURN_DEGREES) / Math.PI

  return Math.round(((degrees % FULL_TURN_DEGREES) + FULL_TURN_DEGREES) % FULL_TURN_DEGREES)
}

const record = (tokens: Map<string, ITokenUsage>, key: string, tokenStyleName: string | null): void => {
  const usage = tokens.get(key)

  if (usage === undefined) {
    tokens.set(key, { count: 1, styleName: tokenStyleName })
    return
  }

  usage.count += 1
  usage.styleName ??= tokenStyleName
}

const describeText = (context: IInspectContext, node: IFigmaNode): string => {
  const typeStyle = node.style === undefined ? 'unknown type style' : describeTypeStyle(node.style)

  const typeStyleName = styleName(context, node, ['text'])
  record(context.typeStyles, typeStyle, typeStyleName)

  if (node.style?.fontFamily !== undefined) {
    context.fonts.add(node.style.fontFamily)
  }

  const align = node.style?.textAlignHorizontal

  return [
    typeStyleName === null ? typeStyle : `${typeStyle} "${typeStyleName}"`,
    describePaints(context, node.fills, styleName(context, node, ['fill', 'fills'])),
    align !== undefined && align !== 'LEFT' ? `align ${align.toLowerCase()}` : null,
  ]
    .filter((part) => part !== null)
    .join(' ')
}

const instanceLabel = (context: IInspectContext, node: IFigmaNode): string => {
  const component = node.componentId === undefined ? undefined : context.entry.components[node.componentId]

  if (component === undefined) {
    return `"${node.name}"`
  }

  const setName =
    component.componentSetId === undefined ? undefined : context.entry.componentSets[component.componentSetId]?.name

  if (setName === undefined) {
    return component.name === node.name ? component.name : `${component.name} "${node.name}"`
  }

  const label = `${setName} {${component.name}}`

  return setName === node.name ? label : `${label} "${node.name}"`
}

// Over the sample limit an instance is a composite widget (keyboard, list),
// so its texts are counted and kept out of the tokens.
const describeInstanceTexts = (context: IInspectContext, node: IFigmaNode): string[] => {
  const texts = collectTexts(node)
  const [first] = texts

  if (texts.length > INSPECT_INSTANCE_TEXT_SAMPLES && first !== undefined) {
    return [`${texts.length} texts, first ${quotePreview(first.characters ?? '', INSPECT_TEXT_PREVIEW_CHARS)}`]
  }

  return texts.map(
    (text) => `text ${quotePreview(text.characters ?? '', INSPECT_TEXT_PREVIEW_CHARS)} ${describeText(context, text)}`
  )
}

const describeAction = ({ type, navigation, destinationId, url }: IFigmaAction): string => {
  if (type === 'NODE') {
    return `${(navigation ?? 'navigate').toLowerCase().replace('_', ' ')} ${destinationId ?? '?'}`
  }

  return type === 'URL' ? `url ${url ?? '?'}` : type.toLowerCase()
}

const describeTypeStyle = (style: IFigmaTypeStyle): string => {
  const letterSpacing = style.letterSpacing ?? 0

  return [
    style.fontFamily ?? 'unknown-font',
    String(style.fontWeight ?? 400),
    `${round(style.fontSize ?? 0)}/${describeLineHeight(style)}`,
    letterSpacing === 0 ? null : `ls ${round(letterSpacing)}`,
    style.italic === true ? 'italic' : null,
    style.textCase === 'ORIGINAL' ? null : style.textCase,
    style.textDecoration === 'NONE' ? null : style.textDecoration?.toLowerCase(),
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(' ')
}

const collectTexts = (node: IFigmaNode): IFigmaNode[] =>
  sortByReadingOrder(visibleChildren(node)).flatMap((child) => (child.type === 'TEXT' ? [child] : collectTexts(child)))

const describeLineHeight = (style: IFigmaTypeStyle): string =>
  style.lineHeightUnit === 'INTRINSIC_%' || style.lineHeightPx === undefined
    ? 'auto'
    : String(Math.round(style.lineHeightPx))
