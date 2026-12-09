import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  fetchWithDeadline,
  type IStoredSignIn,
  PRIVATE_DIRECTORY_MODE,
  PublicToolError,
  sleep,
  statusErrorCode,
  ToolError,
} from '@dumdummisha/mcp-kit'

import {
  API_CACHE_TTL_MS,
  MAX_RATE_LIMIT_WAIT_SECONDS,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  TOKEN_SCOPES_TEXT,
} from './config.js'
import {
  type IApiResult,
  type IFigmaFileResponse,
  type IFigmaImagesResponse,
  type IFigmaMetaResponse,
  type IFigmaNodesResponse,
  type IRequestOptions,
  type RenderFormat,
} from './types.js'

const BYTES_PER_MEGABYTE = 1024 * 1024
const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_HOUR = 3600
// The desktop module's cache file name length, 16 hex characters. They are a SHA-256 over the token and the URL, so an
// entry belongs to the credential that fetched it and its name reveals neither.
const CACHE_KEY_LENGTH = 16
// A file key no file has. With the file scopes, Figma answers it 404 (seen). That it refuses a token without them with
// 403 first is assumed, not yet seen: if it answers 404 instead, the check passes and only proves Figma knows the token.
const NO_FILE_KEY = '0000000000000000000000'

export interface IFigmaApiOptions {
  // Figma's API origin, https://api.figma.com; tests pass a local stand-in.
  readonly baseUrl: string
  // The personal access token's sign-in: read on every request, so a new sign-in takes effect without a restart, and
  // the error that sends the agent to figma_login when Figma rejects the token.
  readonly signIn: Pick<IStoredSignIn, 'read' | 'required'>
  // The cache folder, resolved on every request so a bad FIGMA_CACHE_DIR fails the call, not the server.
  readonly cacheDirectory: () => string
}

// Figma's REST API with a personal access token: file, node and image reads, cached on disk for API_CACHE_TTL_MS.
export class FigmaApi {
  constructor(private readonly options: IFigmaApiOptions) {}

  public readonly getMeta = (fileKey: string, options: IRequestOptions): Promise<IApiResult<IFigmaMetaResponse>> =>
    this.getJson(fileKey, `/v1/files/${fileKey}/meta`, {}, options)

  public readonly getFile = (
    fileKey: string,
    depth: number,
    options: IRequestOptions
  ): Promise<IApiResult<IFigmaFileResponse>> =>
    this.getJson(fileKey, `/v1/files/${fileKey}`, { depth: String(depth) }, options)

  public readonly getNodes = (
    fileKey: string,
    ids: string[],
    depth: number | null,
    options: IRequestOptions
  ): Promise<IApiResult<IFigmaNodesResponse>> =>
    this.getJson(
      fileKey,
      `/v1/files/${fileKey}/nodes`,
      { ids: ids.join(','), ...(depth === null ? {} : { depth: String(depth) }) },
      options
    )

  public readonly getImageUrls = async (
    fileKey: string,
    ids: string[],
    format: RenderFormat,
    scale: number,
    options: IRequestOptions
  ): Promise<IFigmaImagesResponse> => {
    const url = buildUrl(this.options.baseUrl, `/v1/images/${fileKey}`, {
      ids: ids.join(','),
      format,
      scale: String(scale),
    })

    const token = await this.options.signIn.read(options.signal)

    return JSON.parse(
      await this.fetchText(url, token, options, `render of ${ids.length} node(s)`)
    ) as IFigmaImagesResponse
  }

  // Renders come from pre-signed storage URLs, which must never receive the token.
  public readonly download = async (url: string, destination: string, signal: AbortSignal): Promise<void> => {
    const response = await fetchWithDeadline(
      url,
      {},
      { label: 'Figma request for render download', timeoutMs: REQUEST_TIMEOUT_MS, signal },
      (fetched) => Promise.resolve(fetched)
    )

    if (!response.ok) {
      throw new ToolError(`Downloading a Figma render failed with HTTP ${response.status}.`, 'EXTERNAL_API_ERROR')
    }

    await writeFile(destination, Buffer.from(await response.arrayBuffer()))
  }

