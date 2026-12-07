import { isAbsolute, join } from 'node:path'

import { stateDirectory, ToolError } from '@dumdummisha/mcp-kit'

import { SERVER_INFO } from '../server-info.js'

export const FIGMA_API_BASE = 'https://api.figma.com'

// The scopes the reading tools' calls need: GET /v1/files/:key, /v1/files/:key/nodes and /v1/images/:key read file
// content, GET /v1/files/:key/meta reads file metadata (the desktop module's scope list, less current_user:read, which
// only its sign-in check's GET /v1/me used).
export const TOKEN_SCOPES = ['file_content:read', 'file_metadata:read'] as const

export const TOKEN_SCOPES_TEXT = TOKEN_SCOPES.join(' and ')

// Outside any repository, so renders survive the session and the raw JSON can be re-read with jq. FIGMA_CACHE_DIR moves
// it; a relative or empty value is refused rather than resolved against whatever folder the client started us in.
export const cacheDirectory = (override: string | undefined): string => {
  if (override === undefined) {
    return join(stateDirectory(SERVER_INFO.name), 'cache')
  }

  if (!isAbsolute(override)) {
    throw new ToolError(
      `FIGMA_CACHE_DIR must be an absolute path, got "${override}". Set it to an absolute folder in the MCP client's ` +
        'configuration of misha-figma, or remove it to use ~/.misha-figma/cache.',
      'VALIDATION_ERROR'
    )
  }

  return override
}

// File, node and image reads share Figma's strictest rate-limit tier (10-20 requests/minute below Enterprise).
export const API_CACHE_TTL_MS = 10 * 60_000

// A whole page at full depth reached ~89 MB on a real client file.
export const MAX_RESPONSE_BYTES = 30 * 1024 * 1024

// The desktop module's deadline for one Figma request.
export const REQUEST_TIMEOUT_MS = 60_000

// Low-tier seats can get multi-day Retry-After values; only a short wait is worth sitting out.
export const MAX_RATE_LIMIT_WAIT_SECONDS = 60

// The desktop module's depth and match bounds, which keep an outline or search result small.
export const OUTLINE_MAX_DEPTH = 4
export const SEARCH_DEFAULT_DEPTH = 4
export const SEARCH_MAX_DEPTH = 8
export const SEARCH_MAX_MATCHES = 40

// The desktop module's bounds on one inspect result and its previews.
export const INSPECT_MAX_ELEMENT_LINES = 200
export const INSPECT_TEXT_PREVIEW_CHARS = 160
export const INSPECT_INSTANCE_TEXT_SAMPLES = 3
export const NOTE_PREVIEW_CHARS = 120

// The desktop module's render bounds.
export const RENDER_MAX_NODES = 50
export const RENDER_IMAGES_BATCH_SIZE = 25
export const RENDER_DEFAULT_SCALE = 1
export const RENDER_DEFAULT_FORMAT = 'png'
export const RENDER_FORMATS = ['png', 'jpg', 'svg', 'pdf'] as const
export const RASTER_FORMATS: readonly string[] = ['png', 'jpg']

// Attached images land in the caller's context: a 393x852 screen at scale 1 costs ~450 tokens.
export const MAX_ATTACHED_IMAGES = 6

// One vision subprocess reliably handles ten images.
export const DESCRIBE_BATCH_SIZE = 10

// Relative to the folder the MCP client starts the server in, which is the project folder in the clients that start
// servers there.
export const ALIAS_CONFIG_RELATIVE_PATH = join('.opencode', 'config', 'figma.json')

export const FILE_ARG_DESCRIPTION =
  'The Figma URL exactly as pasted (its node-id is used), a bare file key, or an alias from ' +
  '.opencode/config/figma.json. Reuse the short ref printed in earlier results.'
