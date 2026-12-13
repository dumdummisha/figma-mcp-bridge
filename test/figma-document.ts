import { PNG_BYTES } from '@dumdummisha/mcp-kit/testing'

// A stand-in for the Figma Plugin API over one small design file, for the design scripts to run against. It holds what
// the tools must handle: an alias chain across collections, a 32-bit float, a percentage line height, a text with mixed
// styles, an instance of a component in a component set with each kind of property, and a node whose export fails.
// The shapes are the ones Figma returned in the live run against a real file (see the figma-bridge skill).

export const MIXED = Symbol('figma.mixed')

type Rgba = { r: number; g: number; b: number; a: number }

interface IFakeNode {
  id: string
  name: string
  type: string
  removed: false
  parent: IFakeNode | null
  children?: IFakeNode[]
  [property: string]: unknown
}

interface INodeSpec {
  id: string
  name: string
  type: string
  children?: INodeSpec[]
  [property: string]: unknown
}

const alias = (id: string) => ({ type: 'VARIABLE_ALIAS', id })

const at = (x: number, y: number): number[][] => [
  [1, 0, x],
  [0, 1, y],
]

// A PNG whose header names the given size; the stand-in plugin reads it back as the plugin does.
export const pngOf = (width: number, height: number): Uint8Array => {
  const bytes = Uint8Array.from(PNG_BYTES)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)

  return bytes
}

const CREAM: Rgba = { r: 1, g: 0.9960784316062927, b: 0.9725490212440491, a: 1 }
const INK_40: Rgba = { r: 0.12156862765550613, g: 0.10588235408067703, b: 0.08627451211214066, a: 0.4000000059604645 }

const COLLECTIONS = [
  { id: 'C:primitives', name: 'Primitives', defaultModeId: 'm:value', modes: [{ modeId: 'm:value', name: 'Value' }] },
  {
    id: 'C:color',
    name: 'Color',
    defaultModeId: 'm:light',
    modes: [
      { modeId: 'm:light', name: 'Light' },
      { modeId: 'm:dark', name: 'Dark' },
    ],
  },
  { id: 'C:spacing', name: 'Spacing', defaultModeId: 'm:space', modes: [{ modeId: 'm:space', name: 'Value' }] },
]

const variable = (
  id: string,
  name: string,
  variableCollectionId: string,
  resolvedType: string,
  valuesByMode: Record<string, unknown>,
  more: { web?: string; scopes?: string[]; description?: string } = {}
) => ({
  id,
  name,
  variableCollectionId,
  resolvedType,
  valuesByMode,
  codeSyntax: more.web === undefined ? {} : { WEB: more.web },
  scopes: more.scopes ?? [],
  description: more.description ?? '',
})

const VARIABLES = [
  variable('V:cream', 'cream/50', 'C:primitives', 'COLOR', { 'm:value': CREAM }),
  variable('V:ink40', 'ink/900-40', 'C:primitives', 'COLOR', { 'm:value': INK_40 }),
  variable(
    'V:surface',
    'surface/100',
    'C:color',
    'COLOR',
    { 'm:light': alias('V:cream'), 'm:dark': { r: 0, g: 0, b: 0, a: 1 } },
    { web: 'var(--surface-100)', scopes: ['FRAME_FILL', 'SHAPE_FILL'] }
  ),
  variable(
    'V:raised',
    'surface/raised',
    'C:color',
    'COLOR',
    { 'm:light': alias('V:surface'), 'm:dark': alias('V:surface') },
    { web: 'var(--surface-raised)' }
  ),
  variable('V:scrim', 'scrim', 'C:color', 'COLOR', { 'm:light': alias('V:ink40'), 'm:dark': alias('V:gone') }),
  variable('V:space4', 'space/4', 'C:spacing', 'FLOAT', { 'm:space': 16 }, { web: 'var(--space-4)', scopes: ['GAP'] }),
  variable(
    'V:tilt',
    'tilt/1',
    'C:spacing',
    'FLOAT',
    { 'm:space': -1.2000000476837158 },
    { description: 'CSS degrees; in Figma set rotation to the negative.' }
  ),
]

