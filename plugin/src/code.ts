// Runs in Figma's plugin sandbox. It has the Plugin API but no network; the UI iframe (ui.html) holds the socket to
// the bridge server and relays each request here.

interface IRequest {
  type: 'request'
  id: string
  command: { kind: 'run'; code: string } | { kind: 'export'; nodeId: string; scale: number }
}

type Result =
  | { ok: true; value: unknown; logs: string[] }
  | { ok: false; error: { message: string; stack?: string }; logs: string[] }

type AsyncFunctionConstructor = new (...parameters: string[]) => (...args: unknown[]) => Promise<unknown>

const TOKEN_KEY = 'bridgeToken'

// The plugin window only shows the connection status and the token field; this is the size that fits them.
const UI_SIZE = { width: 300, height: 136 }

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as AsyncFunctionConstructor

const isSceneNode = (value: object): value is BaseNode => 'id' in value && 'type' in value && 'removed' in value

// Nodes are live proxies that cannot cross postMessage, so they become references; typed arrays become base64.
// A value reached a second time (a cycle or a shared object) is written once and then marked.
const toJson = (value: unknown): unknown => {
  const seen = new WeakSet<object>()
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') {
      return item.toString()
    }

    if (item instanceof Uint8Array) {
      return figma.base64Encode(item)
    }

    if (typeof item !== 'object' || item === null) {
      return item
    }

    if (isSceneNode(item)) {
      return { id: item.id, name: 'name' in item ? item.name : '', type: item.type }
    }

    if (seen.has(item)) {
      return '[already serialized]'
    }

    seen.add(item)
    return item
  })

  return json === undefined ? null : JSON.parse(json)
}

const describeError = (error: unknown): { message: string; stack?: string } =>
  error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) }

// A PNG starts with an 8-byte signature and the IHDR chunk, whose width and height are big-endian 32-bit integers
// at byte offsets 16 and 20.
const pngSize = (bytes: Uint8Array): { width: number; height: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  return { width: view.getUint32(16), height: view.getUint32(20) }
}

const run = async (code: string): Promise<Result> => {
  const logs: string[] = []
  const write = (...args: unknown[]): void => {
    logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(toJson(arg)))).join(' '))
  }
  const capture = { log: write, info: write, warn: write, error: write }

  try {
    const script = new AsyncFunction('figma', 'console', code)
    const value = await script(figma, capture)
    figma.commitUndo()

    return { ok: true, value: toJson(value), logs }
  } catch (error) {
    figma.commitUndo()

    return { ok: false, error: describeError(error), logs }
  }
}

const exportPng = async (nodeId: string, scale: number): Promise<Result> => {
  try {
    const node = await figma.getNodeByIdAsync(nodeId)

    if (node === null || !('exportAsync' in node)) {
      throw new Error(`Node ${nodeId} does not exist or cannot be exported`)
    }

    const bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } })

    return { ok: true, value: { base64: figma.base64Encode(bytes), ...pngSize(bytes) }, logs: [] }
  } catch (error) {
    return { ok: false, error: describeError(error), logs: [] }
  }
}

const isRequest = (message: unknown): message is IRequest =>
  typeof message === 'object' && message !== null && 'type' in message && message.type === 'request'

figma.showUI(__html__, { ...UI_SIZE, themeColors: true })

figma.ui.onmessage = async (message: unknown) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'saveToken') {
    await figma.clientStorage.setAsync(TOKEN_KEY, 'token' in message ? message.token : null)
    return
  }

  if (!isRequest(message)) {
    return
  }

  const { command } = message
  const result = command.kind === 'run' ? await run(command.code) : await exportPng(command.nodeId, command.scale)
  figma.ui.postMessage({ type: 'response', id: message.id, result })
}

void figma.clientStorage.getAsync(TOKEN_KEY).then((token: unknown) => {
  figma.ui.postMessage({
    type: 'init',
    token: typeof token === 'string' ? token : null,
    file: { key: figma.fileKey ?? null, name: figma.root.name },
  })
})
