import { readFileSync } from 'node:fs'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it } from 'vitest'

import { type Command, type CommandResult } from '../src/protocol.js'
import { createServer } from '../src/server.js'

interface IRecordedRequest {
  session: string | null
  command: Command
  timeoutMs: number
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const fakeBridge = (result: CommandResult) => {
  const requests: IRecordedRequest[] = []
  const bridge = {
    role: 'hub' as const,
    sessions: () => Promise.resolve([]),
    request: (session: string | null, command: Command, timeoutMs: number): Promise<CommandResult> => {
      requests.push({ session, command, timeoutMs })

      return Promise.resolve(result)
    },
  }

  return { bridge, requests }
}

// serveStdio over an in-memory pair runs the same era negotiation as over stdin and stdout.
const connect = async (bridge: ReturnType<typeof fakeBridge>['bridge'], mode: 'auto' | 'legacy'): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const handle = serveStdio(() => createServer(bridge), { transport: serverTransport })
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } })

  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close()
    await handle.close()
  })

  return client
}

describe('createServer', () => {
  it.each([
    { mode: 'auto' as const, version: '2026-07-28' },
    { mode: 'legacy' as const, version: '2025-11-25' },
  ])('serves a $mode client on protocol $version with instructions and annotated tools', async ({ mode, version }) => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, mode)

    const { tools } = await client.listTools()

    expect(client.getNegotiatedProtocolVersion()).toBe(version)
    expect(client.getInstructions()).toContain('figma_status')
    expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
      ['figma_status', true],
      ['figma_run_script', false],
      ['figma_export_png', true],
    ])
  })

  it('keeps the instructions within the 512 characters Codex reads', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, 'auto')

    expect(client.getInstructions()?.length).toBeLessThanOrEqual(512)
  })

  it('reports the package version', async () => {
    const client = await connect(fakeBridge({ ok: true, value: null, logs: [] }).bridge, 'auto')
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }

    expect(client.getServerVersion()?.version).toBe(version)
  })

  it('runs a script with the timeout in whole milliseconds and returns its value and logs', async () => {
    const { bridge, requests } = fakeBridge({ ok: true, value: { id: '1:2' }, logs: ['hello'] })
    const client = await connect(bridge, 'auto')

    const result = await client.callTool({
      name: 'figma_run_script',
      arguments: { code: 'return 1', timeoutSeconds: 1.2345, session: 'file-1' },
    })

    expect(requests).toEqual([{ session: 'file-1', command: { kind: 'run', code: 'return 1' }, timeoutMs: 1235 }])
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ value: { id: '1:2' }, logs: ['hello'] }, null, 2) },
    ])
  })

  it('returns a failed script as an error result with its logs', async () => {
    const error = { message: 'boom' }
    const client = await connect(fakeBridge({ ok: false, error, logs: ['before'] }).bridge, 'auto')

    const result = await client.callTool({
      name: 'figma_run_script',
      arguments: { code: 'throw 1', timeoutSeconds: 1 },
    })

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ error, logs: ['before'] }, null, 2) }])
  })

  it('returns an export as an image with its size', async () => {
    const { bridge, requests } = fakeBridge({ ok: true, value: { base64: 'iVBO', width: 20, height: 10 }, logs: [] })
    const client = await connect(bridge, 'auto')

    const result = await client.callTool({
      name: 'figma_export_png',
      arguments: { nodeId: '1:2', scale: 2, timeoutSeconds: 5 },
    })

    expect(requests).toEqual([{ session: null, command: { kind: 'export', nodeId: '1:2', scale: 2 }, timeoutMs: 5000 }])
    expect(result.content).toEqual([
      { type: 'image', data: 'iVBO', mimeType: 'image/png' },
      { type: 'text', text: '20 × 10 px' },
    ])
  })
})
