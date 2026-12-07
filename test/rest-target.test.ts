import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { resolveTarget } from '../src/rest/target.js'

const directory = mkdtempSync(join(tmpdir(), 'misha-figma-target-'))

afterAll(() => {
  rmSync(directory, { recursive: true, force: true })
})

const writeAliases = (folder: string, content: string): void => {
  mkdirSync(join(folder, '.opencode', 'config'), { recursive: true })
  writeFileSync(join(folder, '.opencode', 'config', 'figma.json'), content)
}

describe('[rest] Target - resolveTarget', () => {
  it('should take the file key from a design URL and convert its node-id to API form', async () => {
    // Act
    const target = await resolveTarget(
      'https://www.figma.com/design/ZyXwVuTsRqPoNmLkJiHgFe/Example---Main-File?node-id=12-345&p=f&m=dev',
      undefined,
      directory
    )

    // Assert
    expect(target).toStrictEqual({
      fileKey: 'ZyXwVuTsRqPoNmLkJiHgFe',
      nodeId: '12:345',
      fileRef: 'ZyXwVuTsRqPoNmLkJiHgFe',
    })
  })

  it('should use the branch key of a branch URL', async () => {
    // Act
    const target = await resolveTarget(
      'https://www.figma.com/file/mainKey1234567890ab/branch/branchKey1234567890/Name',
      undefined,
      directory
    )

    // Assert
    expect(target).toStrictEqual({ fileKey: 'branchKey1234567890', nodeId: null, fileRef: 'branchKey1234567890' })
  })

  it('should resolve an alias and let an explicit node override the aliased URL node-id', async () => {
    // Arrange
    const project = join(directory, 'aliased')

    writeAliases(
      project,
      JSON.stringify({ files: { main: 'https://www.figma.com/design/ZyXwVuTsRqPoNmLkJiHgFe/Main?node-id=1-2' } })
    )

    // Act
    const target = await resolveTarget('main', '67-890', project)

    // Assert
    expect(target).toStrictEqual({ fileKey: 'ZyXwVuTsRqPoNmLkJiHgFe', nodeId: '67:890', fileRef: 'main' })
  })

  it.for([
    ['a page that is not on figma.com', 'https://example.com/design/ZyXwVuTsRqPoNmLkJiHgFe/Main'],
    ['input that is neither a URL, a key nor an alias', 'not a file'],
  ])('should refuse %s', async ([, file]) => {
    // Act
    const resolving = resolveTarget(file ?? '', undefined, directory)

    // Assert
    await expect(resolving).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('should refuse an alias file that is not valid JSON instead of ignoring it', async () => {
    // Arrange
    const project = join(directory, 'broken')
    writeAliases(project, '{ "files": ')

    // Act
    const resolving = resolveTarget('main', undefined, project)

    // Assert
    await expect(resolving).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringMatching(/^Invalid JSON in config file/u),
    })
  })
})
