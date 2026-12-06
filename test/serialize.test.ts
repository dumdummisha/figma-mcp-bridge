import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { serialize } from '../plugin/src/serialize.js'

// Each case builds a fresh value, because some of them change themselves while they are serialized.
const asJson = (make: () => unknown): unknown => JSON.parse(JSON.stringify(make()) ?? 'null')

beforeEach(() => {
  vi.stubGlobal('figma', { base64Encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64') })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('serialize', () => {
  it.for<[string, () => unknown]>([
    [
      'an array its first element shortens',
      () => {
        const array = ['a', 'b']

        Object.defineProperty(array, 0, {
          get: () => {
            array.length = 1

            return 'first'
          },
          configurable: true,
        })

        return array
      },
    ],
    ['an array with its own map', () => Object.assign([1, 2], { map: () => 'shadowed' })],
    [
      'a toJSON whose own call property is shadowed',
      () => ({ value: { toJSON: Object.assign(() => 'called', { call: null }) } }),
    ],
    ['a toJSON that reads its key', () => ({ outer: { toJSON: (key: string) => `key ${key}` } })],
    [
      'a toJSON getter, read once',
      () => {
        let reads = 0

        return {
          value: {
            get toJSON() {
              reads += 1

              return reads === 1 ? () => 'first read' : () => 'later read'
            },
          },
        }
      },
    ],
    ['a function with its own toJSON', () => ({ value: Object.assign(() => 1, { toJSON: () => 'from toJSON' }) })],
    [
      'boxed numbers, strings and booleans',
      () => [Object(1), Object('text'), Object(false), Object(Number.POSITIVE_INFINITY)],
    ],
    ['a boxed number with its own valueOf', () => Object.assign(Object(1), { valueOf: () => 7 })],
    ['an object that only inherits from Number.prototype', () => Object.create(Number.prototype)],
    [
      'an id getter on an object that is not a node',
      () => {
        let reads = 0

        return {
          get id() {
            reads += 1

            return reads
          },
        }
      },
    ],
    ['undefined and functions in objects and arrays', () => ({ gone: undefined, list: [undefined, () => 1] })],
    ['an own __proto__ key', () => JSON.parse('{"__proto__":{"kept":true}}')],
    [
      'one object at two keys',
      () => {
        const shared = { kept: 1 }

        return { one: shared, two: shared }
      },
    ],
  ])('writes %s as JSON.stringify does', ([, make]) => {
    expect(serialize(make())).toStrictEqual(asJson(make))
  })

  it('throws where JSON.stringify throws, for a boxed number whose value is a bigint', () => {
    const make = (): unknown => Object.assign(Object(1), { valueOf: () => 1n })

    expect(() => JSON.stringify(make())).toThrow(TypeError)
    expect(() => serialize(make())).toThrow(TypeError)
  })

  it('makes a node a reference, bytes base64, a bigint or boxed bigint a decimal string', () => {
    const value = serialize({
      node: { id: '1:2', name: 'Frame', type: 'FRAME', removed: false, children: [] },
      bytes: new Uint8Array([1, 2, 3]),
      big: 12345678901234567890n,
      boxed: Object(12n),
    })

    expect(value).toStrictEqual({
      node: { id: '1:2', name: 'Frame', type: 'FRAME' },
      bytes: 'AQID',
      big: '12345678901234567890',
      boxed: '12',
    })
  })

  it('writes a reference back to an ancestor as "[circular]" and a shared object in full', () => {
    const shared = { kept: 1 }
    const cycle: Record<string, unknown> = { shared }
    cycle.self = cycle
    cycle.again = shared

    expect(serialize(cycle)).toStrictEqual({ shared: { kept: 1 }, self: '[circular]', again: { kept: 1 } })
  })

  it('gives null for a script that returns nothing', () => {
    expect(serialize(undefined)).toBeNull()
  })
})
