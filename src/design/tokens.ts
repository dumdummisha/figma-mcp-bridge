import { z } from 'zod'

import {
  bindingNames,
  designNumber,
  EffectSchema,
  type FormattedEffect,
  type FormattedPaint,
  formatEffects,
  formatPaints,
  hexOf,
  PaintSchema,
  RgbaSchema,
  RgbSchema,
  VariableAliasSchema,
} from './values.js'

// Reads the local variable collections with the variables each holds and their values in that collection, every
// variable an alias leads to (a library's included) with its own collection, and the local text, effect and paint
// styles. An extended collection holds its parent's variables too, and its values (inherited or overridden) are read in
// its own context with valuesByModeForCollectionAsync; when the installed Figma or the plan cannot, the collection is
// recorded as refused with the reason. Aliases are found anywhere in a value (a composed color nests them). The queue is
// first in, first out, so variables only an alias leads to come after the local ones. It only reads, and it calls the
// Async getters in loops, never inside a callback Figma calls; under dynamic page loading only they work (figma-bridge
// skill, Pages and Fonts).
export const DESIGN_TOKENS_SCRIPT = `
const collections = []
const knownCollections = new Set()
const variables = {}
const handles = new Map()
const pending = []
const queueAliases = (value) => {
  if (Array.isArray(value)) {
    value.forEach(queueAliases)
  } else if (value !== null && typeof value === 'object') {
    if (value.type === 'VARIABLE_ALIAS' && typeof value.id === 'string') {
      pending.push(value.id)
    } else {
      Object.values(value).forEach(queueAliases)
    }
  }
}
const recordCollection = async (collection, local) => {
  knownCollections.add(collection.id)
  const record = {
    id: collection.id,
    name: collection.name,
    local,
    defaultModeId: collection.defaultModeId,
    modes: collection.modes.map((mode) => ({ id: mode.modeId, name: mode.name })),
    variableIds: collection.variableIds,
  }
  if (collection.isExtension === true) {
    const parent = await figma.variables.getVariableCollectionByIdAsync(collection.parentVariableCollectionId)
    record.extends = parent === null ? null : parent.name
  }
  collections.push(record)
  return record
}
const readVariable = async (id) => {
  if (handles.has(id)) {
    return handles.get(id)
  }
  const variable = await figma.variables.getVariableByIdAsync(id)
  handles.set(id, variable)
  if (variable === null) {
    return null
  }
  variables[id] = {
    id: variable.id,
    name: variable.name,
    type: variable.resolvedType,
    collectionId: variable.variableCollectionId,
    web: variable.codeSyntax.WEB,
    scopes: variable.scopes,
    description: variable.description,
    valuesByMode: variable.valuesByMode,
  }
  queueAliases(variable.valuesByMode)
  if (!knownCollections.has(variable.variableCollectionId)) {
    knownCollections.add(variable.variableCollectionId)
    const collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId)
    if (collection !== null) {
      await recordCollection(collection, false)
    }
  }
  return variable
}
const textStyles = (await figma.getLocalTextStylesAsync()).map((style) => ({
  name: style.name,
  description: style.description,
  fontName: style.fontName,
  fontSize: style.fontSize,
  lineHeight: style.lineHeight,
  letterSpacing: style.letterSpacing,
  textCase: style.textCase,
  textDecoration: style.textDecoration,
  boundVariables: style.boundVariables,
}))
const effectStyles = (await figma.getLocalEffectStylesAsync()).map((style) => ({
  name: style.name,
  description: style.description,
  effects: style.effects,
}))
const paintStyles = (await figma.getLocalPaintStylesAsync()).map((style) => ({
  name: style.name,
  description: style.description,
  paints: style.paints,
}))
queueAliases([textStyles, effectStyles, paintStyles])
const locals = []
for (const collection of await figma.variables.getLocalVariableCollectionsAsync()) {
  locals.push([collection, await recordCollection(collection, true)])
}
for (const [collection, record] of locals) {
  const members = {}
  try {
    for (const id of collection.variableIds) {
      const variable = await readVariable(id)
      if (variable === null) {
        continue
      }
      if (collection.isExtension !== true) {
        members[id] = variable.valuesByMode
      } else if (typeof variable.valuesByModeForCollectionAsync !== 'function') {
        throw new Error('this version of Figma cannot read the values of an extended collection')
      } else {
        members[id] = await variable.valuesByModeForCollectionAsync(collection)
        queueAliases(members[id])
      }
    }
    record.members = members
  } catch (error) {
    record.refused = error instanceof Error ? error.message : String(error)
  }
}
while (pending.length > 0) {
  await readVariable(pending.shift())
}
return { collections, variables, textStyles, effectStyles, paintStyles }
`

