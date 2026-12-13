#!/usr/bin/env node
import { runCli, serveOverStdio } from '@dumdummisha/mcp-kit'

import { readFigmaAppNap } from './app-nap.js'
import { Bridge } from './bridge.js'
import { BRIDGE_PORT } from './protocol.js'
import { FigmaApi } from './rest/api.js'
import { cacheDirectory, FIGMA_API_BASE } from './rest/config.js'
import { FigmaFiles } from './rest/files.js'
import { figmaSignIn } from './rest/sign-in.js'
import { createServer } from './server.js'
import { loadToken, TOKEN_DIRECTORY } from './token.js'

// FIGMA_CACHE_DIR is read on every call, so a bad value fails the reading tools with its fix instead of the start.
const cache = (): string => cacheDirectory(process.env.FIGMA_CACHE_DIR)

const serve = (): void => {
  // The reading tools' token: figma_login stores it and every request reads it, so a new one needs no restart.
  const signIn = figmaSignIn(FIGMA_API_BASE)

  const files = new FigmaFiles({
    api: new FigmaApi({ baseUrl: FIGMA_API_BASE, signIn, cacheDirectory: cache }),
    workingDirectory: process.cwd(),
    cacheDirectory: cache,
  })

  // The MCP connection and the shutdown handlers come next, so discovery never waits on the bridge token; until it is
  // loaded and the bridge has joined or become the hub, the bridge tools say what they wait for. Shutdown closes the
  // hub, which frees the port for the next session to take over, and the sign-in, which ends an attempt it owns.
  const bridge = new Bridge((signal) => loadToken(TOKEN_DIRECTORY, signal), BRIDGE_PORT)

  serveOverStdio(() => createServer(bridge, files, signIn, () => readFigmaAppNap()), {
    close: async () => {
      await Promise.all([bridge.close(), signIn.close()])
    },
  })

  void bridge.start()
}

await runCli({ serve })
