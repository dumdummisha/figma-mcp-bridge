import { z } from 'zod'

import {
  designNumber,
  EffectSchema,
  type FormattedEffect,
  type FormattedPaint,
  formatEffects,
  formatPaints,
  MIXED,
  MixedSchema,
  PaintSchema,
  scriptWith,
  VariableAliasSchema,
} from './values.js'

// Reads one node's subtree, `INPUT.depth` levels of children deep (null for all of them), with the properties a layout
// in code needs, then names what the nodes refer to by id: text styles, main components, swapped components and bound
// variables. Everything that can throw or wait (getMainComponentAsync and the other Async getters) runs in loops after
// the walk, never inside a callback Figma calls, where a throw also shows the person in Figma an error toast
// (figma-bridge skill, Pages and Fonts). It only reads; loading the node's page is not an edit.
const LAYER_TREE_BODY = `
const root = await figma.getNodeByIdAsync(INPUT.nodeId)
if (root === null) {
  throw new Error('Node ' + INPUT.nodeId + ' does not exist')
}
if (root.type === 'DOCUMENT') {
  await figma.loadAllPagesAsync()
} else {
  let page = root
  while (page.type !== 'PAGE' && page.parent !== null) {
    page = page.parent
  }
  if (page.type === 'PAGE') {
    await page.loadAsync()
  }
}
const mixed = (value) => (value === figma.mixed ? 'mixed' : value)
const origin = 'absoluteTransform' in root ? root.absoluteTransform : [[1, 0, 0], [0, 1, 0]]
const instances = []
const textStyleIds = new Set()
const variableIds = new Set()
const collectAliases = (value) => {
  if (Array.isArray(value)) {
    value.forEach(collectAliases)
  } else if (value !== null && typeof value === 'object') {
    if (value.type === 'VARIABLE_ALIAS' && typeof value.id === 'string') {
      variableIds.add(value.id)
    } else {
      Object.values(value).forEach(collectAliases)
    }
  }
}
const read = (node, level) => {
  const layer = { id: node.id, name: node.name, type: node.type }
  if ('absoluteTransform' in node) {
    layer.x = node.absoluteTransform[0][2] - origin[0][2]
    layer.y = node.absoluteTransform[1][2] - origin[1][2]
  }
  if ('width' in node) {
    layer.width = node.width
    layer.height = node.height
  }
  if ('rotation' in node) {
    layer.rotation = node.rotation
  }
  if ('visible' in node) {
    layer.visible = node.visible
  }
  if ('opacity' in node) {
    layer.opacity = node.opacity
  }
  if ('fills' in node) {
    layer.fills = mixed(node.fills)
    collectAliases(layer.fills)
  }
  if ('strokes' in node) {
    layer.strokes = node.strokes
    layer.strokeWeight =
      node.strokeWeight === figma.mixed
        ? [node.strokeTopWeight, node.strokeRightWeight, node.strokeBottomWeight, node.strokeLeftWeight]
        : node.strokeWeight
    collectAliases(layer.strokes)
  }
  if ('effects' in node) {
    layer.effects = node.effects
  }
  if ('cornerRadius' in node) {
    layer.cornerRadius =
      node.cornerRadius === figma.mixed
        ? [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius]
        : node.cornerRadius
  }
  if (node.type === 'TEXT') {
    layer.characters = node.characters
    layer.textStyleId = mixed(node.textStyleId)
    layer.fontName = mixed(node.fontName)
    layer.fontSize = mixed(node.fontSize)
    if (layer.textStyleId !== 'mixed' && layer.textStyleId !== '') {
      textStyleIds.add(layer.textStyleId)
    }
  }
  if ('layoutMode' in node && node.layoutMode !== 'NONE') {
    layer.autoLayout = {
      mode: node.layoutMode,
      itemSpacing: node.itemSpacing,
      padding: [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft],
      primaryAxisAlignItems: node.primaryAxisAlignItems,
      counterAxisAlignItems: node.counterAxisAlignItems,
      layoutWrap: node.layoutWrap,
      counterAxisSpacing: node.counterAxisSpacing,
    }
  }
  if ('layoutSizingHorizontal' in node) {
    layer.layoutSizingHorizontal = node.layoutSizingHorizontal
    layer.layoutSizingVertical = node.layoutSizingVertical
  }
  if ('layoutPositioning' in node) {
    layer.layoutPositioning = node.layoutPositioning
  }
  if ('boundVariables' in node) {
    layer.boundVariables = node.boundVariables
    collectAliases(node.boundVariables)
  }
  if (node.type === 'INSTANCE') {
    layer.componentProperties = node.componentProperties
    instances.push([node, layer])
  }
  if ('children' in node) {
    if (INPUT.depth === null || level < INPUT.depth) {
      layer.children = node.children.map((child) => read(child, level + 1))
    } else {
      layer.childCount = node.children.length
    }
  }
  return layer
}
const tree = read(root, 0)
const componentOf = (component) => ({
  name: component.name,
  setName: component.parent !== null && component.parent.type === 'COMPONENT_SET' ? component.parent.name : null,
})
const swapIds = new Set()
for (const [node, layer] of instances) {
  const main = await node.getMainComponentAsync()
  layer.mainComponent = main === null ? null : componentOf(main)
  for (const property of Object.values(node.componentProperties)) {
    if (property.type === 'INSTANCE_SWAP') {
      swapIds.add(property.value)
    }
  }
}
const components = {}
for (const id of swapIds) {
  const component = await figma.getNodeByIdAsync(id)
  components[id] = component === null ? null : componentOf(component)
}
const textStyles = {}
for (const id of textStyleIds) {
  const style = await figma.getStyleByIdAsync(id)
  textStyles[id] = style === null ? null : style.name
}
const variables = {}
for (const id of variableIds) {
  const variable = await figma.variables.getVariableByIdAsync(id)
  variables[id] = variable === null ? null : variable.name
}
return { root: tree, textStyles, components, variables }
`

