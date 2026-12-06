import { execFile } from 'node:child_process'
import { chmod, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadToken } from '../src/token.js'

const directories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()

  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

// A signal for loads no test cancels.
const UNCANCELLED = new AbortController().signal

// A private parent folder, with the token directory inside it not yet created.
const tokenDirectory = async (): Promise<string> => {
  const parent = await mkdtemp(join(tmpdir(), 'figma-bridge-token-'))
  directories.push(parent)

  return join(parent, 'bridge')
}

describe('loadToken', () => {
  it('creates one private token and returns it on every later start', async () => {
    const directory = await tokenDirectory()

    const created = await loadToken(directory, UNCANCELLED)
    const loaded = await loadToken(directory, UNCANCELLED)

    expect(created).toMatch(/^[0-9a-f]{64}$/)
    expect(loaded).toBe(created)
    expect((await stat(join(directory, 'token'))).mode & 0o777).toBe(0o600)
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
  })

  it('gives every session the same token when they start at once', async () => {
    const directory = await tokenDirectory()

    const tokens = await Promise.all(Array.from({ length: 20 }, () => loadToken(directory, UNCANCELLED)))

    expect(new Set(tokens).size).toBe(1)
    expect((await readFile(join(directory, 'token'), 'utf8')).trim()).toBe(tokens[0])
  })

  it('removes its temporary file when writing the token fails', async () => {
    // Arrange - every file handle's writeFile fails once, as on a full disk
    const directory = await tokenDirectory()
    const probe = await open(join(dirname(directory), 'probe'), 'w')
    const fileHandle = Object.getPrototypeOf(probe) as { writeFile: () => Promise<void> }
    await probe.close()
    vi.spyOn(fileHandle, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))

    // Act
    const loading = loadToken(directory, UNCANCELLED)

    // Assert
    await expect(loading).rejects.toThrow('ENOSPC')
    expect(await readdir(directory)).toStrictEqual([])
  })

  it('names the step that failed and asks for a restart when the filesystem refuses', async () => {
    // Arrange - a file where the token folder should be
    const directory = await tokenDirectory()
    await writeFile(directory, '')

    // Act
    const loading = loadToken(join(directory, 'inner'), UNCANCELLED)

    // Assert
    await expect(loading).rejects.toThrow(
      new RegExp(
        `^Creating the token folder ${join(directory, 'inner')} failed: ENOTDIR.*\\. Correct that, then restart the ` +
          'agent session so the bridge loads its token again\\.$'
      )
    )
  })

  it('stops when its signal is aborted', async () => {
    const directory = await tokenDirectory()
    const cancel = new AbortController()

    const loading = loadToken(directory, cancel.signal)
    cancel.abort()

    await expect(loading).rejects.toThrow('aborted')
  })

  it('refuses a token file other accounts can read', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await chmod(join(directory, 'token'), 0o644)

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('readable by other accounts')
  })

  it('refuses a token directory other accounts can enter', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await chmod(directory, 0o755)

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('readable by other accounts')
  })

  it('refuses a symbolic link in place of the token file', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    const target = join(directory, 'elsewhere')
    await writeFile(target, `${'a'.repeat(64)}\n`, { mode: 0o600 })
    await rm(join(directory, 'token'))
    await symlink(target, join(directory, 'token'))

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('symbolic link')
  })

  it('refuses a FIFO in place of the token file instead of blocking on it', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await rm(join(directory, 'token'))
    await promisify(execFile)('/usr/bin/mkfifo', ['-m', '600', join(directory, 'token')])

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('not a regular file')
  })

  it.runIf(process.platform === 'darwin')('refuses a token file an access control list opens to others', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await promisify(execFile)('/bin/chmod', ['+a', 'group:everyone allow read', join(directory, 'token')])

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('access control list')
  })

  it('refuses a token file that does not hold a generated token', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await writeFile(join(directory, 'token'), 'hunter2\n')

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('does not hold a token')
  })
})
