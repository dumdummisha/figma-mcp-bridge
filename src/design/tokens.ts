import { z } from 'zod'

import {
  designNumber,
  EffectSchema,
  type FormattedEffect,
  type FormattedPaint,
  formatEffects,
  formatPaints,
  hexOf,
  PaintSchema,
  VariableAliasSchema,
} from './values.js'

// Reads the file's local variables, every variable an alias leads to (a library's included), and the local text,
// effect and paint styles. The queue is first in, first out, so the local variables come in their collections' order,
// the order the designer gave them, before any variable only an alias leads to. It only reads, and it calls the variable getters in a loop, never inside a callback Figma
// calls. Under dynamic page loading only the Async getters work (figma-bridge skill, Pages and Fonts).
export const DESIGN_TOKENS_SCRIPT = `
const collections = []
const collectionIds = new Set()
const variables = []
const pending = []
const seen = new Set()
const addCollection = (collection, local) => {
  collectionIds.add(collection.id)
  collections.push({
    id: collection.id,
    name: collection.name,
    local,
    defaultModeId: collection.defaultModeId,
    modes: collection.modes.map((mode) => ({ id: mode.modeId, name: mode.name })),
  })
}
for (const collection of await figma.variables.getLocalVariableCollectionsAsync()) {
  addCollection(collection, true)
  pending.push(...collection.variableIds)
}
const boundColors = (paints) => paints.flatMap((paint) => (paint.boundVariables?.color ? [paint.boundVariables.color.id] : []))
const textStyles = (await figma.getLocalTextStylesAsync()).map((style) => ({
  name: style.name,
  description: style.description,
  fontName: style.fontName,
  fontSize: style.fontSize,
  lineHeight: style.lineHeight,
  letterSpacing: style.letterSpacing,
  textCase: style.textCase,
  textDecoration: style.textDecoration,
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
for (const style of paintStyles) {
  pending.push(...boundColors(style.paints))
}
while (pending.length > 0) {
  const id = pending.shift()
  if (seen.has(id)) {
    continue
  }
  seen.add(id)
  const variable = await figma.variables.getVariableByIdAsync(id)
  if (variable === null) {
    continue
  }
  if (!collectionIds.has(variable.variableCollectionId)) {
    const collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId)
    if (collection !== null) {
      addCollection(collection, false)
    }
  }
  variables.push({
    id: variable.id,
    name: variable.name,
    type: variable.resolvedType,
    collectionId: variable.variableCollectionId,
    web: variable.codeSyntax.WEB,
    scopes: variable.scopes,
    description: variable.description,
    valuesByMode: variable.valuesByMode,
  })
  for (const value of Object.values(variable.valuesByMode)) {
    if (value !== null && typeof value === 'object' && value.type === 'VARIABLE_ALIAS') {
      pending.push(value.id)
    }
  }
}
return { collections, variables, textStyles, effectStyles, paintStyles }
`

const ValueSchema = z.union([
  VariableAliasSchema,
  z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number() }),
  z.number(),
  z.string(),
  z.boolean(),
])

const VariableSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  collectionId: z.string(),
  web: z.string().optional(),
  scopes: z.array(z.string()),
  description: z.string(),
  valuesByMode: z.record(z.string(), ValueSchema),
})

const CollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  local: z.boolean(),
  defaultModeId: z.string(),
  modes: z.array(z.object({ id: z.string(), name: z.string() })),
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
})

export const TokensReplySchema = z.object({
  collections: z.array(CollectionSchema),
  variables: z.array(VariableSchema),
  textStyles: z.array(TextStyleSchema),
  effectStyles: z.array(z.object({ name: z.string(), description: z.string(), effects: z.array(EffectSchema) })),
  paintStyles: z.array(z.object({ name: z.string(), description: z.string(), paints: z.array(PaintSchema) })),
})

type TokensReply = z.infer<typeof TokensReplySchema>
type Variable = z.infer<typeof VariableSchema>
type Collection = z.infer<typeof CollectionSchema>
type RawValue = z.infer<typeof ValueSchema>

type RawToken = string | number | boolean

// An alias names the variable it points to and its collection (null when Figma does not return the collection), with
// the raw value at the end of the chain, or the reason there is none.
type AliasValue =
  | { alias: string; collection: string | null; resolved: RawToken }
  | { alias: string; collection: string | null; unresolved: string }

type TokenValue = RawToken | AliasValue | { alias: null; id: string; unresolved: string }

type NumberWithUnit = z.infer<typeof NumberWithUnitSchema>

export interface IDesignTokens {
  collections: {
    name: string
    modes: string[]
    variables: {
      name: string
      type: string
      web?: string
      scopes: string[]
      description?: string
      values: Record<string, TokenValue>
    }[]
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
  }[]
  effectStyles: { name: string; description?: string; effects: FormattedEffect[] }[]
  paintStyles: { name: string; description?: string; paints: FormattedPaint[] }[]
}

