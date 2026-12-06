// Turns a script's value into data that can cross postMessage. JSON.stringify does the walk, so toJSON, boxed
// primitives, key order and array length follow JSON exactly (test/serialize.test.ts compares the two). The replacer
// adds what JSON lacks: a Figma node becomes a reference, a Uint8Array base64, a bigint (boxed or not) a decimal
// string, and a reference back to an object that contains it "[circular]"; an object reached twice without a cycle is
// written both times.

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

// A node is a live proxy that cannot cross postMessage. Any object with a string id, a string type and a boolean
// removed counts as one; its properties are read only when all three keys exist.
const nodeReference = (value: Record<string, unknown>): { id: string; name: string; type: string } | null => {
  if (!('id' in value && 'type' in value && 'removed' in value)) {
    return null
  }

  const { id, type, removed } = value

  if (typeof id !== 'string' || typeof type !== 'string' || typeof removed !== 'boolean') {
    return null
  }

  const { name } = value

  return { id, name: typeof name === 'string' ? name : '', type }
}

// JSON unboxes a BigInt object only to fail on the bigint inside. instanceof is the cheap first test, and
// BigInt.prototype.valueOf throws for an object that merely inherits from the prototype, which JSON writes as {}.
const unboxBigInt = (value: object): bigint | null => {
  if (!(value instanceof BigInt)) {
    return null
  }

  try {
    return Reflect.apply(BigInt.prototype.valueOf, value, [])
  } catch {
    return null
  }
}

export const toJsonText = (value: unknown): string | undefined => {
  const ancestors: object[] = []

  // JSON walks depth first and calls the replacer with the object holding `item` as `this`, so the ancestors of
  // `item` are the stack down to that holder. Reading `this` needs a function expression.
  return JSON.stringify(value, function (this: unknown, _key: string, item: unknown): unknown {
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop()
    }

    if (typeof item === 'bigint') {
      return item.toString()
    }

    if (!isRecord(item)) {
      return item
    }

    if (item instanceof Uint8Array) {
      return figma.base64Encode(item)
    }

    const boxed = unboxBigInt(item)

    if (boxed !== null) {
      return boxed.toString()
    }

    const converted = nodeReference(item) ?? item

    if (ancestors.includes(converted)) {
      return '[circular]'
    }

    ancestors.push(converted)

    return converted
  })
}

// The value a run returns: JSON's top level has no undefined, so a script without a return gives null.
export const serialize = (value: unknown): unknown => JSON.parse(toJsonText(value) ?? 'null')
