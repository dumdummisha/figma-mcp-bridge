import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { loadToken } from '../src/token.js'

const directories: string[] = []

afterEach(async () => {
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

  it('names the step that failed and asks for a restart when the filesystem refuses', async () => {
    // Arrange - a file where the token folder should be
    const directory = await tokenDirectory()
    await writeFile(directory, '')

    // Act
    const loading = loadToken(join(directory, 'inner'), UNCANCELLED)

    // Assert
    await expect(loading).rejects.toThrow(
      new RegExp(
        `^Creating the folder ${join(directory, 'inner')} failed: ENOTDIR.*\\. Correct that, then restart the ` +
          'agent session so the bridge loads its token again\\.$'
      )
    )
  })

  it('refuses a token file other accounts can read', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await chmod(join(directory, 'token'), 0o644)

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow(
      `${join(directory, 'token')} is readable by other accounts, so what it holds may be exposed. Stop every agent ` +
        `session that runs figma-mcp-bridge (each keeps the token it read), delete ${directory} to have a new token ` +
        'created, then paste the new token into the Figma plugin.'
    )
  })

  it('refuses a token file that does not hold a generated token', async () => {
    const directory = await tokenDirectory()
    await loadToken(directory, UNCANCELLED)
    await writeFile(join(directory, 'token'), 'hunter2\n')

    await expect(loadToken(directory, UNCANCELLED)).rejects.toThrow('does not hold a token')
  })
})
