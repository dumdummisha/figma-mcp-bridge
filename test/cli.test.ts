// Drives the built CLI over real stdio from a staged copy of what package.json files lists (dist/ and skills/), with no
// sources and no node_modules. Run it with `pnpm test:smoke`, which builds dist/cli.js first.
import { type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { type Readable, type Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { hasErrorCode } from '@dumdummisha/mcp-kit'
import { stagePackage, startStdioServer } from '@dumdummisha/mcp-kit/testing'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { BRIDGE_PORT } from '../src/protocol.js'
import { BRIDGE_GUIDE_URI, WORKFLOW_GUIDE_URI } from '../src/server.js'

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

// The helper gives the CLI a private home, so it creates its own bridge token, finds no personal access token and never
// reads the user's.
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
      'figma_outline',
      'figma_inspect',
      'figma_render',
    ])

    expect(exit).toStrictEqual([0, null])

    if (isTimed) {
      expect(elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS)
    }

    expect(await isPortFree()).toBe(true)
  })

  it.for([
    [BRIDGE_GUIDE_URI, 'figma-bridge'],
    [WORKFLOW_GUIDE_URI, 'workflow-figma'],
  ])('serves %s from the skills folder beside dist', async ([uri, name]) => {
    const { client } = await startCli()
    const guide = await readFile(join(staged, 'skills', name ?? '', 'SKILL.md'), 'utf8')

    const { contents } = await client.readResource({ uri: uri ?? '' })

    expect(contents).toStrictEqual([{ uri, mimeType: 'text/markdown', text: guide }])
  })

  it('says the personal access token is missing, apart from the bridge, and how to log in', async () => {
    // Arrange
    const { client, home } = await startCli()

    // Act
    const status = parseText(await client.callTool({ name: 'figma_status', arguments: {} }))
    const outline = await client.callTool({ name: 'figma_outline', arguments: { file: 'AbCdEfGhIjKlMnOpQrStUv' } })

    // Assert
    const { error } = parseText(outline) as { error: { message: string; code: string } }

    expect(status).toMatchObject({
      role: 'hub',
      bridgeTokenFile: join(home, '.figma-mcp-bridge', 'token'),
      personalAccessToken: {
        file: join(home, '.misha-figma', 'personal-access-token'),
        state: 'missing',
        next: expect.stringMatching(/dist\/cli\.js login$/u),
      },
    })

    expect(outline.isError).toBe(true)
    expect(error.code).toBe('AUTH_MISSING')

    expect(error.message).toMatch(
      /^figma_outline, figma_inspect and figma_render need a Figma personal access token, and none is stored\. .*do not use the Figma desktop app or the bridge token\. STOP/u
    )

    expect(error.message).toContain('dist/cli.js login')
  })
})
