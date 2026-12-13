import { z } from 'zod'

import {
  bindingNames,
  designNumber,
  DesignReadError,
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
  type VariableName,
} from './values.js'

// Reads one node's subtree, `INPUT.depth` levels of children deep (null for all of them), with the properties a layout
// in code needs, then names what the nodes refer to by id: text styles, main components, swapped components and bound
// variables. A text with a field bound to a variable has its styled ranges read too, since one binding per field cannot
// say which range it covers (getStyledTextSegments is a plain call, not a callback). Everything that can throw or wait (getMainComponentAsync and the other Async getters) runs in loops after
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
const TEXT_FIELDS = ['fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'letterSpacing', 'lineHeight', 'paragraphSpacing', 'paragraphIndent']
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
    collectAliases(layer.effects)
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
  // The Plugin API types boundVariables as optional, so a node can have the property with no value.
  const bound = 'boundVariables' in node ? node.boundVariables : undefined
  if (bound !== undefined && bound !== null) {
    layer.boundVariables = bound
    collectAliases(bound)
    if (node.type === 'TEXT' && TEXT_FIELDS.some((field) => field in bound)) {
      layer.textRanges = node
        .getStyledTextSegments(['boundVariables'])
        .map((segment) => ({ start: segment.start, end: segment.end, boundVariables: segment.boundVariables ?? {} }))
      collectAliases(layer.textRanges)
    }
  }
  if (node.type === 'INSTANCE') {
    layer.componentProperties = node.componentProperties
    collectAliases(node.componentProperties)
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

const ComponentPropertySchema = z.object({
  type: z.string(),
  value: z.union([z.string(), z.boolean()]),
  boundVariables: z.object({ value: VariableAliasSchema.optional() }).optional(),
})

// What Figma keeps in a node's boundVariables: one alias per field, one per text range or paint for array fields
// (fontSize, fills, textRangeFills), or one per property (componentProperties). Any other shape fails the read by
// name rather than dropping a binding.
const NodeBindingSchema = z.union([
  VariableAliasSchema,
  z.array(VariableAliasSchema),
  z.record(z.string(), VariableAliasSchema),
])

const TextRangeSchema = z.object({
  start: z.number(),
  end: z.number(),
  boundVariables: z.record(z.string(), VariableAliasSchema),
})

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
  boundVariables: z.record(z.string(), NodeBindingSchema).optional(),
  textRanges: z.array(TextRangeSchema).optional(),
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

type NodeBinding = z.infer<typeof NodeBindingSchema>
type Alias = z.infer<typeof VariableAliasSchema>

// One alias, as against a list or a map of them.
const isAlias = (binding: NodeBinding): binding is Alias =>
  !Array.isArray(binding) && VariableAliasSchema.safeParse(binding).success

// A map of aliases by name, as componentProperties binds them.
const aliasMap = (binding: NodeBinding | undefined): Record<string, Alias> =>
  binding === undefined || Array.isArray(binding) || isAlias(binding) ? {} : binding

type Binding = string | null | (string | null)[] | Record<string, string | null>

type PropValue = string | boolean | null

// The types whose keys Figma suffixes with `#` and the property's id (InstanceNode.setProperties); a VARIANT key is
// the property's name as it is.
const SUFFIXED_PROPERTY_TYPES = new Set(['TEXT', 'BOOLEAN', 'INSTANCE_SWAP'])

const PROPERTY_ID_SUFFIX = /#\d+:\d+$/u

// Bindings the output names elsewhere: on each paint and effect, on each component property, and per text range.
const BINDINGS_NAMED_ELSEWHERE = new Set(['fills', 'strokes', 'effects', 'componentProperties'])

const TEXT_FIELDS = new Set([
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paragraphSpacing',
  'paragraphIndent',
])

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
  props?: Record<string, PropValue | { value: PropValue; variable: string | null }>
  variables?: Record<string, Binding>
  textRanges?: { start: number; end: number; variables: Record<string, string | null> }[]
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
  const variableName: VariableName = (id) => reply.variables[id] ?? null

  // Every binding of the node by variable name, except those named on the paint, effect, component property or text
  // range they belong to. A text whose bound fields cover it in one range has them here; several ranges go to
  // textRanges.
  const boundVariables = (layer: RawLayer): Record<string, Binding> => {
    const ranges = layer.textRanges ?? []

    const fromNode = Object.entries(layer.boundVariables ?? {}).flatMap(([field, binding]): [string, Binding][] => {
      if (BINDINGS_NAMED_ELSEWHERE.has(field) || (TEXT_FIELDS.has(field) && ranges.length > 0)) {
        return []
      }

      if (Array.isArray(binding)) {
        return [[field, binding.map((alias) => variableName(alias.id))]]
      }

      return [[field, isAlias(binding) ? variableName(binding.id) : bindingNames(binding, variableName)]]
    })

    const [onlyRange] = ranges
    const fromText =
      ranges.length === 1 && onlyRange !== undefined ? bindingNames(onlyRange.boundVariables, variableName) : {}

    return { ...Object.fromEntries(fromNode), ...fromText }
  }

  const textRangesOf = (layer: RawLayer): Pick<ILayer, 'textRanges'> =>
    (layer.textRanges ?? []).length < 2
      ? {}
      : {
          textRanges: (layer.textRanges ?? []).map((range) => ({
            start: range.start,
            end: range.end,
            variables: bindingNames(range.boundVariables, variableName),
          })),
        }

  const propsOf = (layer: RawLayer): NonNullable<ILayer['props']> => {
    const entries: [string, NonNullable<ILayer['props']>[string]][] = []
    const keys = new Map<string, string>()
    const nodeBindings = aliasMap(layer.boundVariables?.componentProperties)

    for (const [key, property] of Object.entries(layer.componentProperties ?? {})) {
      const name = SUFFIXED_PROPERTY_TYPES.has(property.type) ? key.replace(PROPERTY_ID_SUFFIX, '') : key
      const other = keys.get(name)

      if (other !== undefined) {
        throw new DesignReadError(
          `Instance ${layer.id} (${layer.name}) has two component properties that both come out named "${name}": ` +
            `the keys "${other}" and "${key}". Read its componentProperties with figma_run_script. Nothing changed in ` +
            'the file.'
        )
      }

      keys.set(name, key)

      const swapped =
        property.type === 'INSTANCE_SWAP' && typeof property.value === 'string'
          ? reply.components[property.value]
          : undefined
      const value = swapped === undefined ? property.value : swapped === null ? null : componentName(swapped)

      // Figma names a property's binding on the property (ComponentProperties) and on the node (boundVariables);
      // either says the same binding.
      const alias = property.boundVariables?.value ?? nodeBindings[key]

      entries.push([name, alias === undefined ? value : { value, variable: variableName(alias.id) }])
    }

    // fromEntries defines each name as the object's own property, so a property named __proto__ stays a property
    // rather than reaching the setter an assignment would call.
    return Object.fromEntries(entries)
  }

  const instanceOf = (layer: RawLayer): Pick<ILayer, 'component' | 'variant' | 'props'> => {
    if (layer.mainComponent === undefined) {
      return {}
    }

    const main = layer.mainComponent
    const props = propsOf(layer)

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
    const effects = formatEffects(layer.effects ?? [], variableName)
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
      ...textRangesOf(layer),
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
