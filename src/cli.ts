#!/usr/bin/env node
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { Bridge } from './bridge.js'
import { BRIDGE_PORT } from './protocol.js'
import { createServer, loadServedSkills, SERVE_OPTIONS } from './server.js'
import { loadToken, TOKEN_DIRECTORY } from './token.js'

// The guide ships in the package and every connection's server attaches it, so it is loaded before serving.
const skills = await loadServedSkills()

// The MCP connection and the shutdown handlers come next, so discovery never waits on the token; until the token is
// loaded and the bridge has joined or become the hub, the tools say what it is waiting for.
const bridge = new Bridge((signal) => loadToken(TOKEN_DIRECTORY, signal), BRIDGE_PORT)
const transport = new StdioServerTransport()
const handle = serveStdio(() => createServer(bridge, skills), { ...SERVE_OPTIONS, transport })
let isShuttingDown = false

// Handle EOF and signals once; closing the hub frees the port for the next session to take over.
const shutdown = (): void => {
  if (isShuttingDown) {
    return
  }

  isShuttingDown = true
  void Promise.all([handle.close(), bridge.close()]).then(() => process.exit(0))
}

// The transport closes itself on stdin's end or close, a stdout write error and a read buffer overflow; serveStdio
// sets onclose for its own teardown, so the process shutdown is chained after it.
const closeConnection = transport.onclose

transport.onclose = () => {
  closeConnection?.()
  shutdown()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
void bridge.start()
