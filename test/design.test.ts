import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_LINE_BYTES } from '@dumdummisha/mcp-kit'
import { connectInMemory } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it } from 'vitest'

import { Bridge } from '../src/bridge.js'
import { pngFileName } from '../src/design/exports.js'
import { createNonce } from '../src/handshake.js'
import { FigmaApi } from '../src/rest/api.js'
import { FigmaFiles } from '../src/rest/files.js'
import { figmaSignIn } from '../src/rest/sign-in.js'
import { createServer } from '../src/server.js'
import { type FakeFigma, figmaDocument, pngOf } from './figma-document.js'
import { connectFigmaStandIn } from './plugin-stand-in.js'

const TOKEN = createNonce()

// The design tools never reach the REST reader nor the sign-in's state, so both point at a port nothing serves.
const NOWHERE = 'http://127.0.0.1:9'
const SIGN_IN = figmaSignIn(NOWHERE)

const FILES = new FigmaFiles({
  api: new FigmaApi({ baseUrl: NOWHERE, signIn: SIGN_IN, cacheDirectory: () => '/nonexistent' }),
  workingDirectory: '/nonexistent',
  cacheDirectory: () => '/nonexistent',
})

const NOT_SENT = 'The command was not sent to Figma.'

const SHADOW = { type: 'DROP_SHADOW', color: '#1f1b1666', x: 0, y: 4, radius: 12, spread: 0 }

const GRADIENT = {
  type: 'GRADIENT_LINEAR',
  stops: [
    { color: '#ffcf4a', position: 0 },
    { color: '#fffef800', position: 1 },
  ],
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

// The real server over the real bridge: this session is the hub on a free port, and the stand-in plugin connects to it
// with the token, as the Figma plugin does, and runs every command against `figma`.
const connect = async (
  figma: FakeFigma = figmaDocument().figma
): Promise<{ client: Client; commands: { kind: string; nodeId?: string; scale?: number }[] }> => {
  const bridge = new Bridge(() => Promise.resolve(TOKEN), 0)
  cleanups.push(() => bridge.close())
  await bridge.start()
  const status = await bridge.status(new AbortController().signal)

  if (status.role !== 'hub') {
    throw new Error(`The bridge did not become the hub: ${JSON.stringify(status)}`)
  }

  const { commands } = await connectFigmaStandIn(status.port, TOKEN, figma, (cleanup) => cleanups.push(cleanup))

  const client = await connectInMemory(
    () => createServer(bridge, FILES, SIGN_IN, () => Promise.resolve(null)),
    (cleanup) => cleanups.push(cleanup)
  )

  return { client, commands }
}

// A temporary folder of the test's own, removed after it.
const scratch = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'misha-figma-design-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))

  return directory
}

const parseText = (result: Awaited<ReturnType<Client['callTool']>>): unknown => {
  expect(result.content).toStrictEqual([{ type: 'text', text: expect.any(String) }])
  const [block] = result.content

  return JSON.parse(block?.type === 'text' ? block.text : 'null')
}