// How the tool resolves an alias, which the result states too: there is no layer to read modes from.
export const ALIAS_RESOLUTION =
  'An alias is resolved in the mode being read for the collection it is read in; every other collection on its ' +
  'chain is read in its default mode unless the chain already chose one. A layer that sets other modes can ' +
  'resolve differently.'

// The motion easings the installed Plugin API types list (MotionEasing).
const EASING_TYPES = [
  'EASE_IN',
  'EASE_OUT',
  'EASE_IN_AND_OUT',
  'LINEAR',
  'EASE_IN_BACK',
  'EASE_OUT_BACK',
  'EASE_IN_AND_OUT_BACK',
  'CUSTOM_CUBIC_BEZIER',
  'GENTLE',
  'QUICK',
  'BOUNCY',
  'SLOW',
  'CUSTOM_SPRING',
  'HOLD',
] as const

const EasingSchema = z.object({
  type: z.enum(EASING_TYPES),
  easingFunctionCubicBezier: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() }).optional(),
  easingFunctionSpring: z.object({ bounce: z.number() }).optional(),
})

// A color with a separate opacity, at least one of them an alias (VariableComposedColor).
const ComposedColorSchema = z.object({
  color: z.union([VariableAliasSchema, RgbaSchema, RgbSchema]),
  opacity: z.union([VariableAliasSchema, z.number()]),
})

// Every value the installed Plugin API types list for a variable (VariableValue). The alias comes first, since an
// easing is also an object with a `type`.
const VariableValueSchema = z.union([
  VariableAliasSchema,
  ComposedColorSchema,
  RgbaSchema,
  RgbSchema,
  EasingSchema,
  z.number(),
  z.string(),
  z.boolean(),
])

// Values stay unparsed until the server reads them one by one, so one value this tool cannot read fails only its own
// variable.
const ValuesByModeSchema = z.record(z.string(), z.unknown())

const VariableSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  collectionId: z.string(),
  web: z.string().optional(),
  scopes: z.array(z.string()),
  description: z.string(),
  valuesByMode: ValuesByModeSchema,
})

const CollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  local: z.boolean(),
  defaultModeId: z.string(),
  modes: z.array(z.object({ id: z.string(), name: z.string() })),
  variableIds: z.array(z.string()),
  // Set on an extended collection: its parent's name, or null when Figma does not return the parent.
  extends: z.string().nullable().optional(),
  // A local collection's variables with their values in its own context.
  members: z.record(z.string(), ValuesByModeSchema).optional(),
  refused: z.string().optional(),
})

const NumberWithUnitSchema = z.object({ value: z.number(), unit: z.enum(['PIXELS', 'PERCENT']) })

const TextStyleSchema = z.object({
  name: z.string(),
  description: z.string(),
  fontName: z.object({ family: z.string(), style: z.string() }),
  fontSize: z.number(),
  lineHeight: z.union([NumberWithUnitSchema, z.object({ unit: z.literal('AUTO') })]),
  letterSpacing: NumberWithUnitSchema,
  textCase: z.string(),
  textDecoration: z.string(),
  boundVariables: z.record(z.string(), VariableAliasSchema).optional(),
})

