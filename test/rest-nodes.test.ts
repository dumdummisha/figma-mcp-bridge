import { describe, expect, it } from 'vitest'

import { groupBy } from '../src/rest/nodes.js'

// Measured on 2026-12-07 for 50,000 members of one key: 2,710 ms when each member copied the group so far, 1 ms when
// it is pushed. A tenth of the copying time fails the quadratic version and leaves the linear one wide room under load.
const MEMBERS = 50_000
const LINEAR_BUDGET_MS = 250

describe('[rest] Nodes - groupBy', () => {
  it('should group a large page of one kind in linear time, keeping first-seen order', () => {
    // Arrange
    const items = Array.from({ length: MEMBERS }, (_, index) => ({
      index,
      kind: index % 1000 === 0 ? 'TEXT' : 'FRAME',
    }))

    // Act
    const started = performance.now()
    const groups = groupBy(items, (item) => item.kind)
    const elapsed = performance.now() - started

    // Assert
    expect([...groups.keys()]).toStrictEqual(['TEXT', 'FRAME'])

    expect(
      groups
        .get('TEXT')
        ?.map((item) => item.index)
        .slice(0, 2)
    ).toStrictEqual([0, 1000])

    expect(groups.get('FRAME')).toHaveLength(MEMBERS - MEMBERS / 1000)
    expect(elapsed).toBeLessThan(LINEAR_BUDGET_MS)
  })
})
