import { join } from 'node:path'

import { readJsonConfig, ToolError } from '@dumdummisha/mcp-kit'
import { z } from 'zod'

import { ALIAS_CONFIG_RELATIVE_PATH } from './config.js'
import { type IFigmaTarget } from './types.js'

const FIGMA_HOST = 'figma.com'
const FILE_PATH_KINDS: readonly string[] = ['design', 'file', 'proto', 'board', 'slides', 'deck', 'make', 'site']
const FILE_KEY_PATTERN = /^[A-Za-z0-9]{10,64}$/u
// URLs carry node ids as 123-456; the API wants 123:456.
const URL_NODE_ID_PATTERN = /^\d+-\d+$/u
const ALIAS_SHAPE_ERROR = { error: 'expected { "files": { "<alias>": "<figma url or file key>" } }' }

const AliasConfigSchema = z.object(
  { files: z.record(z.string(), z.string().min(1), ALIAS_SHAPE_ERROR) },
  ALIAS_SHAPE_ERROR
)

export const resolveTarget = async (
  file: string,
  node: string | undefined,
  directory: string
): Promise<IFigmaTarget> => {
  const target = await resolveFile(file.trim(), directory)

  if (node === undefined || node.trim() === '') {
    return target
  }

  return { ...target, nodeId: normalizeNodeId(node) }
}

export const normalizeNodeId = (id: string): string => {
  const trimmed = id.trim()

  return URL_NODE_ID_PATTERN.test(trimmed) ? trimmed.replace('-', ':') : trimmed
}

export const normalizeNodeIds = (ids = ''): string[] =>
  ids
    .split(',')
    .map(normalizeNodeId)
    .filter((id) => id.length > 0)

const resolveFile = async (file: string, directory: string): Promise<IFigmaTarget> => {
  if (isUrl(file)) {
    return parseUrl(file, null)
  }

  const aliasPath = join(directory, ALIAS_CONFIG_RELATIVE_PATH)
  const aliases = (await readJsonConfig(aliasPath, AliasConfigSchema))?.files ?? {}
  const aliased = aliases[file]

  if (aliased !== undefined) {
    return resolveAliasValue(file, aliased, aliasPath)
  }

  if (FILE_KEY_PATTERN.test(file)) {
    return { fileKey: file, nodeId: null, fileRef: file }
  }

  const known = Object.keys(aliases)
  const aliasList = known.length > 0 ? `aliases: ${known.join(', ')}` : 'no aliases defined'

  throw new ToolError(
    `Cannot resolve Figma file "${file}": it is not a Figma URL, not a file key, and not an alias in ` +
      `${aliasPath} (${aliasList}). Pass the Figma URL as pasted by the user.`,
    'VALIDATION_ERROR'
  )
}

const isUrl = (value: string): boolean => value.startsWith('https://') || value.startsWith('http://')

const parseUrl = (value: string, alias: string | null): IFigmaTarget => {
  const { hostname, pathname, searchParams } = new URL(value)
  const [kind, key, marker, branchKey] = pathname.split('/').filter((segment) => segment.length > 0)
  const fileKey = marker === 'branch' && branchKey !== undefined ? branchKey : key
  const isFigmaHost = hostname === FIGMA_HOST || hostname.endsWith(`.${FIGMA_HOST}`)

  if (!isFigmaHost || kind === undefined || !FILE_PATH_KINDS.includes(kind) || fileKey === undefined) {
    throw new ToolError(
      `"${value}" is not a Figma file URL (expected https://www.figma.com/design/<file key>/<name>).`,
      'VALIDATION_ERROR'
    )
  }

  const nodeParam = searchParams.get('node-id')

  return { fileKey, nodeId: nodeParam ? normalizeNodeId(nodeParam) : null, fileRef: alias ?? fileKey }
}

const resolveAliasValue = (alias: string, value: string, aliasPath: string): IFigmaTarget => {
  if (isUrl(value)) {
    return parseUrl(value, alias)
  }

  if (FILE_KEY_PATTERN.test(value)) {
    return { fileKey: value, nodeId: null, fileRef: alias }
  }

  throw new ToolError(
    `Alias "${alias}" in ${aliasPath} must be a Figma URL or file key, got "${value}".`,
    'VALIDATION_ERROR'
  )
}
