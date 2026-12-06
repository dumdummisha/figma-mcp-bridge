import { createServer, type Server, type Socket } from 'node:net'

import { type WebSocket, WebSocketServer } from 'ws'

import { createNonce, createProof } from '../src/handshake.js'

interface IListener {
  port: number
  close: () => Promise<void>
}

// Resolves with the port the server bound while it holds it, and rejects on a bind error.
export const boundPort = (server: Server | WebSocketServer): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.once('listening', () => {
      server.off('error', reject)
      const address = server.address()

      if (typeof address === 'object' && address !== null) {
        resolve(address.port)
      } else {
        reject(new Error('The server is not listening on a TCP port'))
      }
    })
  })

// Accepts connections on 127.0.0.1 and never answers, like a program squatting on the port.
export const listenSilently = async (): Promise<IListener & { connections: () => number }> => {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => sockets.add(socket))
  server.listen(0, '127.0.0.1')
  const port = await boundPort(server)

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve())

      for (const socket of sockets) {
        socket.destroy()
      }
    })

  return { port, close, connections: () => sockets.size }
}

// Sends a challenge and answers every hello with a welcome whose proof is made up, recording the hellos it receives.
export const listenAsImpostor = async (): Promise<IListener & { hellos: unknown[] }> => {
  const impostor = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const port = await boundPort(impostor)
  const hellos: unknown[] = []
  impostor.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'challenge', nonce: createNonce() }))
    socket.on('message', (data) => {
      hellos.push(JSON.parse(data.toString()))
      socket.send(JSON.stringify({ type: 'welcome', proof: createNonce() }))
    })
  })

  const close = (): Promise<void> => new Promise((resolve) => impostor.close(() => resolve()))

  return { port, hellos, close }
}

// Completes the hub side of the handshake with `token`, then records what each agent sends and never answers.
export const listenAsSilentHub = async (
  token: string
): Promise<IListener & { received: unknown[]; agents: WebSocket[] }> => {
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const port = await boundPort(hub)
  const received: unknown[] = []
  const agents: WebSocket[] = []
  hub.on('connection', (socket) => {
    const hubNonce = createNonce()
    socket.send(JSON.stringify({ type: 'challenge', nonce: hubNonce }))
    socket.once('message', (data) => {
      const hello = JSON.parse(data.toString()) as { nonce: string }
      socket.send(JSON.stringify({ type: 'welcome', proof: createProof(token, 'hub', hubNonce, hello.nonce) }))
      agents.push(socket)
      socket.on('message', (message) => received.push(JSON.parse(message.toString())))
    })
  })

  const close = (): Promise<void> => new Promise((resolve) => hub.close(() => resolve()))

  return { port, received, agents, close }
}