export const TokensReplySchema = z.object({
  collections: z.array(CollectionSchema),
  variables: z.record(z.string(), VariableSchema),
  textStyles: z.array(TextStyleSchema),
  effectStyles: z.array(z.object({ name: z.string(), description: z.string(), effects: z.array(EffectSchema) })),
  paintStyles: z.array(z.object({ name: z.string(), description: z.string(), paints: z.array(PaintSchema) })),
})

type TokensReply = z.infer<typeof TokensReplySchema>
type Variable = z.infer<typeof VariableSchema>
type Collection = z.infer<typeof CollectionSchema>
type VariableValue = z.infer<typeof VariableValueSchema>
type Easing = z.infer<typeof EasingSchema>

type FormattedEasing = { easing: string; bezier?: number[]; bounce?: number }

type RawToken = string | number | boolean | FormattedEasing

// What a value comes to at the end of its chain: a raw value, or a composed color's color and opacity, each resolved.
// A composed color resolves to its color and its opacity percentage. Its color can alias another composed color, which
// resolves the same way, so the structure nests; the Plugin API defines no rule for combining two opacities, so the
// nested opacities are kept as they are rather than multiplied.
type ResolvedComposed = { color: string | ResolvedComposed; opacity: number }

type ResolvedToken = RawToken | ResolvedComposed

type Resolution = { resolved: ResolvedToken } | { unresolved: string }

// An alias names the variable it points to and that variable's collection (null when Figma does not return the
// collection), with the value at the end of the chain or the reason there is none. An alias Figma cannot follow at all
// keeps the id it names.
type AliasToken =
  ({ alias: string; collection: string | null } & Resolution) | { alias: null; id: string; unresolved: string }

type TokenValue = RawToken | AliasToken | { color: string | AliasToken; opacity: number | AliasToken }

type NumberWithUnit = z.infer<typeof NumberWithUnitSchema>

type VariableToken = {
  name: string
  type: string
  web?: string
  scopes: string[]
  description?: string
} & ({ values: Record<string, TokenValue> } | { unsupported: string })

export interface IDesignTokens {
  aliasResolution: string
  collections: {
    name: string
    modes: string[]
    extends?: string | null
    refused?: string
    variables: VariableToken[]
  }[]
  textStyles: {
    name: string
    description?: string
    family: string
    style: string
    size: number
    lineHeight: NumberWithUnit | { unit: 'AUTO' }
    letterSpacing: NumberWithUnit
    textCase: string
    textDecoration: string
    variables?: Record<string, string | null>
  }[]
  effectStyles: { name: string; description?: string; effects: FormattedEffect[] }[]
  paintStyles: { name: string; description?: string; paints: FormattedPaint[] }[]
}

// A collection id mapped to the mode an alias chain reads it in.
type Modes = ReadonlyMap<string, string>

const described = (description: string): { description?: string } => (description === '' ? {} : { description })

const formatEasing = (easing: Easing): FormattedEasing => {
  const bezier = easing.easingFunctionCubicBezier
  const spring = easing.easingFunctionSpring

  return {
    easing: easing.type,
    ...(bezier === undefined ? {} : { bezier: [bezier.x1, bezier.y1, bezier.x2, bezier.y2].map(designNumber) }),
    ...(spring === undefined ? {} : { bounce: designNumber(spring.bounce) }),
  }
}

const isAlias = (value: VariableValue): value is z.infer<typeof VariableAliasSchema> =>
  typeof value === 'object' && 'type' in value && value.type === 'VARIABLE_ALIAS'

const isComposed = (value: VariableValue): value is z.infer<typeof ComposedColorSchema> =>
  typeof value === 'object' && 'opacity' in value && !('r' in value)

type RawValue = Exclude<VariableValue, z.infer<typeof VariableAliasSchema> | z.infer<typeof ComposedColorSchema>>

const rawToken = (value: RawValue): RawToken => {
  if (typeof value === 'number') {
    return designNumber(value)
  }

  if (typeof value !== 'object') {
    return value
  }

  if ('r' in value) {
    return hexOf(value, 'a' in value ? value.a : 1)
  }

  return formatEasing(value)
}

