import { WebSocket } from 'ws'

import { serialize } from '../plugin/src/serialize.js'
import { createNonce, createProof, isValidProof } from '../src/handshake.js'
import { type CommandResult } from '../src/protocol.js'
import { type FakeFigma } from './figma-document.js'

type AsyncFunctionConstructor = new (...parameters: string[]) => (...args: unknown[]) => Promise<unknown>

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as AsyncFunctionConstructor

export interface IStandInCommand {
  kind: 'run' | 'export'
  code?: string
  nodeId?: string
  scale?: number
}

// A stand-in for the Figma plugin on a real socket: it proves the token, registers a file, and runs each command the
// way plugin/src/code.ts does, scripts as the body of an async function given `figma` and `console`, with the plugin's
// own serializer, and exports through the node's exportAsync. `figma` is a fake Plugin API (test/figma-document.ts),
// and `commands` records what arrived, so a test sees one command per export.
export const connectFigmaStandIn = async (
  port: number,
  token: string,
  figma: FakeFigma,
  onCleanup: (cleanup: () => void) => void
): Promise<{ commands: IStandInCommand[] }> => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`)
  onCleanup(() => socket.terminate())
  const commands: IStandInCommand[] = []

  await new Promise<void>((resolve, reject) => {
    const clientNonce = createNonce()
    let hubNonce = ''

    const onMessage = (data: Buffer): void => {
      const message = JSON.parse(data.toString()) as { type: string; nonce: string; proof: string }

      if (message.type === 'challenge') {
        hubNonce = message.nonce
        const proof = createProof(token, 'plugin', hubNonce, clientNonce)
        socket.send(JSON.stringify({ type: 'hello', role: 'plugin', nonce: clientNonce, proof }))
        return
      }

      if (message.type === 'welcome' && isValidProof(message.proof, token, 'hub', hubNonce, clientNonce)) {
        socket.off('message', onMessage)
        resolve()
      }
    }

    socket.on('message', onMessage)
    socket.once('error', reject)
  })

  await new Promise<void>((resolve) => {
    socket.once('message', () => resolve())
    socket.send(JSON.stringify({ type: 'register', file: { key: 'design-file', name: 'Design' } }))
  })

  const run = async (code: string): Promise<CommandResult> => {
    const logs: string[] = []
    const write = (...args: unknown[]): void => void logs.push(args.map(String).join(' '))

    try {
      const value = await new AsyncFunction('figma', 'console', code)(figma, { log: write, info: write })

      return { ok: true, value: serialize(value), logs }
    } catch (error) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) }, logs }
    }
  }

  const exportPng = async (nodeId: string): Promise<CommandResult> => {
    try {
      const node = await figma.getNodeByIdAsync(nodeId)

      if (node === null || typeof node.exportAsync !== 'function') {
        throw new Error(`Node ${nodeId} does not exist or cannot be exported`)
      }

      const bytes = (await node.exportAsync()) as Uint8Array
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const value = {
        base64: Buffer.from(bytes).toString('base64'),
        width: view.getUint32(16),
        height: view.getUint32(20),
      }

      return { ok: true, value, logs: [] }
    } catch (error) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) }, logs: [] }
    }
  }

  socket.on('message', (data) => {
    const message = JSON.parse(data.toString()) as { id: string; command: IStandInCommand }
    const { command } = message
    commands.push(command)

    const result = command.kind === 'run' ? run(command.code ?? '') : exportPng(command.nodeId ?? '')

    void result.then((answer) => socket.send(JSON.stringify({ type: 'response', id: message.id, result: answer })))
  })

  return { commands }
}
