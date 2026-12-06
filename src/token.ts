import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const TOKEN_PATH = join(homedir(), '.figma-mcp-bridge', 'token')

// 32 random bytes is 256 bits, the size of a symmetric key that cannot be guessed over a local socket.
const TOKEN_BYTES = 32

// The token is created once and kept, because the plugin stores it in Figma after it is pasted in; a new token on
// every start would mean pasting it again after every restart.
export const loadToken = async (): Promise<string> => {
  const existing = await readToken()

  if (existing !== null) {
    return existing
  }

  const token = randomBytes(TOKEN_BYTES).toString('hex')

  await mkdir(join(homedir(), '.figma-mcp-bridge'), { recursive: true, mode: 0o700 })

  try {
    await writeFile(TOKEN_PATH, `${token}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    // Another session created the file between the read and this write; its token is the one to use.
    if (hasCode(error, 'EEXIST')) {
      return loadToken()
    }

    throw error
  }

  await chmod(TOKEN_PATH, 0o600)

  return token
}

const readToken = async (): Promise<string | null> => {
  try {
    const token = (await readFile(TOKEN_PATH, 'utf8')).trim()

    if (token.length === 0) {
      throw new Error(`The token file ${TOKEN_PATH} is empty; delete it to have a new one created`)
    }

    return token
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return null
    }

    throw error
  }
}

export const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code
