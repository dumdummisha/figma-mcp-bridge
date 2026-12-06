// Turns a script's value into what can cross postMessage to the plugin UI, following JSON.stringify's rules
// (test/serialize.test.ts compares the two).

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isNode = (value: Record<string, unknown>): boolean =>
  typeof value.id === 'string' && typeof value.type === 'string' && typeof value.removed === 'boolean'

// Each wrapper prototype's valueOf throws for an object without that wrapper's internal slot, which tells a real
// Number, String or Boolean object from one that only inherits from the prototype, as JSON does.
const wraps = (valueOf: () => unknown, value: object): boolean => {
  try {
    Reflect.apply(valueOf, value, [])
    return true
  } catch {
    return false
  }
}

// JSON writes a Number, String or Boolean object as the primitive it wraps.
const unbox = (value: object): unknown => {
  if (wraps(Number.prototype.valueOf, value)) {
    return Number(value)
  }

  if (wraps(String.prototype.valueOf, value)) {
    return String(value)
  }

  if (wraps(Boolean.prototype.valueOf, value)) {
    return Reflect.apply(Boolean.prototype.valueOf, value, [])
  }

  return value
}

// Nodes are live proxies that cannot cross postMessage, so they become references. Values follow JSON.stringify's
// rules otherwise (toJSON is called once per value, with its key), except that a Uint8Array becomes base64, a bigint a
// decimal string, and a reference back to an object that contains it "[circular]". An object reached twice without a
// cycle is written both times. undefined, a function or a symbol becomes undefined, which the caller omits.
const toJson = (value: unknown, key: string, ancestors: Set<object>): unknown => {
  // Read toJSON once, as JSON.stringify does, so a getter cannot hand back a different value on a second read.
  const toJSON: unknown = isRecord(value) ? value.toJSON : undefined
  const returned: unknown = typeof toJSON === 'function' ? Reflect.apply(toJSON, value, [key]) : value
  const item = isRecord(returned) ? unbox(returned) : returned

  if (typeof item === 'bigint') {
    return item.toString()
  }

  if (item instanceof Uint8Array) {
    return figma.base64Encode(item)
  }

  if (typeof item === 'function' || typeof item === 'symbol' || item === undefined) {
    return undefined
  }

  if (!isRecord(item)) {
    return typeof item === 'number' && !Number.isFinite(item) ? null : item
  }

  if (isNode(item)) {
    return { id: item.id, name: typeof item.name === 'string' ? item.name : '', type: item.type }
  }

  if (ancestors.has(item)) {
    return '[circular]'
  }

  ancestors.add(item)

  try {
    // Walk an array by index up to the length it had at the start, as JSON does; its own properties (even one named
    // "map") are not elements.
    if (Array.isArray(item)) {
      const { length } = item
      const elements: unknown[] = []

      for (let index = 0; index < length; index++) {
        elements.push(toJson(item[index], String(index), ancestors) ?? null)
      }

      return elements
    }

    const result: Record<string, unknown> = {}

    for (const property of Object.keys(item)) {
      const converted = toJson(item[property], property, ancestors)

      // defineProperty keeps an own "__proto__" key as data instead of setting the prototype.
      if (converted !== undefined) {
        Object.defineProperty(result, property, {
          value: converted,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }

    return result
  } finally {
    ancestors.delete(item)
  }
}

// The value a run or a log line returns: JSON's top level has no undefined, so a script without a return gives null.
export const serialize = (value: unknown): unknown => toJson(value, '', new Set()) ?? null
