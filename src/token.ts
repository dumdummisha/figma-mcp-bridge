import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const TOKEN_DIRECTORY = join(homedir(), '.figma-mcp-bridge')
export const TOKEN_PATH = join(TOKEN_DIRECTORY, 'token')

// 32 random bytes is 256 bits, the size of a symmetric key that cannot be guessed over a local socket.
const TOKEN_BYTES = 32
const TOKEN_FORMAT = /^[0-9a-f]{64}$/

// Permission bits that give the group or other accounts any access.
const SHARED_PERMISSIONS = 0o077

const recovery = (directory: string): string =>
  `Stop every agent session that runs figma-mcp-bridge (each keeps the token it read), delete ${directory} to have ` +
  'a new token created, then paste the new token into the Figma plugin.'

// The token is created once and kept, because the plugin stores it in Figma after it is pasted in; a new token on
// every start would mean pasting it again after every restart.
export const loadToken = async (directory: string): Promise<string> => {
  const path = join(directory, 'token')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  assertPrivate(await lstat(directory), directory, 'directory', directory)
  await assertNoAccessList(directory, directory)

  const existing = await readToken(directory, path)

  if (existing !== null) {
    return existing
  }

  // Write the token completely to a private temporary file, then publish it under the real name with link(), which
  // fails instead of overwriting. Another session never sees a partly written token, and when two sessions start at
  // once the loser reads the winner's file.
  const token = randomBytes(TOKEN_BYTES).toString('hex')
  const temporary = join(directory, `token.${randomBytes(8).toString('hex')}.tmp`)
  const file = await open(temporary, 'wx', 0o600)

  // The exclusive open made the temporary file this session's own, so it is removed however publishing ends.
  try {
    await file.writeFile(`${token}\n`).finally(() => file.close())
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
    // O_NOFOLLOW refuses a symbolic link in place of the file; O_NONBLOCK keeps a FIFO from blocking the open, so it
    // reaches the regular-file check below.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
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
    await assertNoAccessList(path, directory)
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

// Mode bits do not tell the whole story: an access control list can grant another account access to a file whose mode
// is 0600. `ls -lde` (macOS) prints each ACL entry on its own line; an entry that allows anything is refused. Deny
// entries, such as the "group:everyone deny delete" macOS puts on home folders, grant nothing. On Linux `ls -ld` marks a
// file with an ACL by a "+" after the mode, and any ACL there is refused.
const assertNoAccessList = async (path: string, directory: string): Promise<void> => {
  const isMac = process.platform === 'darwin'
  const { stdout } = await promisify(execFile)('/bin/ls', [isMac ? '-lde' : '-ld', path])
  const [modeLine = '', ...entries] = stdout.trimEnd().split('\n')
  const grantsAccess = isMac ? entries.some((entry) => / allow /.test(entry)) : /^\S+\+/.test(modeLine)

  if (grantsAccess) {
    throw new Error(`${path} has an access control list that can give other accounts access. ${recovery(directory)}`)
  }
}

export const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code
