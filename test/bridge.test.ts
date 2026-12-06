import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { Bridge, Hub } from '../src/bridge.js'
import { BRIDGE_PORT, type CommandResult } from '../src/protocol.js'

const TOKEN = 'test-token'
const TIMEOUT_MS = 2000

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer()

    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })

const startHub = async (): Promise<{ hub: Hub; port: number }> => {
  const hub = new Hub(TOKEN)
  const port = await hub.listen(0)
  cleanups.push(() => hub.close())

  return { hub, port }
}

const startBridge = async (port: number): Promise<Bridge> => {
  const bridge = new Bridge(TOKEN, port)
  await bridge.start()
  cleanups.push(() => bridge.close())

  return bridge
}

// A stand-in for the Figma plugin: it authenticates, then answers every request with `answer`.
const connectPlugin = (
  port: number,
  fileKey: string | null,
  answer: (command: unknown) => CommandResult | null = () => ({ ok: true, value: 'done', logs: [] })
): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`)
    cleanups.push(() => socket.terminate())
    socket.once('error', reject)
    socket.once('open', () =>
      socket.send(
        JSON.stringify({ type: 'hello', role: 'plugin', token: TOKEN, file: { key: fileKey, name: 'Design' } })
      )
    )
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as { type: string; id: string; command: unknown }

      if (message.type === 'welcome') {
        resolve(socket)
        return
      }

      const result = answer(message.command)

      if (result !== null) {
        socket.send(JSON.stringify({ type: 'response', id: message.id, result }))
      }
    })
  })

const closeCode = (socket: WebSocket): Promise<number> =>
  new Promise((resolve) => socket.once('close', (code) => resolve(code)))

describe('Hub', () => {
  it('forwards a command to the connected plugin and returns its result', async () => {
    const { hub, port } = await startHub()
    await connectPlugin(port, 'file-1', (command) => ({ ok: true, value: command, logs: ['ran'] }))

    const result = await hub.request(null, { kind: 'run', code: 'return 1' })

    expect(result).toEqual({ ok: true, value: { kind: 'run', code: 'return 1' }, logs: ['ran'] })
  })

  it('closes a socket whose hello carries the wrong token', async () => {
    const { port } = await startHub()
    const socket = new WebSocket(`ws://127.0.0.1:${port}`)
    cleanups.push(() => socket.terminate())

    socket.once('open', () => socket.send(JSON.stringify({ type: 'hello', role: 'agent', token: 'wrong' })))

    expect(await closeCode(socket)).toBe(4001)
  })

  it('refuses a connection from a web page origin', async () => {
    const { port } = await startHub()
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'https://example.com' } })
    // The refused handshake also surfaces as an error event; the status code is what this test checks.
    socket.on('error', () => undefined)

    const status = await new Promise<number | undefined>((resolve) =>
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode))
    )

    expect(status).toBe(401)
  })

  it('reports when no file is connected', async () => {
    const { hub } = await startHub()

    const result = await hub.request(null, { kind: 'run', code: '' })

    expect(result.ok).toBe(false)
  })

  it('asks for a session when several files are connected, and routes by session', async () => {
    const { hub, port } = await startHub()
    await connectPlugin(port, 'file-1', () => ({ ok: true, value: 'one', logs: [] }))
    await connectPlugin(port, 'file-2', () => ({ ok: true, value: 'two', logs: [] }))
    const second = hub.sessions().find((session) => session.file.key === 'file-2')

    const ambiguous = await hub.request(null, { kind: 'run', code: '' })
    const routed = await hub.request(second?.session ?? '', { kind: 'run', code: '' })

    expect(ambiguous.ok).toBe(false)
    expect(routed).toEqual({ ok: true, value: 'two', logs: [] })
  })

  it('replaces the session of a plugin that reconnects from the same file', async () => {
    const { hub, port } = await startHub()
    const first = await connectPlugin(port, 'file-1')
    const replaced = closeCode(first)

    await connectPlugin(port, 'file-1')

    expect(await replaced).toBe(4002)
    expect(hub.sessions()).toHaveLength(1)
  })

  it('fails a pending request when its plugin disconnects', async () => {
    const { hub, port } = await startHub()
    const plugin = await connectPlugin(port, 'file-1', () => null)

    const pending = hub.request(null, { kind: 'run', code: '' })
    plugin.close()

    expect((await pending).ok).toBe(false)
  })
})

describe('Bridge', () => {
  it('lets a second session reach the plugin through the first one, and take over when it exits', async () => {
    const port = await freePort()
    const first = await startBridge(port)
    const second = await startBridge(port)
    await connectPlugin(port, 'file-1')

    const throughHub = await second.request(null, { kind: 'run', code: '' }, TIMEOUT_MS)
    await first.close()
    await expect.poll(() => second.role, { timeout: TIMEOUT_MS }).toBe('hub')

    expect(throughHub).toEqual({ ok: true, value: 'done', logs: [] })
  })

  it('reports a timeout when Figma does not answer in time', async () => {
    const port = await freePort()
    const bridge = await startBridge(port)
    await connectPlugin(port, 'file-1', () => null)

    const result = await bridge.request(null, { kind: 'run', code: '' }, 50)

    expect(result.ok).toBe(false)
  })
})

describe('Plugin contract', () => {
  it('uses the server port in the manifest and the plugin UI', () => {
    const manifest = JSON.parse(readFileSync('plugin/manifest.json', 'utf8')) as {
      networkAccess: { devAllowedDomains: string[] }
    }
    const ui = readFileSync('plugin/ui.html', 'utf8')

    expect(manifest.networkAccess.devAllowedDomains).toEqual([
      `http://localhost:${BRIDGE_PORT}`,
      `ws://localhost:${BRIDGE_PORT}`,
    ])
    expect(ui).toContain(`const PORT = ${BRIDGE_PORT}`)
  })
})
