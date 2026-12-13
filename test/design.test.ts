import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_LINE_BYTES } from '@dumdummisha/mcp-kit'
import { connectInMemory } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Bridge, type BridgeStatus } from '../src/bridge.js'
import { pngFileName } from '../src/design/exports.js'
import { ALIAS_RESOLUTION } from '../src/design/tokens.js'
import { createNonce } from '../src/handshake.js'
import { BRIDGE_PORT } from '../src/protocol.js'
import { FigmaApi } from '../src/rest/api.js'
import { FigmaFiles } from '../src/rest/files.js'
import { figmaSignIn } from '../src/rest/sign-in.js'
import { createServer } from '../src/server.js'
import { type FakeFigma, figmaDocument, pngOf, UNREACHABLE_ERROR, UNREACHABLE_NODE } from './figma-document.js'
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

// How long a test waits for a file write it expects never to start: a PNG write on a local disk took 0.89 ms at most
// in 200 measured, so this is over a hundred times that.
const WRITE_WAIT_MS = 100

const SHADOW = {
  type: 'DROP_SHADOW',
  color: '#1f1b1666',
  x: 0,
  y: 4,
  radius: 12,
  spread: 0,
  variables: { radius: 'space/4' },
}

const GRADIENT = {
  type: 'GRADIENT_LINEAR',
  stops: [
    { color: '#ffcf4a', position: 0, variable: 'cream/50' },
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

// The real server over a bridge the test scripts, for the timing and cancellation a stand-in plugin cannot stage.
const connectScripted = (request: Bridge['request']): Promise<Client> => {
  const status: BridgeStatus = { role: 'hub', port: BRIDGE_PORT, sessions: [] }

  return connectInMemory(
    () => createServer({ status: () => Promise.resolve(status), request }, FILES, SIGN_IN, () => Promise.resolve(null)),
    (cleanup) => cleanups.push(cleanup)
  )
}

// What the export batch's first script answers for two exportable nodes, and what one export answers.
const TARGETS = { '3:1': { name: 'Screen', isExportable: true }, '3:2': { name: 'Card', isExportable: true } }
const EXPORTED = { base64: Buffer.from(pngOf(1, 1)).toString('base64'), width: 1, height: 1 }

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
  const spacing = (gap: object) => [
    {
      name: 'space/4',
      type: 'FLOAT',
      web: 'var(--space-4)',
      scopes: ['GAP'],
      values: { Value: gap === COMPACT ? 12 : 16 },
    },
    {
      name: 'tilt/1',
      type: 'FLOAT',
      scopes: [],
      description: 'CSS degrees; in Figma set rotation to the negative.',
      values: { Value: -1.2 },
    },
    { name: 'gap/default', type: 'FLOAT', scopes: [], values: { Value: gap } },
  ]

  const BASE = { alias: 'space/4', collection: 'Spacing', resolved: 16 }
  const COMPACT = { alias: 'space/4', collection: 'Spacing', resolved: 12 }
  const BLACK = '#000000'

  it('should return every local collection with its variables per mode as written and resolved, and the local styles', async () => {
    // Arrange
    const { client } = await connect()

    // Act
    const result = await client.callTool({ name: 'figma_design_tokens', arguments: { timeoutSeconds: 5 } })

    // Assert
    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({
      aliasResolution: ALIAS_RESOLUTION,
      collections: [
        {
          name: 'Primitives',
          modes: ['Value'],
          variables: [
            { name: 'cream/50', type: 'COLOR', scopes: [], values: { Value: '#fffef8' } },
            { name: 'ink/900-40', type: 'COLOR', scopes: [], values: { Value: '#1f1b1666' } },
            { name: 'white', type: 'COLOR', scopes: [], values: { Value: '#ffffff' } },
            { name: 'opacity/half', type: 'FLOAT', scopes: [], values: { Value: 50 } },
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
              values: { Light: { alias: 'cream/50', collection: 'Primitives', resolved: '#fffef8' }, Dark: BLACK },
            },
            {
              name: 'surface/raised',
              type: 'COLOR',
              web: 'var(--surface-raised)',
              scopes: [],
              values: {
                Light: { alias: 'surface/100', collection: 'Color', resolved: '#fffef8' },
                Dark: { alias: 'surface/100', collection: 'Color', resolved: BLACK },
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
            { name: 'ink', type: 'COLOR', scopes: [], values: { Light: '#ffffff', Dark: BLACK } },
            {
              name: 'on-surface',
              type: 'COLOR',
              scopes: [],
              // Color's Dark survives the way through Brand and back to ink in Color.
              values: {
                Light: { alias: 'brand/ink', collection: 'Brand', resolved: '#ffffff' },
                Dark: { alias: 'brand/ink', collection: 'Brand', resolved: BLACK },
              },
            },
            {
              name: 'overlay',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { color: { alias: 'ink', collection: 'Color', resolved: '#ffffff' }, opacity: 0.5 },
                Dark: {
                  color: '#ffffff',
                  opacity: { alias: 'opacity/half', collection: 'Primitives', resolved: 50 },
                },
              },
            },
            {
              name: 'link',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { alias: 'library/blue', collection: 'Library', resolved: '#0000ff' },
                Dark: {
                  alias: 'orphan',
                  collection: null,
                  unresolved: 'the collection of orphan is not available in this file',
                },
              },
            },
            {
              name: 'loop/a',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { alias: 'loop/b', collection: 'Color', unresolved: 'the aliases of loop/b form a cycle' },
                Dark: BLACK,
              },
            },
            {
              name: 'loop/b',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { alias: 'loop/a', collection: 'Color', unresolved: 'the aliases of loop/a form a cycle' },
                Dark: BLACK,
              },
            },
            {
              name: 'mystery',
              type: 'COLOR',
              scopes: [],
              unsupported: 'mode Light: {"hue":120} is not a variable value this tool reads',
            },
            {
              name: 'tint/ink',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: { color: { alias: 'ink', collection: 'Color', resolved: '#ffffff' }, opacity: 50 },
                Dark: { color: { alias: 'ink', collection: 'Color', resolved: BLACK }, opacity: 50 },
              },
            },
            {
              name: 'tint/ink-twice',
              type: 'COLOR',
              scopes: [],
              values: {
                Light: {
                  color: { alias: 'tint/ink', collection: 'Color', resolved: { color: '#ffffff', opacity: 50 } },
                  opacity: 50,
                },
                Dark: {
                  color: { alias: 'tint/ink', collection: 'Color', resolved: { color: BLACK, opacity: 50 } },
                  opacity: 50,
                },
              },
            },
            {
              name: 'wash',
              type: 'COLOR',
              scopes: [],
              // The nested composition keeps both opacities: the API defines no rule for combining them.
              values: {
                Light: {
                  alias: 'tint/ink-twice',
                  collection: 'Color',
                  resolved: { color: { color: '#ffffff', opacity: 50 }, opacity: 50 },
                },
                Dark: {
                  alias: 'tint/ink-twice',
                  collection: 'Color',
                  resolved: { color: { color: BLACK, opacity: 50 }, opacity: 50 },
                },
              },
            },
          ],
        },
        { name: 'Spacing', modes: ['Value'], variables: spacing(BASE) },
        {
          name: 'Brand',
          modes: ['Value'],
          variables: [
            {
              name: 'brand/ink',
              type: 'COLOR',
              scopes: [],
              // Read alone, Color is at its default mode, Light.
              values: { Value: { alias: 'ink', collection: 'Color', resolved: '#ffffff' } },
            },
            { name: 'font/heading', type: 'FLOAT', scopes: [], values: { Value: 44 } },
            { name: 'copy/label', type: 'STRING', scopes: [], values: { Value: 'Sign in' } },
          ],
        },
        {
          name: 'Motion',
          modes: ['Value'],
          variables: [
            {
              name: 'ease/standard',
              type: 'EASING',
              scopes: [],
              values: { Value: { easing: 'CUSTOM_CUBIC_BEZIER', bezier: [0.2, 0, 0, 1] } },
            },
            {
              name: 'ease/spring',
              type: 'EASING',
              scopes: [],
              values: { Value: { easing: 'CUSTOM_SPRING', bounce: 0.3 } },
            },
            { name: 'duration/fast', type: 'TIMING', scopes: [], values: { Value: 150 } },
          ],
        },
        // The extension holds Spacing's variables: space/4 overridden, and gap/default resolved to the override.
        { name: 'Spacing · Compact', modes: ['Value'], extends: 'Spacing', variables: spacing(COMPACT) },
        {
          name: 'Primitives · Partner',
          modes: ['Value'],
          extends: 'Primitives',
          refused: 'in valuesByModeForCollectionAsync: Cannot read extended collections on this plan',
          variables: [],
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
          variables: { fontSize: 'font/heading' },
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
      getLocalTextStylesAsync: () =>
        Promise.resolve([{ ...style!, lineHeight: { unit: 'EM', value: 1.5 } }] as unknown as Awaited<
          ReturnType<FakeFigma['getLocalTextStylesAsync']>
        >),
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
    // Only a terminal `#<id>` leaves a TEXT, BOOLEAN or INSTANCE_SWAP key; a VARIANT name keeps its `#`. A property
    // bound to a variable, on the property or on the node, names it.
    props: {
      Size: 'Large',
      'Issue #': '3',
      Label: { value: 'Sign in', variable: 'copy/label' },
      'Issue # label': { value: 'No. 4', variable: 'copy/label' },
      'Show icon': true,
      ['__proto__']: { value: 'Proto', variable: 'copy/label' },
      Icon: 'Icon/Arrow',
    },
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
      // One range covers the text, so its binding is the node's.
      variables: { fontSize: 'font/heading' },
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
      variables: { textRangeFills: ['ink'] },
      textRanges: [
        { start: 0, end: 5, variables: { fontSize: 'font/heading' } },
        { start: 5, end: 9, variables: {} },
        { start: 9, end: 14, variables: { fontSize: 'space/4' } },
      ],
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
      id: '3:8',
      name: 'Caption',
      type: 'TEXT',
      x: 32,
      y: 220,
      w: 336,
      h: 16,
      sizing: 'FILL/HUG',
      fills: ['#1f1b16'],
      text: 'Help',
      textStyle: 'Body/Default',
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
    [0, { ...SCREEN, childrenNotShown: 6 }],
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

  it('should fail by name when two component properties come out with the same name', async () => {
    // Arrange - a VARIANT named Label and a TEXT property keyed Label#1:2
    const { figma } = figmaDocument([
      {
        id: '9:1',
        name: 'Clash',
        type: 'INSTANCE',
        mainComponentId: '2:2',
        componentProperties: {
          Label: { type: 'VARIANT', value: 'Large' },
          'Label#1:2': { type: 'TEXT', value: 'Sign in' },
        },
      },
    ])

    const { client } = await connect(figma)

    // Act
    const result = await client.callTool({ name: 'figma_layer_tree', arguments: { nodeId: '9:1', timeoutSeconds: 5 } })

    // Assert
    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      error: {
        message:
          'Instance 9:1 (Clash) has two component properties that both come out named "Label": the keys "Label" ' +
          'and "Label#1:2". Read its componentProperties with figma_run_script. Nothing changed in the file.',
      },
    })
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
    const screenFile = join(await realpath(outDir), 'sign-in-desktop-3-1.png')
    await writeFile(screenFile, 'an older export')

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['3:1', '3:6', '404:1', UNREACHABLE_NODE, '0:0'], scale: 2, outDir, timeoutSeconds: 5 },
    })

    // Assert
    const png = pngOf(400, 300)

    expect(result.isError).toBe(false)
    expect(parseText(result)).toStrictEqual({
      files: [{ nodeId: '3:1', path: screenFile, width: 400, height: 300, bytes: png.length }],
      failures: [
        { nodeId: '3:6', error: 'Export failed: the node has nothing visible to render' },
        { nodeId: '404:1', error: 'Node 404:1 does not exist' },
        { nodeId: UNREACHABLE_NODE, error: `Figma could not look up node ${UNREACHABLE_NODE}: ${UNREACHABLE_ERROR}` },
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

  it('should write into the folder outDir leads to when it follows a symbolic link with ..', async () => {
    // Arrange - the kernel resolves link/.. to real/, the link target's parent, where a lexical join would say the
    // folder that holds link
    const { client } = await connect()
    const directory = await realpath(await scratch())
    await mkdir(join(directory, 'real', 'sub'), { recursive: true })
    await symlink(join(directory, 'real', 'sub'), join(directory, 'link'))

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['3:1'], scale: 1, outDir: `${join(directory, 'link')}/..`, timeoutSeconds: 5 },
    })

    // Assert
    const written = join(directory, 'real', 'sign-in-desktop-3-1.png')

    expect(parseText(result)).toStrictEqual({
      files: [{ nodeId: '3:1', path: written, width: 400, height: 300, bytes: pngOf(400, 300).length }],
      failures: [],
    })
    expect((await readdir(directory)).sort()).toStrictEqual(['link', 'real'])
    expect((await readdir(join(directory, 'real'))).sort()).toStrictEqual(['sign-in-desktop-3-1.png', 'sub'])
  })

  it('should write no file once the call is cancelled, even when an export finishes after the cancellation', async () => {
    // Arrange - the first export answers only once the server has seen the cancellation
    const outDir = await scratch()
    const cancel = new AbortController()
    const exported: string[] = []
    let answered = (): void => undefined
    const hasAnswered = new Promise<void>((resolve) => {
      answered = resolve
    })

    const client = await connectScripted(async (_session, command, _timeoutMs, signal) => {
      if (command.kind === 'run') {
        return { ok: true, value: TARGETS, logs: [] }
      }

      exported.push(command.nodeId)
      cancel.abort()

      if (!signal.aborted) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      }

      answered()

      return { ok: true, value: EXPORTED, logs: [] }
    })

    // Act
    const call = client.callTool(
      { name: 'figma_export_pngs', arguments: { nodeIds: ['3:1', '3:2'], scale: 1, outDir, timeoutSeconds: 5 } },
      { signal: cancel.signal }
    )

    // Assert - the SDK sends no response for a cancelled call, so nothing marks the end of the handler; a write that
    // started would show within WRITE_WAIT_MS
    await expect(call).rejects.toThrow()
    await hasAnswered
    await new Promise((resolve) => setTimeout(resolve, WRITE_WAIT_MS))

    expect(await readdir(outDir)).toStrictEqual([])
    expect(exported).toStrictEqual(['3:1'])
  })

  it('should send the first script the same remaining time it checked, never less than 1 ms', async () => {
    // Arrange - a 2 ms budget and a clock that moves 1 ms on every read: the check reads 1 ms left, and a second read
    // between the check and the request would send 0
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 1

      return now
    })
    cleanups.push(() => {
      vi.restoreAllMocks()
    })
    const requests: [string, number][] = []
    const outDir = await scratch()

    const client = await connectScripted((_session, command, timeoutMs) => {
      requests.push([command.kind, timeoutMs])

      return Promise.resolve({ ok: true, value: TARGETS, logs: [] })
    })

    // Act
    await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['3:1'], scale: 1, outDir, timeoutSeconds: 0.002 },
    })

    // Assert
    expect(requests).toStrictEqual([['run', 1]])
  })

  it('should send no export once timeoutSeconds is spent, counting from the call arriving', async () => {
    // Arrange - Date stands still, except that the first script takes the whole budget
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanups.push(() => {
      vi.useRealTimers()
    })
    const requests: [string, number][] = []
    const outDir = await scratch()

    const client = await connectScripted((_session, command, timeoutMs) => {
      requests.push([command.kind, timeoutMs])

      if (command.kind === 'export') {
        return Promise.resolve({ ok: true, value: EXPORTED, logs: [] })
      }

      vi.setSystemTime(Date.now() + timeoutMs)

      return Promise.resolve({ ok: true, value: TARGETS, logs: [] })
    })

    // Act
    const result = await client.callTool({
      name: 'figma_export_pngs',
      arguments: { nodeIds: ['3:1', '3:2'], scale: 1, outDir, timeoutSeconds: 5 },
    })

    // Assert
    const spent = `No time was left of timeoutSeconds. ${NOT_SENT}`

    expect(requests).toStrictEqual([['run', 5000]])
    expect(result.isError).toBe(true)
    expect(parseText(result)).toStrictEqual({
      files: [],
      failures: [
        { nodeId: '3:1', error: spent },
        { nodeId: '3:2', error: spent },
      ],
    })
    expect(await readdir(outDir)).toStrictEqual([])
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