describe('[design] Tokens - figma_design_tokens', () => {
  it('should return every local variable per mode as written and resolved, and the local styles', async () => {
    // Arrange
    const { client } = await connect()

    // Act
    const result = await client.callTool({ name: 'figma_design_tokens', arguments: { timeoutSeconds: 5 } })

    // Assert
    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({
      collections: [
        {
          name: 'Primitives',
          modes: ['Value'],
          variables: [
            { name: 'cream/50', type: 'COLOR', scopes: [], values: { Value: '#fffef8' } },
            { name: 'ink/900-40', type: 'COLOR', scopes: [], values: { Value: '#1f1b1666' } },
          ],
        },
        {
          name: 'Color',
          modes: ['Light', 'Dark'],
          variables: [
            {
              name: 'surface/100',
              type: 'COLOR',
              web: 'var(--surface-100)',
              scopes: ['FRAME_FILL', 'SHAPE_FILL'],
              values: { Light: { alias: 'cream/50', collection: 'Primitives', resolved: '#fffef8' }, Dark: '#000000' },
            },
            {
              name: 'surface/raised',
              type: 'COLOR',
              web: 'var(--surface-raised)',
              scopes: [],
              // Same collection, so each mode reads surface/100 in that mode, and on through Primitives' default.
              values: {
                Light: { alias: 'surface/100', collection: 'Color', resolved: '#fffef8' },
                Dark: { alias: 'surface/100', collection: 'Color', resolved: '#000000' },
              },
            },
            {
              name: 'scrim',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { alias: 'ink/900-40', collection: 'Primitives', resolved: '#1f1b1666' },
                Dark: { alias: null, id: 'V:gone', unresolved: 'V:gone is not available in this file' },
              },
            },
          ],
        },
        {
          name: 'Spacing',
          modes: ['Value'],
          variables: [
            { name: 'space/4', type: 'FLOAT', web: 'var(--space-4)', scopes: ['GAP'], values: { Value: 16 } },
            {
              name: 'tilt/1',
              type: 'FLOAT',
              scopes: [],
              description: 'CSS degrees; in Figma set rotation to the negative.',
              values: { Value: -1.2 },
            },
          ],
        },
      ],
      textStyles: [
        {
          name: 'Heading/1',
          family: 'Bricolage Grotesque 14pt',
          style: 'SemiBold',
          size: 44,
          lineHeight: { value: 52, unit: 'PIXELS' },
          letterSpacing: { value: -2, unit: 'PERCENT' },
          textCase: 'ORIGINAL',
          textDecoration: 'NONE',
        },
        {
          name: 'Body/Default',
          description: 'Running text.',
          family: 'Figtree',
          style: 'Regular',
          size: 16,
          lineHeight: { value: 150, unit: 'PERCENT' },
          letterSpacing: { value: 0.2, unit: 'PIXELS' },
          textCase: 'ORIGINAL',
          textDecoration: 'UNDERLINE',
        },
        {
          name: 'Eyebrow',
          family: 'JetBrains Mono',
          style: 'SemiBold',
          size: 12,
          lineHeight: { unit: 'AUTO' },
          letterSpacing: { value: 8, unit: 'PERCENT' },
          textCase: 'UPPER',
          textDecoration: 'NONE',
        },
      ],
      effectStyles: [{ name: 'Card shadow', effects: [SHADOW] }],
      paintStyles: [{ name: 'Brand gradient', paints: [GRADIENT, { color: '#fffef8', variable: 'surface/100' }] }],
    })
  })

  it('should fail by name when Figma answers in a shape the server does not read', async () => {
    // Arrange - a text style whose line height has a unit the server does not know
    const { figma } = figmaDocument()
    const [style] = await figma.getLocalTextStylesAsync()

    const { client } = await connect({
      ...figma,
      getLocalTextStylesAsync: () => Promise.resolve([{ ...style!, lineHeight: { unit: 'EM', value: 1.5 } }]),
    })

    // Act
    const result = await client.callTool({ name: 'figma_design_tokens', arguments: { timeoutSeconds: 5 } })

    // Assert
    const { error } = parseText(result) as { error: { message: string } }

    expect(result.isError).toBe(true)
    expect(error.message).toMatch(
      /^Figma answered in a shape this server does not read: .*textStyles\[0\]\.lineHeight/s
    )
    expect(error.message).toMatch(/The script only reads, so the file is unchanged/)
  })
})