const TEXT_STYLES = [
  {
    id: 'S:heading',
    name: 'Heading/1',
    description: '',
    fontName: { family: 'Bricolage Grotesque 14pt', style: 'SemiBold' },
    fontSize: 44,
    lineHeight: { unit: 'PIXELS', value: 52 },
    letterSpacing: { unit: 'PERCENT', value: -2 },
    textCase: 'ORIGINAL',
    textDecoration: 'NONE',
  },
  {
    id: 'S:body',
    name: 'Body/Default',
    description: 'Running text.',
    fontName: { family: 'Figtree', style: 'Regular', variationSettings: { wght: 400 } },
    fontSize: 16,
    lineHeight: { unit: 'PERCENT', value: 150 },
    letterSpacing: { unit: 'PIXELS', value: 0.20000000298023224 },
    textCase: 'ORIGINAL',
    textDecoration: 'UNDERLINE',
  },
  {
    id: 'S:eyebrow',
    name: 'Eyebrow',
    description: '',
    fontName: { family: 'JetBrains Mono', style: 'SemiBold' },
    fontSize: 12,
    lineHeight: { unit: 'AUTO' },
    letterSpacing: { unit: 'PERCENT', value: 8 },
    textCase: 'UPPER',
    textDecoration: 'NONE',
  },
]

const SHADOW = {
  type: 'DROP_SHADOW',
  visible: true,
  color: INK_40,
  offset: { x: 0, y: 4 },
  radius: 12,
  spread: 0,
  blendMode: 'NORMAL',
}

const HIDDEN_BLUR = { type: 'LAYER_BLUR', visible: false, radius: 8 }

const EFFECT_STYLES = [{ id: 'S:shadow', name: 'Card shadow', description: '', effects: [SHADOW, HIDDEN_BLUR] }]

const GRADIENT = {
  type: 'GRADIENT_LINEAR',
  visible: true,
  opacity: 1,
  blendMode: 'NORMAL',
  gradientTransform: [
    [1, 0, 0],
    [0, 1, 0],
  ],
  gradientStops: [
    { position: 0, color: { r: 1, g: 0.8117647171020508, b: 0.29019609093666077, a: 1 } },
    { position: 1, color: { ...CREAM, a: 0 } },
  ],
}

const solid = (color: Omit<Rgba, 'a'>, more: Record<string, unknown> = {}) => ({
  type: 'SOLID',
  visible: true,
  opacity: 1,
  blendMode: 'NORMAL',
  color,
  boundVariables: {},
  ...more,
})

const INK = { r: 0.12156862765550613, g: 0.10588235408067703, b: 0.08627451211214066 }

const SURFACE_FILL = solid(
  { r: 1, g: 0.9960784316062927, b: 0.9725490212440491 },
  { boundVariables: { color: alias('V:surface') } }
)

const PAINT_STYLES = [{ id: 'S:brand', name: 'Brand gradient', description: '', paints: [GRADIENT, SURFACE_FILL] }]

const textNode = (spec: { id: string; name: string; [property: string]: unknown }): INodeSpec => ({
  type: 'TEXT',
  rotation: 0,
  visible: true,
  opacity: 1,
  effects: [],
  strokes: [],
  strokeWeight: 1,
  boundVariables: {},
  layoutPositioning: 'AUTO',
  layoutSizingHorizontal: 'FILL',
  layoutSizingVertical: 'HUG',
  fills: [solid(INK)],
  ...spec,
})

