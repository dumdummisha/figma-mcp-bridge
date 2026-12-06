#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { Bridge } from './bridge.js'
import { BRIDGE_PORT } from './protocol.js'
import { createServer, SERVE_OPTIONS } from './server.js'
import { loadToken, TOKEN_DIRECTORY } from './token.js'

const main = async (): Promise<void> => {
  const bridge = new Bridge(await loadToken(TOKEN_DIRECTORY), BRIDGE_PORT)
  // The MCP connection comes up at once; until the bridge has joined or become the hub, the tools say it is connecting.
  const handle = serveStdio(() => createServer(bridge), SERVE_OPTIONS)
  void bridge.start()

  let isShuttingDown = false

  // Claude Code stops a server with SIGINT, SIGTERM 100 ms later and SIGKILL 400 ms after that; OpenCode closes stdin,
  // sends SIGTERM 2 s later and never SIGKILL. Closing the hub frees the port for the next session to take over.
  const shutdown = (): void => {
    if (isShuttingDown) {
      return
    }

    isShuttingDown = true
    void Promise.all([handle.close(), bridge.close()]).then(() => process.exit(0))
  }

  process.stdin.on('close', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((error: unknown) => {
  process.stderr.write(`figma-mcp-bridge failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