describe('[design] Layer tree - figma_layer_tree', () => {
  const LABEL = {
    id: 'I3:4;2:5',
    name: 'Label',
    type: 'TEXT',
    x: 124,
    y: 144,
    w: 60,
    h: 24,
    sizing: 'HUG/HUG',
    fills: ['#1f1b16'],
    text: 'Sign in',
    textStyle: 'Body/Default',
  }

  const BUTTON = {
    id: '3:4',
    name: 'Primary button',
    type: 'INSTANCE',
    x: 100,
    y: 132,
    w: 200,
    h: 48,
    opacity: 0.5,
    sizing: 'HUG/FIXED',
    layout: 'HORIZONTAL gap 8 pad 12/24/12/24 align CENTER/CENTER wrap 4',
    fills: ['#1f1b16'],
    strokes: ['#1f1b16'],
    strokeWeight: '1/0/2/0',
    component: 'Button',
    variant: 'Size=Large, State=Default',
    props: { Size: 'Large', Label: 'Sign in', 'Show icon': true, Icon: 'Icon/Arrow' },
  }

  const SCREEN = {
    id: '3:1',
    name: 'Sign in · Desktop',
    type: 'FRAME',
    x: 0,
    y: 0,
    w: 400,
    h: 300,
    sizing: 'FIXED/HUG',
    layout: 'VERTICAL gap 16 pad 24/32/24/32 align MIN/CENTER',
    fills: [{ color: '#fffef8', variable: 'surface/100' }],
    radius: 12,
    effects: [SHADOW],
    variables: { itemSpacing: 'space/4' },
  }

  const CHILDREN = [
    {
      id: '3:2',
      name: 'Title',
      type: 'TEXT',
      x: 32,
      y: 24,
      w: 336,
      h: 52,
      sizing: 'FILL/HUG',
      fills: ['#1f1b16'],
      text: 'Welcome back',
      textStyle: 'Heading/1',
    },
    {
      id: '3:3',
      name: 'Terms',
      type: 'TEXT',
      x: 32,
      y: 92,
      w: 336,
      h: 24,
      sizing: 'FILL/HUG',
      fills: 'mixed',
      text: 'Read the terms',
      textStyle: 'mixed',
    },
    { ...BUTTON, children: [LABEL] },
    {
      id: '3:6',
      name: 'Glow',
      type: 'RECTANGLE',
      x: -20,
      y: -20,
      w: 41,
      h: 40,
      rotation: -1.2,
      hidden: true,
      absolute: true,
      sizing: 'FIXED/FIXED',
      fills: [GRADIENT],
      radius: '4/4/0/0',
      effects: [SHADOW],
      variables: { rotation: 'tilt/1' },
    },
    {
      id: '3:7',
      name: 'Footnote',
      type: 'TEXT',
      x: 32,
      y: 200,
      w: 336,
      h: 16,
      sizing: 'FILL/HUG',
      fills: ['#1f1b16'],
      text: 'No account yet?',
      font: 'Inter Regular 13',
    },
  ]

  it('should return the whole subtree with positions relative to the node, after loading its page', async () => {
    // Arrange
    const { figma, loadedPages } = figmaDocument()
    const { client } = await connect(figma)

    // Act
    const result = await client.callTool({ name: 'figma_layer_tree', arguments: { nodeId: '3:1', timeoutSeconds: 5 } })

    // Assert
    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({ ...SCREEN, children: CHILDREN })
    expect([...loadedPages]).toStrictEqual(['1:1'])
  })

  it.for<[number, object]>([
    [0, { ...SCREEN, childrenNotShown: 5 }],
    [
      1,
      {
        ...SCREEN,
        children: CHILDREN.map((child) => (child.id === '3:4' ? { ...BUTTON, childrenNotShown: 1 } : child)),
      },
    ],
  ])('should read %i levels of children and count those it leaves out', async ([depth, expected]) => {
    // Arrange
    const { client } = await connect()

    // Act
    const result = await client.callTool({
      name: 'figma_layer_tree',
      arguments: { nodeId: '3:1', depth, timeoutSeconds: 5 },
    })

    // Assert
    expect(parseText(result)).toStrictEqual(expected)
  })

  it('should report a node that does not exist as an error result', async () => {
    // Arrange
    const { client } = await connect()

    // Act
    const result = await client.callTool({
      name: 'figma_layer_tree',
      arguments: { nodeId: '404:1', timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({ error: { message: 'Node 404:1 does not exist' }, logs: [] })
  })

  it.for([
    ['a negative', -1],
    ['a fractional', 1.5],
  ])('should refuse %s depth without reaching Figma', async ([, depth]) => {
    // Arrange
    const { client, commands } = await connect()

    // Act
    const result = await client.callTool({
      name: 'figma_layer_tree',
      arguments: { nodeId: '3:1', depth, timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(commands).toStrictEqual([])
  })

  it('should fail a tree too large for one response with the size of each child', async () => {
    // Arrange - two texts that together outgrow one stdio line
    const half = Math.ceil(MAX_LINE_BYTES / 2)

    const text = (id: string) => ({
      id,
      name: `Text ${id}`,
      type: 'TEXT',
      absoluteTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      width: 1,
      height: 1,
      characters: 'x'.repeat(half),
      textStyleId: '',
      fontName: { family: 'Inter', style: 'Regular' },
      fontSize: 12,
    })

    const { figma } = figmaDocument([{ id: '9:1', name: 'Long', type: 'FRAME', children: [text('9:2'), text('9:3')] }])

    const { client } = await connect(figma)

    // Act
    const result = await client.callTool({ name: 'figma_layer_tree', arguments: { nodeId: '9:1', timeoutSeconds: 30 } })

    // Assert
    const child = (id: string) => ({ id, name: `Text ${id}`, type: 'TEXT', bytes: expect.any(Number) })

    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      error: {
        message: expect.stringMatching(
          new RegExp(
            `^The layer tree comes to \\d+ bytes; one MCP response carries ${MAX_LINE_BYTES}\\. Read one of the ` +
              'children below with its own call, or pass a lower depth\\. Nothing changed in the file\\.$'
          )
        ),
      },
      children: [child('9:2'), child('9:3')],
    })
  })
})

describe('[design] Exports - figma_export_pngs', () => {
  it('should export each node with its own command, replace a file of the same name and list the failures', async () => {
    // Arrange - the folder exists with an older export of the screen in it
    const { client, commands } = await connect()
    const outDir = join(await scratch(), 'out', 'screens')
    await mkdir(outDir, { recursive: true })
    const screenFile = join(outDir, 'sign-in-desktop-3-1.png')
    await writeFile(screenFile, 'an older export')

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['3:1', '3:6', '404:1', '0:0'], scale: 2, outDir, timeoutSeconds: 5 },
    })

    // Assert
    const png = pngOf(400, 300)

    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({
      files: [{ nodeId: '3:1', path: screenFile, width: 400, height: 300, bytes: png.length }],
      failures: [
        { nodeId: '3:6', error: 'Export failed: the node has nothing visible to render' },
        { nodeId: '404:1', error: 'Node 404:1 does not exist' },
        { nodeId: '0:0', error: 'Node 0:0 cannot be exported' },
      ],
    })
    expect(commands.map(({ kind, nodeId, scale }) => [kind, nodeId, scale])).toStrictEqual([
      ['run', undefined, undefined],
      ['export', '3:1', 2],
      ['export', '3:6', 2],
    ])
    expect(new Uint8Array(await readFile(screenFile))).toStrictEqual(png)
    expect((await stat(screenFile)).mode & 0o777).toBe(0o600)
  })

  it('should create a missing folder and report an error result when no node exported', async () => {
    // Arrange
    const { client } = await connect()
    const outDir = join(await scratch(), 'new', 'folder')

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['404:1'], scale: 1, outDir, timeoutSeconds: 5 },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      files: [],
      failures: [{ nodeId: '404:1', error: 'Node 404:1 does not exist' }],
    })
    expect((await stat(outDir)).isDirectory()).toBe(true)
  })

  it.for<[string, Record<string, unknown>, string]>([
    [
      'a relative folder',
      { nodeIds: ['3:1'], outDir: 'screens' },
      `The output folder screens is not an absolute path. ${NOT_SENT}`,
    ],
    [
      'a node listed twice',
      { nodeIds: ['3:1', '3:2', '3:1'], outDir: '/tmp/never-created-by-this-test' },
      `nodeIds lists 3:1 more than once. ${NOT_SENT}`,
    ],
  ])('should refuse %s without reaching Figma', async ([, args, message]) => {
    // Arrange
    const { client, commands } = await connect()

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { scale: 1, timeoutSeconds: 5, ...args },
    })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({ error: { message }, logs: [] })
    expect(commands).toStrictEqual([])
  })
})

describe('[design] Exports - PNG file names', () => {
  it.for([
    ['Sign in · Desktop', '3:1', 'sign-in-desktop-3-1.png'],
    ['Café — Menü', '12:34', 'cafe-menu-12-34.png'],
    ['  --Header--  ', 'I1:2;3:4', 'header-I1-2;3-4.png'],
    ['· · ·', '5:6', '5-6.png'],
  ])('should name %j with id %s as %s', ([name, id, expected]) => {
    expect(pngFileName(name!, id!)).toBe(expected)
  })

  it('should cut a long name so the file name fits one folder entry of 255 bytes', () => {
    const fileName = pngFileName(`${'a'.repeat(300)} b`, '12:34')

    expect(fileName).toBe(`${'a'.repeat(255 - '-12-34.png'.length)}-12-34.png`)
  })
})