const parseValue = (value: unknown): { value: VariableValue } | { error: string } => {
  const parsed = VariableValueSchema.safeParse(value)

  return parsed.success
    ? { value: parsed.data }
    : { error: `${JSON.stringify(value)} is not a variable value this tool reads` }
}

const withUnit = (value: NumberWithUnit): NumberWithUnit => ({ value: designNumber(value.value), unit: value.unit })

// Turns the script's reply into the tokens a stylesheet is generated from: each local collection's variables with their
// value per mode as the designer wrote it, an alias followed through its chain to its value, and the local styles.
export const designTokens = (reply: TokensReply): IDesignTokens => {
  const variables = new Map(Object.entries(reply.variables))
  const collections = new Map(reply.collections.map((collection) => [collection.id, collection]))

  const variableName = (id: string): string | null => variables.get(id)?.name ?? null

  // The script leaves out a collection Figma does not return, such as one of a library the file no longer reaches.
  const collectionName = (variable: Variable): string | null => collections.get(variable.collectionId)?.name ?? null

  // The collection a variable is read in on a chain: an extended collection already on the chain that holds the
  // variable, so its overrides apply, or else the variable's own collection with the variable's own values.
  const contextOf = (
    variable: Variable,
    modes: Modes
  ): { collection: Collection; values: Record<string, unknown> } | null => {
    for (const id of modes.keys()) {
      const collection = collections.get(id)
      const values = collection?.members?.[variable.id]

      if (collection !== undefined && values !== undefined) {
        return { collection, values }
      }
    }

    const own = collections.get(variable.collectionId)

    return own === undefined ? null : { collection: own, values: own.members?.[variable.id] ?? variable.valuesByMode }
  }

  const resolveVariable = (variable: Variable, modes: Modes, chain: string[]): Resolution => {
    const context = contextOf(variable, modes)

    if (context === null) {
      return { unresolved: `the collection of ${variable.name} is not available in this file` }
    }

    const { collection, values } = context
    const modeId = modes.get(collection.id) ?? collection.defaultModeId
    const next = modes.has(collection.id) ? modes : new Map([...modes, [collection.id, modeId]])
    const value = values[modeId]

    if (value === undefined) {
      const mode = collection.modes.find((item) => item.id === modeId)?.name ?? modeId

      return { unresolved: `${variable.name} has no value in mode ${mode} of ${collection.name}` }
    }

    const parsed = parseValue(value)

    return 'error' in parsed
      ? { unresolved: `${variable.name} has a value this tool does not read: ${parsed.error}` }
      : resolveValue(parsed.value, variable, next, chain)
  }

  const resolveAlias = (id: string, owner: Variable, modes: Modes, chain: string[]): Resolution => {
    const target = variables.get(id)

    if (target === undefined) {
      return { unresolved: `${id} is not available in this file` }
    }

    if (chain.includes(id)) {
      return { unresolved: `the aliases of ${owner.name} form a cycle` }
    }

    return resolveVariable(target, modes, [...chain, id])
  }

  const resolveValue = (value: VariableValue, owner: Variable, modes: Modes, chain: string[]): Resolution => {
    if (isAlias(value)) {
      return resolveAlias(value.id, owner, modes, chain)
    }

    if (!isComposed(value)) {
      return { resolved: rawToken(value) }
    }

    const color = isAlias(value.color)
      ? resolveAlias(value.color.id, owner, modes, chain)
      : { resolved: rawToken(value.color) }
    const opacity = isAlias(value.opacity)
      ? resolveAlias(value.opacity.id, owner, modes, chain)
      : { resolved: designNumber(value.opacity) }

    if ('unresolved' in color) {
      return color
    }

    if ('unresolved' in opacity) {
      return opacity
    }

    const part = color.resolved

    if (typeof part !== 'string' && !(typeof part === 'object' && 'opacity' in part)) {
      return {
        unresolved: `the color part of the composed color of ${owner.name} resolves to ${JSON.stringify(part)}, not a color`,
      }
    }

    if (typeof opacity.resolved !== 'number') {
      return {
        unresolved:
          `the opacity part of the composed color of ${owner.name} resolves to ${JSON.stringify(opacity.resolved)}, ` +
          'not a number',
      }
    }

    return { resolved: { color: part, opacity: opacity.resolved } }
  }

  const aliasToken = (id: string, owner: Variable, modes: Modes, chain: string[]): AliasToken => {
    const target = variables.get(id)

    if (target === undefined) {
      return { alias: null, id, unresolved: `${id} is not available in this file` }
    }

    return { alias: target.name, collection: collectionName(target), ...resolveAlias(id, owner, modes, chain) }
  }

  // The value as the designer wrote it: an alias as the variable it names, a composed color as its two parts.
  const writtenToken = (value: VariableValue, owner: Variable, modes: Modes): TokenValue => {
    if (isAlias(value)) {
      return aliasToken(value.id, owner, modes, [owner.id])
    }

    if (!isComposed(value)) {
      return rawToken(value)
    }

    return {
      color: isAlias(value.color)
        ? aliasToken(value.color.id, owner, modes, [owner.id])
        : hexOf(value.color, 'a' in value.color ? value.color.a : 1),
      opacity: isAlias(value.opacity)
        ? aliasToken(value.opacity.id, owner, modes, [owner.id])
        : designNumber(value.opacity),
    }
  }

  const variableToken = (
    variable: Variable,
    collection: Collection,
    values: Record<string, unknown>
  ): VariableToken => {
    const token = {
      name: variable.name,
      type: variable.type,
      ...(variable.web === undefined ? {} : { web: variable.web }),
      scopes: variable.scopes,
      ...described(variable.description),
    }

    const entries: [string, TokenValue][] = []

    for (const mode of collection.modes) {
      const value = values[mode.id]

      if (value === undefined) {
        continue
      }

      const parsed = parseValue(value)

      if ('error' in parsed) {
        return { ...token, unsupported: `mode ${mode.name}: ${parsed.error}` }
      }

      entries.push([mode.name, writtenToken(parsed.value, variable, new Map([[collection.id, mode.id]]))])
    }

    return { ...token, values: Object.fromEntries(entries) }
  }

  const collectionTokens = (collection: Collection): IDesignTokens['collections'][number] => ({
    name: collection.name,
    modes: collection.modes.map((mode) => mode.name),
    ...(collection.extends === undefined ? {} : { extends: collection.extends }),
    ...(collection.refused === undefined ? {} : { refused: collection.refused }),
    variables: collection.variableIds.flatMap((id) => {
      const variable = variables.get(id)
      const values = collection.members?.[id]

      return variable === undefined || values === undefined ? [] : [variableToken(variable, collection, values)]
    }),
  })

  return {
    aliasResolution: ALIAS_RESOLUTION,
    collections: reply.collections.filter((collection) => collection.local).map(collectionTokens),
    textStyles: reply.textStyles.map((style) => {
      const bound = bindingNames(style.boundVariables, variableName)

      return {
        name: style.name,
        ...described(style.description),
        family: style.fontName.family,
        style: style.fontName.style,
        size: designNumber(style.fontSize),
        lineHeight: style.lineHeight.unit === 'AUTO' ? { unit: 'AUTO' } : withUnit(style.lineHeight),
        letterSpacing: withUnit(style.letterSpacing),
        textCase: style.textCase,
        textDecoration: style.textDecoration,
        ...(Object.keys(bound).length === 0 ? {} : { variables: bound }),
      }
    }),
    effectStyles: reply.effectStyles.map((style) => ({
      name: style.name,
      ...described(style.description),
      effects: formatEffects(style.effects, variableName),
    })),
    paintStyles: reply.paintStyles.map((style) => ({
      name: style.name,
      ...described(style.description),
      paints: formatPaints(style.paints, variableName),
    })),
  }
}
