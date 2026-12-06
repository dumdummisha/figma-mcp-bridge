// Runs in Figma's plugin sandbox. It has the Plugin API but no network; the UI iframe (ui.html) holds the socket to
// the bridge server and relays each message here. The token stays in the sandbox: the UI asks it for handshake
// proofs instead (src/handshake.ts describes the handshake).

import { hmacSha256Hex } from './hmac'

type Command = { kind: 'run'; code: string } | { kind: 'export'; nodeId: string; scale: number }

type Result =
  | { ok: true; value: unknown; logs: string[] }
  | { ok: false; error: { message: string; stack?: string }; logs: string[] }

type AsyncFunctionConstructor = new (...parameters: string[]) => (...args: unknown[]) => Promise<unknown>

const TOKEN_KEY = 'bridgeToken'
const HEX_SECRET = /^[0-9a-f]{64}$/

// The plugin window only shows the connection status and the token field; this is the size that fits them.
const UI_SIZE = { width: 300, height: 136 }

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as AsyncFunctionConstructor

// Whether a command is running. One command runs at a time, so each run's edits form their own undo step.
let isBusy = false

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const isNode = (value: Record<string, unknown>): boolean =>
  typeof value.id === 'string' && typeof value.type === 'string' && typeof value.removed === 'boolean'

// Nodes are live proxies that cannot cross postMessage, so they become references. Values follow JSON.stringify's
// rules otherwise (toJSON is called once per value, with its key), except that a Uint8Array becomes base64, a bigint a
// decimal string, and a reference back to an object that contains it "[circular]". An object reached twice without a
// cycle is written both times. undefined, a function or a symbol becomes undefined, which the caller omits.
const toJson = (value: unknown, key: string, ancestors: Set<object>): unknown => {
  // Read toJSON once, as JSON.stringify does, so a getter cannot hand back a different value on a second read.
  const toJSON: unknown = isRecord(value) ? value.toJSON : undefined
  const item = typeof toJSON === 'function' ? (toJSON as (key: string) => unknown).call(value, key) : value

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
    // Walk an array by index, as JSON does; its own properties (even one named "map") are not elements.
    if (Array.isArray(item)) {
      const elements: unknown[] = []

      for (let index = 0; index < item.length; index++) {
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
const serialize = (value: unknown): unknown => toJson(value, '', new Set()) ?? null

// A script can throw anything, including values that cannot be turned into text.
const describeError = (error: unknown): { message: string; stack?: string } => {
  try {
    if (error instanceof Error) {
      return { message: String(error.message), stack: typeof error.stack === 'string' ? error.stack : undefined }
    }

    return { message: String(error) }
  } catch {
    return { message: 'The script threw a value that cannot be converted to text' }
  }
}

// A PNG starts with an 8-byte signature and the IHDR chunk, whose width and height are big-endian 32-bit integers
// at byte offsets 16 and 20.
const pngSize = (bytes: Uint8Array): { width: number; height: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  return { width: view.getUint32(16), height: view.getUint32(20) }
}

const run = async (code: string): Promise<Result> => {
  const logs: string[] = []
  const write = (...args: unknown[]): void => {
    logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(serialize(arg)))).join(' '))
  }
  const capture = { log: write, info: write, warn: write, error: write }
  let result: Result

  try {
    const script = new AsyncFunction('figma', 'console', code)
    result = { ok: true, value: serialize(await script(figma, capture)), logs }
  } catch (error) {
    result = { ok: false, error: describeError(error), logs }
  }

  // Close the run's undo step once, whether it succeeded or not; a failure here is reported only when the script
  // itself succeeded, so it never hides the script's own error.
  try {
    figma.commitUndo()
  } catch (error) {
    if (result.ok) {
      result = { ok: false, error: describeError(error), logs }
    }
  }

  return result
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

const parseCommand = (value: unknown): Command | null => {
  if (!isRecord(value)) {
    return null
  }

  if (value.kind === 'run' && typeof value.code === 'string') {
    return { kind: 'run', code: value.code }
  }

  if (value.kind === 'export' && typeof value.nodeId === 'string' && typeof value.scale === 'number') {
    return { kind: 'export', nodeId: value.nodeId, scale: value.scale }
  }

  return null
}

const execute = async (command: Command): Promise<Result> => {
  if (isBusy) {
    return {
      ok: false,
      error: { message: 'Another command is still running in this file; try again when it has finished' },
      logs: [],
    }
  }

  isBusy = true

  try {
    return command.kind === 'run' ? await run(command.code) : await exportPng(command.nodeId, command.scale)
  } finally {
    isBusy = false
  }
}

const readToken = async (): Promise<string | null> => {
  const token: unknown = await figma.clientStorage.getAsync(TOKEN_KEY)

  return typeof token === 'string' && HEX_SECRET.test(token) ? token : null
}

const prove = async (hubNonce: string, clientNonce: string): Promise<void> => {
  const token = await readToken()

  if (token === null) {
    figma.ui.postMessage({ type: 'proof', clientNonce, proof: null, hubProof: null })
    return
  }

  figma.ui.postMessage({
    type: 'proof',
    clientNonce,
    proof: hmacSha256Hex(token, `plugin\n${hubNonce}\n${clientNonce}`),
    hubProof: hmacSha256Hex(token, `hub\n${hubNonce}\n${clientNonce}`),
  })
}

const saveToken = async (token: string): Promise<void> => {
  if (!HEX_SECRET.test(token)) {
    figma.ui.postMessage({ type: 'tokenInvalid' })
    return
  }

  await figma.clientStorage.setAsync(TOKEN_KEY, token)
  figma.ui.postMessage({ type: 'tokenSaved' })
}

const handle = async (message: Record<string, unknown>): Promise<void> => {
  if (message.type === 'saveToken' && typeof message.token === 'string') {
    await saveToken(message.token)
    return
  }

  if (
    message.type === 'prove' &&
    typeof message.hubNonce === 'string' &&
    HEX_SECRET.test(message.hubNonce) &&
    typeof message.clientNonce === 'string' &&
    HEX_SECRET.test(message.clientNonce)
  ) {
    await prove(message.hubNonce, message.clientNonce)
    return
  }

  if (message.type !== 'request' || typeof message.id !== 'string') {
    return
  }

  const command = parseCommand(message.command)
  const result: Result =
    command === null
      ? { ok: false, error: { message: 'The plugin received a malformed command' }, logs: [] }
      : await execute(command)

  figma.ui.postMessage({ type: 'response', id: message.id, result })
}

figma.showUI(__html__, { ...UI_SIZE, themeColors: true })

figma.ui.onmessage = async (message: unknown) => {
  if (!isRecord(message)) {
    return
  }

  try {
    await handle(message)
  } catch (error) {
    // Anything the handlers did not turn into a result still gets an answer, so the caller does not wait for nothing.
    // The other handlers fail only when Figma's plugin storage does, which the UI reports.
    if (message.type !== 'request') {
      figma.ui.postMessage({ type: 'storageError', message: describeError(error).message })
    } else if (typeof message.id === 'string') {
      figma.ui.postMessage({
        type: 'response',
        id: message.id,
        result: { ok: false, error: describeError(error), logs: [] },
      })
    }
  }
}

readToken().then(
  (token) => {
    figma.ui.postMessage({
      type: 'init',
      hasToken: token !== null,
      file: { key: figma.fileKey ?? null, name: figma.root.name },
    })
  },
  (error: unknown) => figma.ui.postMessage({ type: 'storageError', message: describeError(error).message })
)
