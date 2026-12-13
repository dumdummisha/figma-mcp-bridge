import { z } from 'zod'

// Values the design scripts read from the Plugin API, as they cross the bridge, and their compact form for code. The
// scripts send Figma's own shapes (a script that formatted them would be untyped JavaScript nobody checks); this module
// validates them where they enter the server and writes them the way a stylesheet needs them.

// A script writes figma.mixed, a symbol JSON cannot carry, as this string.
export const MIXED = 'mixed'

export const MixedSchema = z.literal(MIXED)

export const VariableAliasSchema = z.object({ type: z.literal('VARIABLE_ALIAS'), id: z.string() })

export const RgbSchema = z.object({ r: z.number(), g: z.number(), b: z.number() })
export const RgbaSchema = RgbSchema.extend({ a: z.number() })

// The fields of a paint, a gradient stop or an effect bound to a variable, each by the alias Figma keeps.
const BindingsSchema = z.record(z.string(), VariableAliasSchema)

export const PaintSchema = z.object({
  type: z.string(),
  visible: z.boolean().optional(),
  opacity: z.number().optional(),
  color: RgbSchema.optional(),
  gradientStops: z
    .array(z.object({ position: z.number(), color: RgbaSchema, boundVariables: BindingsSchema.optional() }))
    .optional(),
  boundVariables: BindingsSchema.optional(),
})

export const EffectSchema = z.object({
  type: z.string(),
  visible: z.boolean(),
  color: RgbaSchema.optional(),
  offset: z.object({ x: z.number(), y: z.number() }).optional(),
  radius: z.number().optional(),
  spread: z.number().optional(),
  boundVariables: BindingsSchema.optional(),
})

type Paint = z.infer<typeof PaintSchema>
type Effect = z.infer<typeof EffectSchema>

// A variable by name; null when Figma no longer returns the variable the alias names.
export type VariableName = (id: string) => string | null

export type FormattedPaint =
  | string
  | { color: string; variable: string | null }
  | { type: string; opacity?: number; stops?: { color: string; position: number; variable?: string | null }[] }

export type FormattedEffect = Record<string, string | number | Record<string, string | null>>

// A read the server refuses to finish because the data would come out wrong, such as two component properties that
// lose their difference once named. The message says what to do; the read changed nothing in the file.
export class DesignReadError extends Error {}

// Each bound field by the variable's name.
export const bindingNames = (
  bindings: Record<string, { id: string }> | undefined,
  variableName: VariableName
): Record<string, string | null> =>
  Object.fromEntries(Object.entries(bindings ?? {}).map(([field, alias]) => [field, variableName(alias.id)]))

// Figma stores these numbers as 32-bit floats, so a variable set to -1.2 reads back as -1.2000000476837158. Nine
// significant digits always identify a 32-bit float (IEEE 754), so the shortest of 1 to 9 digits that reads back as the
// same float is the value the designer typed.
const FLOAT32_DIGITS = 9

export const designNumber = (value: number): number => {
  const stored = Math.fround(value)

  for (let digits = 1; digits <= FLOAT32_DIGITS; digits += 1) {
    const shortest = Number(value.toPrecision(digits))

    if (Math.fround(shortest) === stored) {
      return shortest
    }
  }

  return value
}

const channel = (value: number): string =>
  Math.round(value * 255)
    .toString(16)
    .padStart(2, '0')

// #rrggbb, with the alpha channel appended only when it is below 255 once rounded to a byte.
export const hexOf = (color: { r: number; g: number; b: number }, alpha = 1): string => {
  const rgb = `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`

  return Math.round(alpha * 255) < 255 ? `${rgb}${channel(alpha)}` : rgb
}

const isVisible = (item: { visible?: boolean }): boolean => item.visible !== false

// A solid paint is its hex, its opacity folded into the alpha; bound to a variable, it is the variable by name with the
// hex it shows. Other paints keep their type, with the stops of a gradient.
const formatPaint = (paint: Paint, variableName: VariableName): FormattedPaint => {
  const opacity = paint.opacity ?? 1

  if (paint.type === 'SOLID' && paint.color !== undefined) {
    const color = hexOf(paint.color, opacity)
    const alias = paint.boundVariables?.color

    return alias === undefined ? color : { color, variable: variableName(alias.id) }
  }

  return {
    type: paint.type,
    ...(opacity === 1 ? {} : { opacity: designNumber(opacity) }),
    ...(paint.gradientStops === undefined
      ? {}
      : {
          stops: paint.gradientStops.map((stop) => ({
            color: hexOf(stop.color, stop.color.a),
            position: designNumber(stop.position),
            ...(stop.boundVariables?.color === undefined
              ? {}
              : { variable: variableName(stop.boundVariables.color.id) }),
          })),
        }),
  }
}

export const formatPaints = (paints: Paint[], variableName: VariableName): FormattedPaint[] =>
  paints.filter(isVisible).map((paint) => formatPaint(paint, variableName))

// A shadow is its color, offset, blur radius and spread; a blur its radius; fields bound to a variable are named in
// `variables` (color, radius, spread, offsetX, offsetY). Hidden effects are left out, as Figma leaves them out of the
// render.
export const formatEffects = (effects: Effect[], variableName: VariableName): FormattedEffect[] =>
  effects.filter(isVisible).map((effect) => {
    const variables = bindingNames(effect.boundVariables, variableName)

    return {
      type: effect.type,
      ...(effect.color === undefined ? {} : { color: hexOf(effect.color, effect.color.a) }),
      ...(effect.offset === undefined ? {} : { x: designNumber(effect.offset.x), y: designNumber(effect.offset.y) }),
      ...(effect.radius === undefined ? {} : { radius: designNumber(effect.radius) }),
      ...(effect.spread === undefined ? {} : { spread: designNumber(effect.spread) }),
      ...(Object.keys(variables).length === 0 ? {} : { variables }),
    }
  })

// The text a script for one tool runs: its input as a JSON literal, which JavaScript reads as the same value, so no
// input can change the script around it.
export const scriptWith = (input: unknown, body: string): string => `const INPUT = ${JSON.stringify(input)}\n${body}`