const described = (description: string): { description?: string } => (description === '' ? {} : { description })

const rawToken = (value: Exclude<RawValue, { type: 'VARIABLE_ALIAS' }>): RawToken => {
  if (typeof value === 'number') {
    return designNumber(value)
  }

  return typeof value === 'object' ? hexOf(value, value.a) : value
}

const withUnit = (value: NumberWithUnit): NumberWithUnit => ({ value: designNumber(value.value), unit: value.unit })

// Turns the script's reply into the tokens a stylesheet is generated from: each local variable's value per mode as the
// designer wrote it, an alias followed through its chain to a raw value, and the local styles.
export const designTokens = (reply: TokensReply): IDesignTokens => {
  const variables = new Map(reply.variables.map((variable) => [variable.id, variable]))
  const collections = new Map(reply.collections.map((collection) => [collection.id, collection]))

  // The script leaves out a collection Figma does not return, such as one of a library the file no longer reaches.
  const collectionName = (variable: Variable): string | null => collections.get(variable.collectionId)?.name ?? null

  const unresolvedAlias = (target: Variable, reason: string): AliasValue => ({
    alias: target.name,
    collection: collectionName(target),
    unresolved: reason,
  })

  // An alias to a variable of the same collection is read in the same mode; one to another collection in that
  // collection's default mode, which is what a layer shows unless it sets a mode for that collection.
  const resolve = (target: Variable, sourceCollectionId: string, modeId: string, chain: string[]): AliasValue => {
    const collection = collections.get(target.collectionId)

    if (collection === undefined) {
      return unresolvedAlias(target, `the collection of ${target.name} is not available in this file`)
    }

    const mode = target.collectionId === sourceCollectionId ? modeId : collection.defaultModeId
    const value = target.valuesByMode[mode]

    if (value === undefined) {
      return unresolvedAlias(target, `${target.name} has no value in mode ${mode}`)
    }

    if (typeof value !== 'object' || !('type' in value)) {
      return { alias: target.name, collection: collectionName(target), resolved: rawToken(value) }
    }

    const next = variables.get(value.id)

    if (next === undefined) {
      return unresolvedAlias(target, `${target.name} is an alias of ${value.id}, which is not available in this file`)
    }

    if (chain.includes(next.id)) {
      return unresolvedAlias(target, `the aliases of ${target.name} form a cycle`)
    }

    const resolved = resolve(next, target.collectionId, mode, [...chain, next.id])

    return 'resolved' in resolved
      ? { alias: target.name, collection: collectionName(target), resolved: resolved.resolved }
      : { ...resolved, alias: target.name, collection: collectionName(target) }
  }

  const valueOf = (variable: Variable, modeId: string, value: RawValue): TokenValue => {
    if (typeof value !== 'object' || !('type' in value)) {
      return rawToken(value)
    }

    const target = variables.get(value.id)

    if (target === undefined) {
      return { alias: null, id: value.id, unresolved: `${value.id} is not available in this file` }
    }

    return resolve(target, variable.collectionId, modeId, [variable.id, target.id])
  }

  const variableName = (id: string): string | null => variables.get(id)?.name ?? null

  const collectionTokens = (collection: Collection): IDesignTokens['collections'][number] => ({
    name: collection.name,
    modes: collection.modes.map((mode) => mode.name),
    variables: reply.variables
      .filter((variable) => variable.collectionId === collection.id)
      .map((variable) => ({
        name: variable.name,
        type: variable.type,
        ...(variable.web === undefined ? {} : { web: variable.web }),
        scopes: variable.scopes,
        ...described(variable.description),
        values: Object.fromEntries(
          collection.modes.flatMap((mode) => {
            const value = variable.valuesByMode[mode.id]

            return value === undefined ? [] : [[mode.name, valueOf(variable, mode.id, value)]]
          })
        ),
      })),
  })

  return {
    collections: reply.collections.filter((collection) => collection.local).map(collectionTokens),
    textStyles: reply.textStyles.map((style) => ({
      name: style.name,
      ...described(style.description),
      family: style.fontName.family,
      style: style.fontName.style,
      size: designNumber(style.fontSize),
      lineHeight: style.lineHeight.unit === 'AUTO' ? { unit: 'AUTO' } : withUnit(style.lineHeight),
      letterSpacing: withUnit(style.letterSpacing),
      textCase: style.textCase,
      textDecoration: style.textDecoration,
    })),
    effectStyles: reply.effectStyles.map((style) => ({
      name: style.name,
      ...described(style.description),
      effects: formatEffects(style.effects),
    })),
    paintStyles: reply.paintStyles.map((style) => ({
      name: style.name,
      ...described(style.description),
      paints: formatPaints(style.paints, variableName),
    })),
  }
}
