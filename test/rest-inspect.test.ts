import { describe, expect, it } from 'vitest'

import { formatInspect } from '../src/rest/inspect.js'
import { type IFigmaNodeEntry } from '../src/rest/types.js'

const INK = { r: 0.2, g: 0.2, b: 0.4, a: 1 }
const PAPER = { r: 1, g: 1, b: 1, a: 1 }

// A small sign-up screen: a gradient frame, a headline with named styles, and a button whose label shows unexpanded.
const entry: IFigmaNodeEntry = {
  document: {
    id: '1:1',
    name: 'Sign up',
    type: 'FRAME',
    absoluteBoundingBox: { x: 100, y: 200, width: 393, height: 852 },
    fills: [
      {
        type: 'GRADIENT_LINEAR',
        gradientHandlePositions: [
          { x: 0.5, y: 0 },
          { x: 0.5, y: 1 },
        ],
        gradientStops: [
          { color: PAPER, position: 0 },
          { color: INK, position: 1 },
        ],
      },
    ],
    children: [
      {
        id: '1:2',
        name: 'Create your account',
        type: 'TEXT',
        characters: 'Create your account',
        absoluteBoundingBox: { x: 152, y: 342, width: 290, height: 32 },
        style: { fontFamily: 'Inter', fontWeight: 600, fontSize: 32, lineHeightPx: 32, letterSpacing: -1.28 },
        fills: [{ type: 'SOLID', color: INK }],
        styles: { text: 'S:heading', fill: 'S:ink' },
      },
      {
        id: '1:3',
        name: 'Button',
        type: 'INSTANCE',
        componentId: 'C:primary',
        absoluteBoundingBox: { x: 116, y: 687, width: 361, height: 56 },
        cornerRadius: 100,
        fills: [{ type: 'SOLID', color: INK }],
        children: [
          {
            id: 'I1:3;1:1',
            name: 'label-text',
            type: 'TEXT',
            characters: 'Continue',
            absoluteBoundingBox: { x: 200, y: 707, width: 120, height: 16 },
            style: { fontFamily: 'Roboto Mono', fontWeight: 500, fontSize: 16, lineHeightPx: 16, textCase: 'UPPER' },
            fills: [{ type: 'SOLID', color: PAPER }],
          },
        ],
      },
    ],
  },
  components: { 'C:primary': { name: 'Type=Primary, Size=L', componentSetId: 'CS:button' } },
  componentSets: { 'CS:button': { name: 'Button' } },
  styles: {
    'S:heading': { name: 'Heading/heading-02', styleType: 'TEXT' },
    'S:ink': { name: 'Colors/Ink', styleType: 'FILL' },
  },
}

describe('[rest] Inspect - formatInspect', () => {
  it('should emit CSS-ready tokens and collapse the button instance to one line with its label', () => {
    // Act
    const output = formatInspect({
      entry,
      fileName: 'Spec File',
      fileRef: 'main',
      lastModified: '2026-09-25T13:16:38Z',
      rawPath: '/tmp/raw.json',
      expandIds: [],
    })

    // Assert
    const lines = output.split('\n')

    expect(lines).toContain('root: fill linear-gradient(180deg, #FFFFFF 0%, #333366 100%)')
    expect(lines).toContain('type: Inter 600 32/32 ls -1.28 "Heading/heading-02" ×1 · Roboto Mono 500 16/16 UPPER ×1')

    expect(lines).toContain(
      '- TEXT "Create your account" 1:2 290×32 @52,142 · Inter 600 32/32 ls -1.28 "Heading/heading-02" ' +
        '#333366 "Colors/Ink"'
    )

    expect(lines).toContain(
      '- INSTANCE Button {Type=Primary, Size=L} 1:3 361×56 @16,487 · fill #333366 · radius 100 · ' +
        'text "Continue" Roboto Mono 500 16/16 UPPER #FFFFFF'
    )
  })
})
