import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const TOKEN_DIRECTORY = join(homedir(), '.figma-mcp-bridge')
export const TOKEN_PATH = join(TOKEN_DIRECTORY, 'token')

// 32 random bytes is 256 bits, the size of a symmetric key that cannot be guessed over a local socket.
const TOKEN_BYTES = 32
const TOKEN_FORMAT = /^[0-9a-f]{64}$/

// Permission bits that give the group or other accounts any access.
const SHARED_PERMISSIONS = 0o077

const recovery = (directory: string): string =>
  `Delete ${directory} to have a new token created, then paste the new token into the Figma plugin.`

// The token is created once and kept, because the plugin stores it in Figma after it is pasted in; a new token on
// every start would mean pasting it again after every restart.
export const loadToken = async (directory: string): Promise<string> => {
  const path = join(directory, 'token')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  assertPrivate(await lstat(directory), directory, 'directory', directory)

  const existing = await readToken(directory, path)

  if (existing !== null) {
    return existing
  }

  // Write the token completely to a private temporary file, then publish it under the real name with link(), which
  // fails instead of overwriting. Another session never sees a partly written token, and when two sessions start at
  // once the loser reads the winner's file.
  const token = randomBytes(TOKEN_BYTES).toString('hex')
  const temporary = join(directory, `token.${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(temporary, `${token}\n`, { mode: 0o600, flag: 'wx' })

  try {
    await link(temporary, path)
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) {
      throw error
    }

    const winner = await readToken(directory, path)

    if (winner === null) {
      throw new Error(`The token file ${path} disappeared while it was being created. ${recovery(directory)}`)
    }

    return winner
  } finally {
    await unlink(temporary)
  }

  return token
}

const readToken = async (directory: string, path: string): Promise<string | null> => {
  let handle

  try {
    // O_NOFOLLOW refuses a symbolic link in place of the file.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return null
    }

    if (hasCode(error, 'ELOOP')) {
      throw new Error(`The token file ${path} is a symbolic link. ${recovery(directory)}`)
    }

    throw error
  }

  try {
    const stats = await handle.stat()
    assertPrivate(stats, path, 'file', directory)
    const token = (await handle.readFile('utf8')).trim()

    if (!TOKEN_FORMAT.test(token)) {
      throw new Error(`The token file ${path} does not hold a token this server created. ${recovery(directory)}`)
    }

    return token
  } finally {
    await handle.close()
  }
}

const assertPrivate = (
  stats: { isFile(): boolean; isDirectory(): boolean; uid: number; mode: number },
  path: string,
  kind: 'directory' | 'file',
  directory: string
): void => {
  if (process.getuid === undefined) {
    throw new Error('The token file needs POSIX file ownership and permissions; Windows is not supported')
  }

  const isExpectedKind = kind === 'file' ? stats.isFile() : stats.isDirectory()

  if (!isExpectedKind) {
    throw new Error(`${path} is not a regular ${kind}. ${recovery(directory)}`)
  }

  if (stats.uid !== process.getuid()) {
    throw new Error(`${path} belongs to another account. ${recovery(directory)}`)
  }

  // Tightening the mode now would not take back a token another account may already have read.
  if ((stats.mode & SHARED_PERMISSIONS) !== 0) {
    throw new Error(`${path} is readable by other accounts, so its token may be exposed. ${recovery(directory)}`)
  }
}

export const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code
