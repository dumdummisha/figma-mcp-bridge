// Drives the built CLI over real stdio from a staged copy of what package.json files lists (dist/ and skills/), with no
// sources and no node_modules. Run it with `pnpm test:smoke`, which builds dist/cli.js first.
import { type ChildProcessByStdio, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable, type Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { hasErrorCode } from '@dumdummisha/mcp-kit'
import { stagePackage, startStdioServer } from '@dumdummisha/mcp-kit/testing'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { BRIDGE_PORT } from '../src/protocol.js'

// Antigravity, the strictest measured client, sends SIGKILL about 300 ms after closing stdin (develop-mcp-servers,
// clients.md), so every shutdown path finishes within that.
const SHUTDOWN_BUDGET_MS = 300

const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === '::1')

// Only a port another program holds reads as taken; any other bind error fails the run with its cause.
const canBind = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', (error) => (hasErrorCode(error, 'EADDRINUSE') ? resolve(false) : reject(error)))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })

// The bridge holds its port on both loopback addresses.
const isPortFree = async (): Promise<boolean> =>
  (await canBind(BRIDGE_PORT, '127.0.0.1')) && (!hasIpv6Loopback || (await canBind(BRIDGE_PORT, '::1')))

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

let staged: string

beforeAll(async () => {
  const cleanups: (() => Promise<void>)[] = []
  staged = await stagePackage(PACKAGE_ROOT, (cleanup) => cleanups.push(cleanup))

  return async () => {
    for (const cleanup of cleanups) {
      await cleanup()
    }
  }
})

const parseText = (result: { content: { type: string; text?: string }[] }): Record<string, unknown> => {
  const [block] = result.content

  return JSON.parse(block?.type === 'text' ? (block.text ?? 'null') : 'null') as Record<string, unknown>
}

// The helper gives the CLI a private home, so it creates its own bridge token, finds no personal access token, links
// the skills into that home's client folders and never reads or writes the user's.
const startCli = async () => {
  const { child, client, exited, home } = await startStdioServer(
    { executable: join(staged, 'dist', 'cli.js'), cwd: staged },
    onTestFinished
  )

  const role = async (): Promise<unknown> =>
    parseText(await client.callTool({ name: 'figma_status', arguments: {} })).role

  await expect.poll(role).toBe('hub')

  return { child, client, exited, home }
}

// CI leaves the fixed bridge port free and must run this suite; on a desktop an agent session may hold the port.
// The staged copy is what a user installs, so the plugin they import into Figma has to be in it, whole.
describe('staged package', () => {
  it('ships the Figma plugin: its manifest and the two files it names', async () => {
    // Arrange
    const plugin = join(staged, 'plugin')

    // Act
    const manifest = JSON.parse(await readFile(join(plugin, 'manifest.json'), 'utf8')) as { main: string; ui: string }

    // Assert
    expect([manifest.main, manifest.ui].map((file) => existsSync(join(plugin, file)))).toStrictEqual([true, true])
  })

  it('has no login command: the token is stored only through figma_login', async () => {
    // Arrange - a private home, so nothing the command might do reaches the user's
    const home = await mkdtemp(join(tmpdir(), 'misha-figma-cli-'))
    onTestFinished(() => rm(home, { recursive: true, force: true }))

    // Act
    const { code, stderr } = await new Promise<{ code: unknown; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [join(staged, 'dist', 'cli.js'), 'login'],
        { env: { PATH: process.env.PATH, HOME: home } },
        (error, _stdout, stderr) => resolve({ code: error?.code, stderr })
      )
    })

    // Assert
    expect(code).toBe(2)
    expect(stderr).toBe('Unknown command. Usage: (no arguments) serve MCP over stdio; sync\n')
  })
})

describe.runIf(process.env.CI !== undefined || (await isPortFree()))('built CLI over stdio', () => {
  // The budget is the clients' shutdown window, counted from their signal or EOF. An oversized line is detected only
  // once enough of it has arrived, a moment the test cannot observe, so that case asserts the exit and the port only.
  it.for<[string, (child: ChildProcessByStdio<Writable, Readable, null>) => void, boolean]>([
    ['SIGINT', (child) => child.kill('SIGINT'), true],
    ['stdin EOF', (child) => child.stdin.end(), true],
    [
      'a stdin line longer than the read buffer',
      (child) => child.stdin.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1, ' ')),
      false,
    ],
  ])('answers discovery, then exits on %s and frees the port', async ([, trigger, isTimed]) => {
    // Arrange
    const { child, client, exited } = await startCli()
    const { tools } = await client.listTools()

    // Act
    const started = performance.now()
    trigger(child)
    const exit = await exited
    const elapsed = performance.now() - started

    // Assert
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')

    expect(tools.map((tool) => tool.name)).toStrictEqual([
      'figma_status',
      'figma_run_script',
      'figma_export_png',
      'figma_design_tokens',
      'figma_layer_tree',
      'figma_export_pngs',
      'figma_outline',
      'figma_inspect',
      'figma_render',
      'figma_login',
      'figma_auth_status',
      'figma_login_cancel',
      'figma_logout',
    ])

    expect(exit).toStrictEqual([0, null])

    if (isTimed) {
      expect(elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS)
    }

    expect(await isPortFree()).toBe(true)
  })

  it('says the personal access token is missing and that figma_login stores one, apart from the bridge', async () => {
    // Arrange
    const { client, home } = await startCli()

    // Act
    const status = parseText(await client.callTool({ name: 'figma_status', arguments: {} }))
    const authStatus = parseText(
      await client.callTool({ name: 'figma_auth_status', arguments: { checkCredential: true } })
    )
    const outline = await client.callTool({ name: 'figma_outline', arguments: { file: 'AbCdEfGhIjKlMnOpQrStUv' } })

    // Assert
    const { error } = parseText(outline) as { error: { message: string; code: string } }

    expect(status).toMatchObject({ role: 'hub', bridgeTokenFile: join(home, '.figma-mcp-bridge', 'token') })

    expect(authStatus).toStrictEqual({
      attempt: null,
      credential: { state: 'missing', detail: 'No Figma personal access token is stored.' },
    })

    expect(outline.isError).toBe(true)
    expect(error.code).toBe('AUTH_MISSING')
    expect(error.message).toMatch(/^No Figma personal access token is stored\. STOP/u)
    expect(error.message).toContain('call figma_login')
  })
})
