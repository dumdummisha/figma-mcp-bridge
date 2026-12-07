#!/usr/bin/env node
import { serveOverStdio } from '@dumdummisha/mcp-kit'

import { Bridge } from './bridge.js'
import { BRIDGE_PORT } from './protocol.js'
import { createServer, loadGuide } from './server.js'
import { loadToken, TOKEN_DIRECTORY } from './token.js'

// The guide ships in the package and every connection's server attaches it, so it is loaded before serving.
const skills = await loadGuide()

// The MCP connection and the shutdown handlers come next, so discovery never waits on the token; until the token is
// loaded and the bridge has joined or become the hub, the tools say what it is waiting for. Shutdown closes the hub,
// which frees the port for the next session to take over.
const bridge = new Bridge((signal) => loadToken(TOKEN_DIRECTORY, signal), BRIDGE_PORT)

serveOverStdio(() => createServer(bridge, skills), { close: () => bridge.close() })
void bridge.start()