// Figma's components: a set of button variants and a lone icon an instance swaps in.
const COMPONENTS: INodeSpec = {
  id: '1:2',
  name: 'Components',
  type: 'PAGE',
  children: [
    {
      id: '2:1',
      name: 'Button',
      type: 'COMPONENT_SET',
      children: [{ id: '2:2', name: 'Size=Large, State=Default', type: 'COMPONENT' }],
    },
    { id: '2:3', name: 'Icon/Arrow', type: 'COMPONENT' },
  ],
}

const SCREEN: INodeSpec = {
  id: '3:1',
  name: 'Sign in · Desktop',
  type: 'FRAME',
  absoluteTransform: at(100, 200),
  width: 400,
  height: 300.4,
  rotation: 0,
  visible: true,
  opacity: 1,
  fills: [SURFACE_FILL],
  strokes: [],
  strokeWeight: 1,
  effects: [SHADOW],
  cornerRadius: 12,
  layoutMode: 'VERTICAL',
  itemSpacing: 16,
  paddingTop: 24,
  paddingRight: 32,
  paddingBottom: 24,
  paddingLeft: 32,
  primaryAxisAlignItems: 'MIN',
  counterAxisAlignItems: 'CENTER',
  layoutWrap: 'NO_WRAP',
  counterAxisSpacing: null,
  layoutSizingHorizontal: 'FIXED',
  layoutSizingVertical: 'HUG',
  layoutPositioning: 'AUTO',
  boundVariables: { itemSpacing: alias('V:space4'), fills: [alias('V:surface')] },
  exportAsync: () => Promise.resolve(pngOf(400, 300)),
  children: [
    textNode({
      id: '3:2',
      name: 'Title',
      absoluteTransform: at(132, 224),
      width: 336,
      height: 52,
      characters: 'Welcome back',
      textStyleId: 'S:heading',
      fontName: { family: 'Bricolage Grotesque 14pt', style: 'SemiBold' },
      fontSize: 44,
    }),
    textNode({
      id: '3:3',
      name: 'Terms',
      absoluteTransform: at(132, 292),
      width: 336,
      height: 24,
      characters: 'Read the terms',
      textStyleId: MIXED,
      fontName: MIXED,
      fontSize: MIXED,
      fills: MIXED,
    }),
    {
      id: '3:4',
      name: 'Primary button',
      type: 'INSTANCE',
      absoluteTransform: at(200, 332),
      width: 200,
      height: 48,
      rotation: 0,
      visible: true,
      opacity: 0.5,
      fills: [solid(INK)],
      strokes: [solid(INK)],
      strokeWeight: MIXED,
      strokeTopWeight: 1,
      strokeRightWeight: 0,
      strokeBottomWeight: 2,
      strokeLeftWeight: 0,
      effects: [],
      cornerRadius: 0,
      layoutMode: 'HORIZONTAL',
      itemSpacing: 8,
      paddingTop: 12,
      paddingRight: 24,
      paddingBottom: 12,
      paddingLeft: 24,
      primaryAxisAlignItems: 'CENTER',
      counterAxisAlignItems: 'CENTER',
      layoutWrap: 'WRAP',
      counterAxisSpacing: 4,
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'FIXED',
      layoutPositioning: 'AUTO',
      boundVariables: {},
      componentProperties: {
        Size: { type: 'VARIANT', value: 'Large' },
        'Label#12:0': { type: 'TEXT', value: 'Sign in' },
        'Show icon#12:1': { type: 'BOOLEAN', value: true },
        'Icon#12:2': { type: 'INSTANCE_SWAP', value: '2:3', preferredValues: [] },
      },
      mainComponentId: '2:2',
      children: [
        textNode({
          id: 'I3:4;2:5',
          name: 'Label',
          absoluteTransform: at(224, 344),
          width: 60,
          height: 24,
          characters: 'Sign in',
          textStyleId: 'S:body',
          fontName: { family: 'Figtree', style: 'Regular' },
          fontSize: 16,
          layoutSizingHorizontal: 'HUG',
        }),
      ],
    },
    {
      id: '3:6',
      name: 'Glow',
      type: 'RECTANGLE',
      absoluteTransform: at(80, 180),
      width: 40.6,
      height: 40.4,
      rotation: -1.2000000476837158,
      visible: false,
      opacity: 1,
      fills: [GRADIENT, solid(INK, { visible: false })],
      strokes: [],
      strokeWeight: 1,
      effects: [SHADOW, HIDDEN_BLUR],
      cornerRadius: MIXED,
      topLeftRadius: 4,
      topRightRadius: 4,
      bottomRightRadius: 0,
      bottomLeftRadius: 0,
      layoutSizingHorizontal: 'FIXED',
      layoutSizingVertical: 'FIXED',
      layoutPositioning: 'ABSOLUTE',
      boundVariables: { rotation: alias('V:tilt') },
      exportAsync: () => Promise.reject(new Error('Export failed: the node has nothing visible to render')),
    },
    textNode({
      id: '3:7',
      name: 'Footnote',
      absoluteTransform: at(132, 400),
      width: 336,
      height: 16,
      characters: 'No account yet?',
      textStyleId: '',
      fontName: { family: 'Inter', style: 'Regular' },
      fontSize: 13,
    }),
  ],
}

