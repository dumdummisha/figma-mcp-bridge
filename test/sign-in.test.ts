// The sign-in tools over MCP, wired as the CLI wires them: the reader takes its token from the sign-in, and the sign-in
// checks a pasted token against a local stand-in for Figma's REST API. The kit's fake browser opens no real one; each
// test submits the sealed page as the human and the browser would.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type IStoredSignIn } from '@dumdummisha/mcp-kit'
import { connectInMemory, mockOpeningBrowser, submitSecretPage } from '@dumdummisha/mcp-kit/testing'
import { type Client } from '@modelcontextprotocol/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { type BridgeStatus } from '../src/bridge.js'
import { BRIDGE_PORT } from '../src/protocol.js'
import { FigmaApi } from '../src/rest/api.js'
import { FigmaFiles } from '../src/rest/files.js'
import { figmaSignIn, TOKEN_PAGE } from '../src/rest/sign-in.js'
import { createServer } from '../src/server.js'
import { FILE_KEY, type IFigmaStandIn, type IStandInResponse, startFigmaStandIn } from './figma-stand-in.js'

// The token the human pastes; no tool result may carry it. A second account's token replaces it in the cache tests.
const PASTED_TOKEN = 'figd_pasted-7c41d2'
const OTHER_TOKEN = 'figd_other-account-93be0f'
const NO_FILE = '0000000000000000000000'
const PROBES = [`/v1/files/${NO_FILE}/meta`, `/v1/files/${NO_FILE}`]

const APPROVE =
  `Paste the Figma personal access token (from ${TOKEN_PAGE}) into the page that opened in the browser and press ` +
  'Send.'

const SCOPES = 'A token needs the file_content:read and file_metadata:read scopes.'

const idleBridge = {
  status: (): Promise<BridgeStatus> => Promise.resolve({ role: 'hub', port: BRIDGE_PORT, sessions: [] }),
  request: () => Promise.reject(new Error('the sign-in tests never reach the bridge')),
}

interface ISignedInServer {
  client: Client
  signIn: IStoredSignIn
  standIn: IFigmaStandIn
  // Every tool result's text, in call order.
  results: string[]
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>
}

interface IAttempt {
  attemptId: string
  phase: string
}

