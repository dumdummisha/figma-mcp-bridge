import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type AddressInfo } from 'node:net'

import { PNG_BYTES } from '@dumdummisha/mcp-kit/testing'

import { type IFigmaNode, type IFigmaNodeEntry } from '../src/rest/types.js'

export interface IStandInRequest {
  path: string
  query: Record<string, string>
  token: string | undefined
}

export interface IStandInResponse {
  status: number
  body: unknown
  headers?: Record<string, string>
}

// What one route answers: a JSON response for the request, or undefined for the stand-in's own default.
export type StandInRoute = (request: IStandInRequest) => IStandInResponse | undefined

export interface IFigmaStandIn {
  readonly baseUrl: string
  readonly requests: IStandInRequest[]
  // Answers the next requests from this queue before the file's own routes, for refusals and rate limits.
  readonly queue: IStandInResponse[]
}

export const FILE_KEY = 'AbCdEfGhIjKlMnOpQrStUv'
export const FILE_NAME = 'Example Design File'

// The PNG the stand-in renders for a node: a valid image whose trailing bytes name the node, so renders are told apart.
export const renderOf = (id: string): Buffer => Buffer.concat([PNG_BYTES, Buffer.from(id)])

// A section of `count` frames 393x852 laid out in rows of five, so reading order is row by row. Figma lists children in
// z-order, so they come last frame first here, and only a reading-order sort puts them back.
export const section = (id: string, count: number): IFigmaNode => ({
  id,
  name: 'Onboarding Flow',
  type: 'SECTION',
  absoluteBoundingBox: { x: 0, y: 0, width: 5 * 500, height: Math.ceil(count / 5) * 1000 },
  children: Array.from({ length: count }, (_, index) => ({
    id: `2:${index + 1}`,
    name: `Screen ${index + 1}`,
    type: 'FRAME',
    absoluteBoundingBox: { x: (index % 5) * 500, y: Math.floor(index / 5) * 1000, width: 393, height: 852 },
  })).toReversed(),
})

const PAGE: IFigmaNode = {
  id: '0:1',
  name: 'Designs',
  type: 'CANVAS',
  children: [section('1:1', 30)],
}

const entryOf = (document: IFigmaNode): IFigmaNodeEntry => ({ document, components: {}, componentSets: {}, styles: {} })

const findNode = (node: IFigmaNode, id: string): IFigmaNode | undefined =>
  node.id === id ? node : (node.children ?? []).map((child) => findNode(child, id)).find((found) => found !== undefined)

// Figma's REST API for one file, on a loopback port: the file, its meta, nodes by id, render URLs pointing back at the
// stand-in, and the PNG behind each. Every request is recorded with the token it sent.
export const startFigmaStandIn = async (onCleanup: (cleanup: () => Promise<void>) => void): Promise<IFigmaStandIn> => {
  const requests: IStandInRequest[] = []
  const queue: IStandInResponse[] = []
  let baseUrl = ''

  const routes: StandInRoute[] = [
    ({ path }) =>
      path === `/v1/files/${FILE_KEY}/meta`
        ? { status: 200, body: { file: { name: FILE_NAME, folder_name: 'Examples', last_touched_at: '2026-01-02' } } }
        : undefined,
    ({ path }) =>
      path === `/v1/files/${FILE_KEY}`
        ? {
            status: 200,
            body: {
              name: FILE_NAME,
              lastModified: '2026-01-02T03:04:05Z',
              version: '7',
              document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [PAGE] },
            },
          }
        : undefined,
    ({ path, query }) => {
      if (path !== `/v1/files/${FILE_KEY}/nodes`) {
        return undefined
      }

      const ids = (query.ids ?? '').split(',')

      const nodes = Object.fromEntries(
        ids.map((id) => [id, ((node) => (node ? entryOf(node) : null))(findNode(PAGE, id))])
      )

      return { status: 200, body: { name: FILE_NAME, lastModified: '2026-01-02T03:04:05Z', version: '7', nodes } }
    },
    ({ path, query }) =>
      path === `/v1/images/${FILE_KEY}`
        ? {
            status: 200,
            body: {
              err: null,
              images: Object.fromEntries(
                (query.ids ?? '').split(',').map((id) => [id, `${baseUrl}/render/${encodeURIComponent(id)}.png`])
              ),
            },
          }
        : undefined,
  ]

  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? '/', baseUrl)
    const token = request.headers['x-figma-token']

    const recorded: IStandInRequest = {
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      token: typeof token === 'string' ? token : undefined,
    }

    requests.push(recorded)

    if (url.pathname.startsWith('/render/')) {
      const id = decodeURIComponent(url.pathname.slice('/render/'.length).replace(/\.png$/u, ''))
      response.writeHead(200, { 'content-type': 'image/png' }).end(renderOf(id))

      return
    }

    const found = queue.shift() ?? routes.map((route) => route(recorded)).find((routed) => routed !== undefined)
    const { status, body, headers } = found ?? { status: 404, body: { status: 404, err: 'Not found' } }

    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  }

  const server = createServer(answer)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

  // fetch keeps its connections alive, so they are closed first or close would wait for them.
  onCleanup(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  )

  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return { baseUrl, requests, queue }
}
