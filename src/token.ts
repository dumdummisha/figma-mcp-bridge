import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { createPrivateFile, errorMessage, stateDirectory, UnsafePrivateFileError } from '@dumdummisha/mcp-kit'

export const TOKEN_DIRECTORY = stateDirectory('figma-mcp-bridge')
export const TOKEN_PATH = join(TOKEN_DIRECTORY, 'token')

// 32 random bytes is 256 bits, the size of a symmetric key that cannot be guessed over a local socket.
const TOKEN_BYTES = 32
const TOKEN_FORMAT = /^[0-9a-f]{64}$/

// Whether a value has the bridge token's shape, so a pasted bridge token is recognised wherever it does not belong.
export const isBridgeTokenFormat = (value: string): boolean => TOKEN_FORMAT.test(value)

const recovery = (directory: string): string =>
  `Stop every agent session that runs misha-figma (each keeps the token it read), delete ${directory} to have ` +
  'a new token created, then paste the new token into the Figma plugin.'

// The token is created once and kept, because the plugin stores it in Figma after it is pasted in; a new token on
// every start would mean pasting it again after every restart. Aborting `signal` stops the access list check's child
// process; a temporary file this load created is still removed before it settles.
export const loadToken = async (directory: string, signal: AbortSignal): Promise<string> => {
  const path = join(directory, 'token')

  const content = await createPrivateFile(path, `${randomBytes(TOKEN_BYTES).toString('hex')}\n`, {
    signal,
    recovery: () => recovery(directory),
  }).catch((error: unknown) => {
    if (error instanceof UnsafePrivateFileError) {
      throw error
    }

    // The bridge reads the token only when it starts, so a correction takes effect after a restart.
    throw new Error(
      `${errorMessage(error)}. Correct that, then restart the agent session so the bridge loads its token again.`,
      { cause: error }
    )
  })

  const token = content.trim()

  if (!isBridgeTokenFormat(token)) {
    throw new Error(`The token file ${path} does not hold a token this server created. ${recovery(directory)}`)
  }

  return token
}