// The kit keeps the sign-in state under the home folder, so every test gets its own: no stored token crosses tests and
// the user's own ~/.misha-figma is never touched.
const connectSignedIn = async (): Promise<ISignedInServer> => {
  const home = await mkdtemp(join(tmpdir(), 'misha-figma-sign-in-'))
  vi.stubEnv('HOME', home)

  const standIn = await startFigmaStandIn(onTestFinished)
  const signIn = figmaSignIn(standIn.baseUrl)

  // One teardown, in order: the sign-in lets go of its state before the folder goes.
  onTestFinished(async () => {
    await signIn.close()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  const cache = join(home, 'cache')

  const files = new FigmaFiles({
    api: new FigmaApi({ baseUrl: standIn.baseUrl, signIn, cacheDirectory: () => cache }),
    workingDirectory: home,
    cacheDirectory: () => cache,
  })

  const client = await connectInMemory(
    () => createServer(idleBridge, files, signIn, () => Promise.resolve(null)),
    onTestFinished
  )
  const results: string[] = []

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const [block] = result.content as { type: string; text: string }[]
    const text = block?.text ?? ''
    results.push(text)

    return { isError: result.isError === true, text }
  }

  return { client, signIn, standIn, results, call }
}

const bodyOf = <TBody>(text: string): TBody => JSON.parse(text) as TBody

// Polls status until the attempt has left pending: the page's post returns before the server has checked the token.
const settled = async (call: ISignedInServer['call'], attemptId: string): Promise<IAttempt> => {
  for (;;) {
    const { attempt } = bodyOf<{ attempt: IAttempt }>((await call('figma_auth_status', { attemptId })).text)

    if (attempt.phase !== 'pending') {
      return attempt
    }

    await new Promise((resolve) => setImmediate(resolve))
  }
}

// Starts a login and submits the token through the page the fake browser was given.
const signInWith = async (server: ISignedInServer, browser: { opened: string[] }, token: string): Promise<IAttempt> => {
  const { attempt } = bodyOf<{ attempt: IAttempt }>((await server.call('figma_login')).text)
  await submitSecretPage(await readFile(browser.opened[0] ?? '', 'utf8'), token)

  return settled(server.call, attempt.attemptId)
}

describe('[sign-in] Figma personal access token', () => {
  describe('figma_login', () => {
    it('should store a pasted token once Figma lets it read files, and the reading tools then use it', async () => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()

      // Act
      const login = bodyOf<{ attempt: IAttempt }>((await server.call('figma_login')).text)
      await submitSecretPage(await readFile(browser.opened[0] ?? '', 'utf8'), PASTED_TOKEN)
      const attempt = await settled(server.call, login.attempt.attemptId)
      const checked = bodyOf((await server.call('figma_auth_status', { checkCredential: true })).text)
      const outline = await server.call('figma_outline', { file: FILE_KEY })

      // Assert
      const { attemptId } = login.attempt

      expect(login).toMatchObject({ outcome: 'started', attempt: { attemptId, phase: 'pending', approve: APPROVE } })
      expect(attempt).toStrictEqual({ attemptId, target: '{}', phase: 'signed_in', approve: APPROVE })

      expect(checked).toStrictEqual({
        attempt: { attemptId, target: '{}', phase: 'signed_in', approve: APPROVE },
        credential: { state: 'works' },
      })

      expect(outline.isError).toBe(false)

      // The check before storing, the live check, then the outline's two reads, which go out in parallel.
      const { requests } = server.standIn

      expect(requests.slice(0, 4).map(({ path }) => path)).toStrictEqual([...PROBES, ...PROBES])
      expect(
        requests
          .slice(4)
          .map(({ path }) => path)
          .toSorted()
      ).toStrictEqual([`/v1/files/${FILE_KEY}`, `/v1/files/${FILE_KEY}/meta`])
      expect(requests.map(({ token }) => token)).toStrictEqual(requests.map(() => PASTED_TOKEN))
    })

    it.for<[string, IStandInResponse, string]>([
      [
        'an unknown token',
        { status: 401, body: { status: 401, err: 'Invalid token' } },
        `Figma refused the token (HTTP 401). ${SCOPES}`,
      ],
      [
        'a token without a file scope',
        { status: 403, body: { error: true, status: 403, message: 'Invalid scope: ["file_metadata:read"]' } },
        `Figma refused the token (HTTP 403). ${SCOPES}`,
      ],
      [
        'a token whose refusal quotes it',
        { status: 401, body: { status: 401, err: `Invalid token ${PASTED_TOKEN}` } },
        `Figma refused the token (HTTP 401). ${SCOPES}`,
      ],
    ])('should refuse %s with what Figma said, and store nothing', async ([, refusal, outcome]) => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()
      server.standIn.queue.push(refusal)

      // Act
      const attempt = await signInWith(server, browser, PASTED_TOKEN)
      const status = bodyOf((await server.call('figma_auth_status', { checkCredential: true })).text)

      // Assert
      expect(attempt).toStrictEqual({
        attemptId: expect.any(String),
        target: '{}',
        phase: 'refused',
        approve: APPROVE,
        outcome,
      })

      expect(status).toMatchObject({
        credential: { state: 'missing', detail: 'No Figma personal access token is stored.' },
      })

      expect(server.results.filter((text) => text.includes(PASTED_TOKEN))).toStrictEqual([])
    })

    it.for([
      [
        'the bridge token',
        '5e'.repeat(32),
        /^That is the bridge token .* not a Figma personal access token\. .*nothing was sent or stored\.$/u,
      ],
      [
        'a value with a space inside',
        'figd_synthetic first-half',
        /^The pasted value holds a space, a line break or another control character, so it is not a Figma/u,
      ],
    ] as const)('should refuse %s before sending it to Figma, without quoting it', async ([, pasted, outcome]) => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()

      // Act
      const attempt = await signInWith(server, browser, pasted)

      // Assert
      expect(attempt).toMatchObject({ phase: 'failed', outcome: expect.stringMatching(outcome) })
      expect(server.standIn.requests).toStrictEqual([])
      expect(server.results.filter((text) => text.includes(pasted))).toStrictEqual([])
    })
  })

  describe('the reading tools without a token', () => {
    it('should answer with the sign-in error that names figma_login, before asking Figma', async () => {
      // Arrange
      const server = await connectSignedIn()

      // Act
      const result = await server.call('figma_inspect', { file: FILE_KEY, node: '2:1' })

      // Assert
      const { message } = server.signIn.required('AUTH_MISSING', {}, 'No Figma personal access token is stored.')

      expect(result).toStrictEqual({
        isError: true,
        text: JSON.stringify({ error: { message, code: 'AUTH_MISSING' } }),
      })
      expect(message).toContain('call figma_login')
      expect(message).toContain('report BLOCKED')
      expect(server.standIn.requests).toStrictEqual([])
    })
  })

  describe('figma_logout', () => {
    it('should forget the stored token and say where to revoke it', async () => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()
      await signInWith(server, browser, PASTED_TOKEN)

      // Act
      const logout = bodyOf((await server.call('figma_logout')).text)
      const status = bodyOf((await server.call('figma_auth_status', { checkCredential: true })).text)

      // Assert
      expect(logout).toStrictEqual({
        forgotten: true,
        revoke: `Revoke the token in Figma under Settings > Security > Personal access tokens (${TOKEN_PAGE}).`,
      })

      expect(status).toMatchObject({ credential: { state: 'missing' } })
      expect(server.results.filter((text) => text.includes(PASTED_TOKEN))).toStrictEqual([])
    })
  })

  describe('the cache', () => {
    it('should not answer a warm read after a logout', async () => {
      // Arrange - an outline cached by the signed-in token
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()
      await signInWith(server, browser, PASTED_TOKEN)
      await server.call('figma_outline', { file: FILE_KEY })
      await server.call('figma_logout')
      const asked = server.standIn.requests.length

      // Act
      const outline = await server.call('figma_outline', { file: FILE_KEY })

      // Assert
      const { message } = server.signIn.required('AUTH_MISSING', {}, 'No Figma personal access token is stored.')

      expect(outline).toStrictEqual({
        isError: true,
        text: JSON.stringify({ error: { message, code: 'AUTH_MISSING' } }),
      })
      expect(server.standIn.requests).toHaveLength(asked)
    })

    it("should ask Figma again with another account's token, which cannot open the file", async () => {
      // Arrange - an outline cached by one account, then a sign-in with another
      const browser = mockOpeningBrowser(onTestFinished)
      const server = await connectSignedIn()
      await signInWith(server, browser, PASTED_TOKEN)
      await server.call('figma_outline', { file: FILE_KEY })
      const { attempt } = bodyOf<{ attempt: IAttempt }>((await server.call('figma_login')).text)
      await submitSecretPage(await readFile(browser.opened[1] ?? '', 'utf8'), OTHER_TOKEN)
      await settled(server.call, attempt.attemptId)
      const asked = server.standIn.requests.length
      const notFound = { status: 404, body: { status: 404, err: 'Not found' } }
      server.standIn.queue.push(notFound, notFound)

      // Act
      const outline = await server.call('figma_outline', { file: FILE_KEY })

      // Assert
      const fresh = server.standIn.requests.slice(asked)

      expect(outline.isError).toBe(true)
      expect(bodyOf<{ error: { code: string } }>(outline.text).error.code).toBe('NOT_FOUND')
      expect(fresh.map(({ token }) => token)).toStrictEqual(fresh.map(() => OTHER_TOKEN))
      expect(fresh.length).toBeGreaterThan(0)
    })
  })
})
