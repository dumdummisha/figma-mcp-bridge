#!/usr/bin/env node
import { runCli, serveOverStdio } from '@dumdummisha/mcp-kit'

import { Bridge } from './bridge.js'
import { BRIDGE_PORT } from './protocol.js'
import { FigmaApi } from './rest/api.js'
import { cacheDirectory, FIGMA_API_BASE } from './rest/config.js'
import { FigmaFiles } from './rest/files.js'
import { personalAccessToken } from './rest/token.js'
import { createServer, loadGuide } from './server.js'
import { loadToken, TOKEN_DIRECTORY } from './token.js'

// The reading tools' token; `login` stores it and every request reads it, so a new one needs no restart.
const token = personalAccessToken(FIGMA_API_BASE)

// FIGMA_CACHE_DIR is read on every call, so a bad value fails the reading tools with its fix instead of the start.
const cache = (): string => cacheDirectory(process.env.FIGMA_CACHE_DIR)

const serve = async (): Promise<void> => {
  // The guides ship in the package and every connection's server attaches them, so they are loaded before serving.
  const skills = await loadGuide()

  const files = new FigmaFiles({
    api: new FigmaApi({ baseUrl: FIGMA_API_BASE, readToken: token.read, cacheDirectory: cache }),
    workingDirectory: process.cwd(),
    cacheDirectory: cache,
  })

  // The MCP connection and the shutdown handlers come next, so discovery never waits on the bridge token; until it is
  // loaded and the bridge has joined or become the hub, the bridge tools say what they wait for. Shutdown closes the
  // hub, which frees the port for the next session to take over.
  const bridge = new Bridge((signal) => loadToken(TOKEN_DIRECTORY, signal), BRIDGE_PORT)

  serveOverStdio(() => createServer(bridge, { files, tokenStatus: token.status }, skills), {
    close: () => bridge.close(),
  })

  void bridge.start()
}

await runCli({ serve, commands: { login: () => token.login() } })
