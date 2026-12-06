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
    [
      'a toJSON whose own call property is shadowed',
      () => ({ value: { toJSON: Object.assign(() => 'called', { call: null }) } }),
    ],
    ['a toJSON that reads its key', () => ({ outer: { toJSON: (key: string) => `key ${key}` } })],
    [
      'boxed numbers, strings and booleans',
      () => [Object(1), Object('text'), Object(false), Object(Number.POSITIVE_INFINITY)],
    ],
    ['a boxed number with its own valueOf', () => Object.assign(Object(1), { valueOf: () => 7 })],
    ['an object that only inherits from Number.prototype', () => Object.create(Number.prototype)],
    ['undefined and functions in objects and arrays', () => ({ gone: undefined, list: [undefined, () => 1] })],
    ['an own __proto__ key', () => JSON.parse('{"__proto__":{"kept":true}}')],
    ['a value reached twice without a cycle', () => ({ one: { shared: 1 }, two: { shared: 1 } })],
  ])('writes %s as JSON.stringify does', ([, make]) => {
    expect(serialize(make())).toStrictEqual(asJson(make))
  })

  it('makes a node a reference, a Uint8Array base64, a bigint a decimal string and a cycle "[circular]"', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle

    const value = serialize({
      node: { id: '1:2', name: 'Frame', type: 'FRAME', removed: false, children: [] },
      bytes: new Uint8Array([1, 2, 3]),
      big: 12345678901234567890n,
      cycle,
    })

    expect(value).toStrictEqual({
      node: { id: '1:2', name: 'Frame', type: 'FRAME' },
      bytes: 'AQID',
      big: '12345678901234567890',
      cycle: { self: '[circular]' },
    })
  })

  it('gives null for a script that returns nothing', () => {
    expect(serialize(undefined)).toBeNull()
  })
})
