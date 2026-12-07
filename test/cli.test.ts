// Drives the built CLI over real stdio. Run it with `pnpm test:smoke`, which builds dist/cli.js first.
import { type ChildProcessByStdio } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { type Readable, type Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { hasErrorCode } from '@dumdummisha/mcp-kit'
import { startStdioServer } from '@dumdummisha/mcp-kit/testing'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'

import { BRIDGE_PORT } from '../src/protocol.js'
import { SKILL_URI } from '../src/server.js'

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
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

// The helper gives the CLI a private home, so it creates its own token and never reads the user's.
const startCli = async () => {
  const { child, client, exited } = await startStdioServer({ executable: CLI, cwd: PACKAGE_ROOT }, onTestFinished)

  const role = async (): Promise<unknown> => {
    const result = await client.callTool({ name: 'figma_status', arguments: {} })
    const [block] = result.content

    return (JSON.parse(block?.type === 'text' ? block.text : 'null') as { role: string }).role
  }

  await expect.poll(role).toBe('hub')

  return { child, client, exited }
}

// CI leaves the fixed bridge port free and must run this suite; on a desktop an agent session may hold the port.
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
    expect(tools.map((tool) => tool.name)).toStrictEqual(['figma_status', 'figma_run_script', 'figma_export_png'])
    expect(exit).toStrictEqual([0, null])

    if (isTimed) {
      expect(elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS)
    }

    expect(await isPortFree()).toBe(true)
  })

  it('serves the guide from the skills folder beside dist', async () => {
    const { client } = await startCli()
    const guide = await readFile('skills/figma-bridge/SKILL.md', 'utf8')

    const { contents } = await client.readResource({ uri: SKILL_URI })

    expect(contents).toStrictEqual([{ uri: SKILL_URI, mimeType: 'text/markdown', text: guide }])
  })
})
