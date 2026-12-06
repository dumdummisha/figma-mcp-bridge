import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { Client } from '@modelcontextprotocol/client'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { BRIDGE_PORT } from '../src/protocol.js'

const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === '::1')

const canBind = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })

// The bridge holds its port on both loopback addresses.
const isPortFree = async (): Promise<boolean> =>
  (await canBind(BRIDGE_PORT, '127.0.0.1')) && (!hasIpv6Loopback || (await canBind(BRIDGE_PORT, '::1')))

const startCli = async () => {
  // A private home gives the CLI its own token, so it never reads the user's.
  const home = await mkdtemp(join(tmpdir(), 'figma-bridge-home-'))
  const child = spawn(process.execPath, ['dist/cli.js'], {
    env: { HOME: home, PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }

    await rm(home, { recursive: true, force: true })
  })

  // The SDK's stdio framing is the same in both directions, so its stdio transport over the child's pipes connects
  // the client while the test keeps the child process and its exit status.
  const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } })
  await client.connect(new StdioServerTransport(child.stdout, child.stdin))

  const status = async (): Promise<unknown> => {
    const result = await client.callTool({ name: 'figma_status', arguments: {} })
    const [block] = result.content as { text: string }[]

    return (JSON.parse(block?.text ?? 'null') as { role: string }).role
  }
  await expect.poll(status).toBe('hub')

  return { child, client, exited }
}

// The CLI binds the fixed bridge port, which CI leaves free; on a machine where a hub already holds it, these skip.
describe.runIf(await isPortFree())('built CLI over stdio', () => {
  beforeAll(async () => {
    await promisify(execFile)('node_modules/.bin/tsc', ['-p', 'tsconfig.json'])
  })

  it('answers discovery on protocol 2026-07-28 and lists its tools', async () => {
    const { client } = await startCli()

    const { tools } = await client.listTools()

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(tools.map((tool) => tool.name)).toStrictEqual(['figma_status', 'figma_run_script', 'figma_export_png'])
  })

  it('exits on SIGINT and frees the port', async () => {
    const { child, exited } = await startCli()

    child.kill('SIGINT')

    expect(await exited).toStrictEqual([0, null])
    expect(await isPortFree()).toBe(true)
  })

  it('exits on stdin EOF and frees the port', async () => {
    const { child, exited } = await startCli()

    child.stdin.end()

    expect(await exited).toStrictEqual([0, null])
    expect(await isPortFree()).toBe(true)
  })

  it('exits when a stdin line outgrows the read buffer and frees the port', async () => {
    const { child, exited } = await startCli()

    child.stdin.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1, ' '))

    expect(await exited).toStrictEqual([0, null])
    expect(await isPortFree()).toBe(true)
  })
})
