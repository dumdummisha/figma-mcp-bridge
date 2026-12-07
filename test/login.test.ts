import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { personalAccessToken } from '../src/rest/token.js'
import { startFigmaStandIn } from './figma-stand-in.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

// A private HOME for the test, checked before anything runs, so a login that gets past its refusal writes only there.
const privateHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), 'misha-figma-login-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  vi.stubEnv('HOME', home)
  expect(homedir()).toBe(home)

  return home
}

// Runs login with `pasted` piped in, as `<command> | misha-figma login` does, and returns what it printed and how it
// ended, against a Figma stand-in that records every request.
const login = async (pasted: string) => {
  const home = privateHome()
  const standIn = await startFigmaStandIn(onTestFinished)
  let printed = ''

  const outcome = await personalAccessToken(standIn.baseUrl)
    .login(Readable.from([pasted]), { write: (text: string) => (printed += text) })
    .then(
      () => 'stored',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )

  return { outcome, printed, requests: standIn.requests, stored: existsSync(join(home, '.misha-figma')) }
}

describe('[rest] Login - what it refuses', () => {
  it('should refuse a pasted bridge token, naming both credentials, without sending, storing or quoting it', async () => {
    // Arrange
    const bridgeToken = '5e'.repeat(32)

    // Act
    const { outcome, printed, requests, stored } = await login(bridgeToken)

    // Assert
    expect(outcome).toMatch(/^That is the bridge token .* not a Figma personal access token\./u)
    expect(`${outcome}${printed}`).not.toContain(bridgeToken)
    expect(requests).toStrictEqual([])
    expect(stored).toBe(false)
  })

  it('should refuse a pasted value with a line break inside, without sending, storing or quoting it', async () => {
    // Arrange
    const pasted = 'figd_synthetic-first-half\nsynthetic-second-half'

    // Act
    const { outcome, printed, requests, stored } = await login(pasted)

    // Assert
    expect(outcome).toMatch(/^The pasted value holds a space, a line break or another control character/u)
    expect(`${outcome}${printed}`).not.toContain('synthetic')
    expect(requests).toStrictEqual([])
    expect(stored).toBe(false)
  })
})