  private readonly getJson = async <TData>(
    fileKey: string,
    path: string,
    params: Record<string, string>,
    options: IRequestOptions
  ): Promise<IApiResult<TData>> => {
    const url = buildUrl(this.options.baseUrl, path, params)
    // Read before the cache, so a logout or a new sign-in is never answered from what another credential fetched.
    const token = await this.options.signIn.read(options.signal)
    const cacheKey = createHash('sha256').update(`${token}\n${url}`).digest('hex').slice(0, CACHE_KEY_LENGTH)
    const rawPath = join(this.options.cacheDirectory(), fileKey, 'api', `${cacheKey}.json`)

    if (!options.shouldRefresh && isFresh(rawPath)) {
      return { data: JSON.parse(await readFile(rawPath, 'utf-8')) as TData, rawPath }
    }

    const text = await this.fetchText(url, token, options, path)
    mkdirSync(dirname(rawPath), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFile(rawPath, text)

    return { data: JSON.parse(text) as TData, rawPath }
  }

  private readonly fetchText = async (
    url: string,
    token: string,
    options: IRequestOptions,
    label: string
  ): Promise<string> => {
    const response = await this.send(url, token, options, false)

    if (!response.ok) {
      throw await toResponseError(response, label, (problem) =>
        this.options.signIn.required('AUTH_INVALID', {}, problem)
      )
    }

    return readCapped(response, label)
  }

  private readonly send = async (
    url: string,
    token: string,
    options: IRequestOptions,
    hasRetried: boolean
  ): Promise<Response> => {
    // fetch keeps a custom header on a redirect to another origin, so a request carrying the token follows none.

    const response = await fetchWithDeadline(
      url,
      { headers: { 'X-Figma-Token': token }, redirect: 'error' },
      { label: `Figma request for ${url}`, timeoutMs: REQUEST_TIMEOUT_MS, signal: options.signal },
      (fetched) => Promise.resolve(fetched)
    )

    const waitSeconds = retryAfterSeconds(response)

    if (response.status !== 429 || hasRetried || waitSeconds === null || waitSeconds > MAX_RATE_LIMIT_WAIT_SECONDS) {
      return response
    }

    options.onProgress(`Figma rate limit hit; retrying in ${waitSeconds}s`)
    await response.body?.cancel()
    await sleep(waitSeconds * MILLISECONDS_PER_SECOND)

    return this.send(url, token, options, true)
  }
}

// Checks a token, a pasted one before the sign-in stores it and the stored one when its status is asked for: Figma must
// let it read file metadata and file content. Each check asks for a file that does not exist, so a 404 is the answer a
// usable token gets. Nothing is retried or cached. Figma's reply can quote the token, so the messages carry only the
// status.
export const verifyToken = async (baseUrl: string, token: string, signal: AbortSignal): Promise<void> => {
  for (const path of [`/v1/files/${NO_FILE_KEY}/meta`, `/v1/files/${NO_FILE_KEY}?depth=1`]) {
    await fetchWithDeadline(
      new URL(path, baseUrl),
      { headers: { 'X-Figma-Token': token }, redirect: 'error' },
      { label: 'Figma token check', timeoutMs: REQUEST_TIMEOUT_MS, signal },
      async (response) => {
        if (response.status === 404) {
          return
        }

        await response.body?.cancel()

        if (response.status === 401 || response.status === 403) {
          throw new PublicToolError(
            `Figma refused the token (HTTP ${response.status}). A token needs the ${TOKEN_SCOPES_TEXT} scopes.`,
            'AUTH_INVALID'
          )
        }

        throw new PublicToolError(
          `Figma answered HTTP ${response.status} to the token check.`,
          statusErrorCode(response.status)
        )
      }
    )
  }
}

const buildUrl = (baseUrl: string, path: string, params: Record<string, string>): string => {
  const url = new URL(path, baseUrl)
  url.search = new URLSearchParams(params).toString()

  return url.toString()
}

const isFresh = (path: string): boolean => existsSync(path) && Date.now() - statSync(path).mtimeMs < API_CACHE_TTL_MS

// Figma's error text can quote the token, so it only classifies the error and no message carries it. An invalid token
// answers 401, an expired one 403 naming the token; both become the sign-in's error, which `rejected` builds.
const toResponseError = async (
  response: Response,
  label: string,
  rejected: (problem: string) => ToolError
): Promise<ToolError> => {
  const detail = await readErrorDetail(response)
  const { status } = response

  if (status === 429) {
    return new ToolError(describeRateLimit(response, label), 'RATE_LIMITED')
  }

  if (status === 401 || (status === 403 && /token/iu.test(detail))) {
    return rejected(
      `Figma rejected the personal access token figma_outline, figma_inspect and figma_render use (HTTP ${status}), ` +
        'not the bridge token the Figma plugin asks for.'
    )
  }

  if (/file type not supported/iu.test(detail)) {
    return new ToolError(
      `Figma's REST API does not serve this file type (HTTP ${status} for ${label}): it reads design files, not Figma ` +
        'Slides decks.',
      'VALIDATION_ERROR'
    )
  }

  switch (status) {
    case 403:
      return new ToolError(
        `Figma denied access to ${label} (HTTP 403). The token's account must be able to open the file, and the token ` +
          `needs the ${TOKEN_SCOPES_TEXT} scopes.`,
        'FORBIDDEN'
      )
    case 404:
      return new ToolError(
        `Figma found nothing for ${label} (HTTP 404). Check the file key and node id (node ids look like 123:456).`,
        'NOT_FOUND'
      )
    case 400:
      return new ToolError(
        `Figma rejected ${label} as a bad request (HTTP 400). Check the file key, the node ids and the arguments.`,
        'VALIDATION_ERROR'
      )
    default:
      return new ToolError(`Figma API returned HTTP ${status} for ${label}.`, 'EXTERNAL_API_ERROR')
  }
}

const readCapped = async (response: Response, label: string): Promise<string> => {
  if (response.body === null) {
    return ''
  }

  const chunks: Uint8Array[] = []
  let total = 0

  for await (const chunk of response.body) {
    total += chunk.byteLength

    if (total > MAX_RESPONSE_BYTES) {
      throw new ToolError(
        `Figma response for ${label} exceeded ${MAX_RESPONSE_BYTES / BYTES_PER_MEGABYTE} MB and was abandoned. ` +
          'The requested node is too large at this depth (a whole page at full depth can be ~90 MB). ' +
          'Narrow it: outline the page to find a section or screen id, then ask for that node, or lower depth.',
        'VALIDATION_ERROR'
      )
    }

    chunks.push(chunk)
  }

  return Buffer.concat(chunks).toString('utf-8')
}

const retryAfterSeconds = (response: Response): number | null => {
  const header = response.headers.get('retry-after')

  if (header === null) {
    return null
  }

  const seconds = Number.parseInt(header, 10)

  return Number.isNaN(seconds) ? null : seconds
}

const readErrorDetail = async (response: Response): Promise<string> => {
  const text = await response.text().catch(() => '')

  try {
    const body = JSON.parse(text) as { err?: string; message?: string }

    return body.err ?? body.message ?? text
  } catch {
    return text || response.statusText
  }
}

const describeRateLimit = (response: Response, label: string): string => {
  const waitSeconds = retryAfterSeconds(response)

  const wait =
    waitSeconds === null ? 'an unspecified time' : `${waitSeconds}s (~${(waitSeconds / SECONDS_PER_HOUR).toFixed(1)}h)`

  const tier = response.headers.get('x-figma-plan-tier') ?? 'unknown'
  const limitType = response.headers.get('x-figma-rate-limit-type') ?? 'unknown'
  const upgradeLink = response.headers.get('x-figma-upgrade-link')
  const settings = upgradeLink === null ? '' : ` Seat and plan settings: ${upgradeLink}`

  return (
    `Figma rate limit reached for ${label}. Retry after ${wait}; plan tier ${tier}, limit type ${limitType} ` +
    `("low" means a View/Collab seat). Results fetched earlier stay cached on disk, so avoid shouldRefresh.${settings}`
  )
}