export const layerTreeScript = (nodeId: string, depth: number | null): string =>
  scriptWith({ nodeId, depth }, LAYER_TREE_BODY)

const ComponentSchema = z.object({ name: z.string(), setName: z.string().nullable() })

const ComponentPropertySchema = z.object({ type: z.string(), value: z.union([z.string(), z.boolean()]) })

const SidesSchema = z.tuple([z.number(), z.number(), z.number(), z.number()])

const AutoLayoutSchema = z.object({
  mode: z.string(),
  itemSpacing: z.number(),
  // Top, right, bottom and left.
  padding: SidesSchema,
  primaryAxisAlignItems: z.string(),
  counterAxisAlignItems: z.string(),
  layoutWrap: z.string(),
  // Figma gives null until the layout first wraps.
  counterAxisSpacing: z.number().nullable(),
})

const RawLayerSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  rotation: z.number().optional(),
  visible: z.boolean().optional(),
  opacity: z.number().optional(),
  fills: z.union([MixedSchema, z.array(PaintSchema)]).optional(),
  strokes: z.array(PaintSchema).optional(),
  // A number, or top, right, bottom and left when the sides differ.
  strokeWeight: z.union([z.number(), SidesSchema]).optional(),
  effects: z.array(EffectSchema).optional(),
  // A number, or top left, top right, bottom right and bottom left when the corners differ.
  cornerRadius: z.union([z.number(), SidesSchema]).optional(),
  characters: z.string().optional(),
  textStyleId: z.string().optional(),
  fontName: z.union([MixedSchema, z.object({ family: z.string(), style: z.string() })]).optional(),
  fontSize: z.union([MixedSchema, z.number()]).optional(),
  autoLayout: AutoLayoutSchema.optional(),
  layoutSizingHorizontal: z.string().optional(),
  layoutSizingVertical: z.string().optional(),
  layoutPositioning: z.string().optional(),
  boundVariables: z.record(z.string(), z.unknown()).optional(),
  componentProperties: z.record(z.string(), ComponentPropertySchema).optional(),
  mainComponent: ComponentSchema.nullable().optional(),
  childCount: z.number().optional(),
  get children() {
    return z.array(RawLayerSchema).optional()
  },
})

export const LayerTreeReplySchema = z.object({
  root: RawLayerSchema,
  textStyles: z.record(z.string(), z.string().nullable()),
  components: z.record(z.string(), ComponentSchema.nullable()),
  variables: z.record(z.string(), z.string().nullable()),
})

type LayerTreeReply = z.infer<typeof LayerTreeReplySchema>
type RawLayer = z.infer<typeof RawLayerSchema>
type Component = z.infer<typeof ComponentSchema>
type AutoLayout = z.infer<typeof AutoLayoutSchema>

export interface ILayer {
  id: string
  name: string
  type: string
  x?: number
  y?: number
  w?: number
  h?: number
  rotation?: number
  hidden?: true
  opacity?: number
  absolute?: true
  sizing?: string
  layout?: string
  fills?: FormattedPaint[] | typeof MIXED
  strokes?: FormattedPaint[]
  strokeWeight?: number | string
  radius?: number | string
  effects?: FormattedEffect[]
  text?: string
  textStyle?: string | null
  font?: string
  component?: string | null
  variant?: string
  props?: Record<string, string | boolean | null>
  variables?: Record<string, string | null>
  childrenNotShown?: number
  children?: ILayer[]
}

// A number, or its four sides joined with slashes.
const sidesOf = (value: number | [number, number, number, number]): number | string =>
  typeof value === 'number' ? designNumber(value) : value.map(designNumber).join('/')

// Direction, gap, the paddings (top/right/bottom/left), then the primary and counter axis alignment, and the gap
// between wrapped lines when the layout wraps.
const autoLayoutOf = (layout: AutoLayout): string => {
  const wrap =
    layout.layoutWrap === 'WRAP' && layout.counterAxisSpacing !== null
      ? ` wrap ${designNumber(layout.counterAxisSpacing)}`
      : ''

  return (
    `${layout.mode} gap ${designNumber(layout.itemSpacing)} pad ${sidesOf(layout.padding)} ` +
    `align ${layout.primaryAxisAlignItems}/${layout.counterAxisAlignItems}${wrap}`
  )
}

