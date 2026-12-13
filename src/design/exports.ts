import { z } from 'zod'

import { scriptWith } from './values.js'

// Names each node to export and loads its page, so the export commands that follow find it ready. A missing node, one
// that cannot be exported (a page, the document) and a lookup Figma fails (it has thrown "Unable to establish
// connection to Figma" for an id the file does not hold) are reported per node rather than failing the others. It
// only reads.
const EXPORT_TARGETS_BODY = `
const targets = {}
for (const id of INPUT.nodeIds) {
  try {
    const node = await figma.getNodeByIdAsync(id)
    if (node === null) {
      targets[id] = null
      continue
    }
    let page = node
    while (page.type !== 'PAGE' && page.parent !== null) {
      page = page.parent
    }
    if (page.type === 'PAGE') {
      await page.loadAsync()
    }
    targets[id] = { name: node.name, isExportable: 'exportAsync' in node }
  } catch (error) {
    targets[id] = { error: error instanceof Error ? error.message : String(error) }
  }
}
return targets
`

export const exportTargetsScript = (nodeIds: string[]): string => scriptWith({ nodeIds }, EXPORT_TARGETS_BODY)

export const ExportTargetsReplySchema = z.record(
  z.string(),
  z.union([z.object({ name: z.string(), isExportable: z.boolean() }), z.object({ error: z.string() })]).nullable()
)

// 255 bytes is the longest file name APFS and ext4 accept.
const MAX_FILE_NAME_BYTES = 255

const PNG_EXTENSION = '.png'

// `<node name slug>-<id with : as ->.png`: the slug is the name in lowercase ASCII letters and digits joined by
// hyphens, cut so the whole name fits one folder entry. A name with no letter or digit leaves only the id.
export const pngFileName = (name: string, id: string): string => {
  const idPart = id.replaceAll(':', '-')

  const slug = name
    .normalize('NFKD')
    .replace(/\p{Mark}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

  const room = MAX_FILE_NAME_BYTES - Buffer.byteLength(`-${idPart}${PNG_EXTENSION}`)
  const cut = slug.slice(0, Math.max(room, 0)).replace(/-+$/, '')

  return cut === '' ? `${idPart}${PNG_EXTENSION}` : `${cut}-${idPart}${PNG_EXTENSION}`
}