// The Plugin API members the design scripts and the plugin's export command use, over the document above and any
// screens a test adds to its page.
export const figmaDocument = (extraScreens: INodeSpec[] = []) => {
  const nodes = new Map<string, IFakeNode>()
  const loadedPages = new Set<string>()

  const build = (spec: INodeSpec, parent: IFakeNode | null): IFakeNode => {
    const { children, id, name, type, ...properties } = spec
    const node: IFakeNode = { ...properties, id, name, type, removed: false, parent }

    if (children !== undefined) {
      node.children = children.map((child) => build(child, node))
    }

    if (node.type === 'PAGE') {
      node.loadAsync = () => {
        loadedPages.add(node.id)

        return Promise.resolve()
      }
    }

    if (node.type === 'INSTANCE') {
      node.getMainComponentAsync = () => Promise.resolve(nodes.get(String(node.mainComponentId)) ?? null)
    }

    nodes.set(node.id, node)

    return node
  }

  const screens: INodeSpec = { id: '1:1', name: 'Screens', type: 'PAGE', children: [SCREEN, ...extraScreens] }
  const root = build({ id: '0:0', name: 'Document', type: 'DOCUMENT', children: [screens, COMPONENTS] }, null)

  const byId = <TItem extends { id: string }>(items: TItem[], id: string): TItem | null =>
    items.find((item) => item.id === id) ?? null

  const figma = {
    mixed: MIXED,
    root,
    getNodeByIdAsync: (id: string) => Promise.resolve(nodes.get(id) ?? null),
    getStyleByIdAsync: (id: string) => Promise.resolve(byId([...TEXT_STYLES, ...EFFECT_STYLES, ...PAINT_STYLES], id)),
    loadAllPagesAsync: () => {
      for (const page of root.children ?? []) {
        loadedPages.add(page.id)
      }

      return Promise.resolve()
    },
    getLocalTextStylesAsync: () => Promise.resolve(TEXT_STYLES),
    getLocalEffectStylesAsync: () => Promise.resolve(EFFECT_STYLES),
    getLocalPaintStylesAsync: () => Promise.resolve(PAINT_STYLES),
    variables: {
      getLocalVariableCollectionsAsync: () =>
        Promise.resolve(
          COLLECTIONS.map((collection) => ({
            ...collection,
            variableIds: VARIABLES.filter((item) => item.variableCollectionId === collection.id).map((item) => item.id),
          }))
        ),
      getVariableByIdAsync: (id: string) => Promise.resolve(byId(VARIABLES, id)),
      getVariableCollectionByIdAsync: (id: string) => Promise.resolve(byId(COLLECTIONS, id)),
    },
  }

  return { figma, loadedPages }
}

export type FakeFigma = ReturnType<typeof figmaDocument>['figma']