const componentName = (component: Component): string =>
  component.setName === null ? component.name : `${component.setName} ${component.name}`

const fontOf = (layer: RawLayer): string | undefined => {
  if (layer.fontName === undefined || layer.fontSize === undefined) {
    return undefined
  }

  return layer.fontName === MIXED || layer.fontSize === MIXED
    ? MIXED
    : `${layer.fontName.family} ${layer.fontName.style} ${designNumber(layer.fontSize)}`
}

// Turns the script's reply into the compact tree: positions relative to the root and sizes in whole pixels, visible
// paints and effects, and names wherever Figma has an id.
export const layerTree = (reply: LayerTreeReply): ILayer => {
  const variableName = (id: string): string | null => reply.variables[id] ?? null

  const boundVariables = (layer: RawLayer): Record<string, string | null> =>
    Object.fromEntries(
      Object.entries(layer.boundVariables ?? {}).flatMap(([property, value]) => {
        const alias = VariableAliasSchema.safeParse(value)

        return alias.success ? [[property, variableName(alias.data.id)]] : []
      })
    )

  const instanceOf = (layer: RawLayer): Pick<ILayer, 'component' | 'variant' | 'props'> => {
    if (layer.mainComponent === undefined) {
      return {}
    }

    const main = layer.mainComponent

    const props = Object.fromEntries(
      Object.entries(layer.componentProperties ?? {}).map(([key, property]) => {
        const name = key.split('#')[0] ?? key

        if (property.type !== 'INSTANCE_SWAP' || typeof property.value !== 'string') {
          return [name, property.value]
        }

        const swapped = reply.components[property.value]

        return [name, swapped === undefined || swapped === null ? null : componentName(swapped)]
      })
    )

    if (main === null) {
      return { component: null, props }
    }

    return main.setName === null
      ? { component: main.name, props }
      : { component: main.setName, variant: main.name, props }
  }

  const format = (layer: RawLayer, isInAutoLayout: boolean): ILayer => {
    const fills = layer.fills === MIXED ? MIXED : formatPaints(layer.fills ?? [], variableName)
    const strokes = formatPaints(layer.strokes ?? [], variableName)
    const effects = formatEffects(layer.effects ?? [])
    const variables = boundVariables(layer)
    const isTextWithoutStyle = layer.textStyleId === ''

    return {
      id: layer.id,
      name: layer.name,
      type: layer.type,
      ...(layer.x === undefined || layer.y === undefined ? {} : { x: Math.round(layer.x), y: Math.round(layer.y) }),
      ...(layer.width === undefined || layer.height === undefined
        ? {}
        : { w: Math.round(layer.width), h: Math.round(layer.height) }),
      ...(layer.rotation === undefined || layer.rotation === 0 ? {} : { rotation: designNumber(layer.rotation) }),
      ...(layer.visible === false ? { hidden: true } : {}),
      ...(layer.opacity === undefined || layer.opacity === 1 ? {} : { opacity: designNumber(layer.opacity) }),
      ...(layer.layoutPositioning === 'ABSOLUTE' ? { absolute: true } : {}),
      ...((isInAutoLayout || layer.autoLayout !== undefined) && layer.layoutSizingHorizontal !== undefined
        ? { sizing: `${layer.layoutSizingHorizontal}/${layer.layoutSizingVertical}` }
        : {}),
      ...(layer.autoLayout === undefined ? {} : { layout: autoLayoutOf(layer.autoLayout) }),
      ...(fills.length === 0 ? {} : { fills }),
      ...(strokes.length === 0 || layer.strokeWeight === undefined
        ? {}
        : { strokes, strokeWeight: sidesOf(layer.strokeWeight) }),
      ...(layer.cornerRadius === undefined || layer.cornerRadius === 0 ? {} : { radius: sidesOf(layer.cornerRadius) }),
      ...(effects.length === 0 ? {} : { effects }),
      ...(layer.characters === undefined ? {} : { text: layer.characters }),
      ...(layer.textStyleId === undefined || isTextWithoutStyle
        ? {}
        : { textStyle: layer.textStyleId === MIXED ? MIXED : (reply.textStyles[layer.textStyleId] ?? null) }),
      ...(isTextWithoutStyle ? { font: fontOf(layer) } : {}),
      ...instanceOf(layer),
      ...(Object.keys(variables).length === 0 ? {} : { variables }),
      ...(layer.childCount === undefined ? {} : { childrenNotShown: layer.childCount }),
      ...(layer.children === undefined
        ? {}
        : { children: layer.children.map((child) => format(child, layer.autoLayout !== undefined)) }),
    }
  }

  return format(reply.root, false)
}

// What each child of a tree too large for one response would weigh on its own, so the caller can pick one.
export const childWeights = (tree: ILayer): { id: string; name: string; type: string; bytes: number }[] =>
  (tree.children ?? []).map((child) => ({
    id: child.id,
    name: child.name,
    type: child.type,
    bytes: Buffer.byteLength(JSON.stringify(child)),
  }))
