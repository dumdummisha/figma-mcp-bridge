import { describe, expect, it } from 'vitest'

import { APP_NAP_ADVICE, readFigmaAppNap } from '../src/app-nap.js'

// What `defaults read` throws for a pair that was never written: exit 1, with the pair named on stderr.
const missing = Object.assign(new Error('Command failed: defaults read com.figma.Desktop NSAppSleepDisabled'), {
  stderr: 'The domain/default pair of (com.figma.Desktop, NSAppSleepDisabled) does not exist\n',
})

describe('readFigmaAppNap', () => {
  it('is null off macOS, without reading anything', async () => {
    const read = (): Promise<string> => Promise.reject(new Error('read off macOS'))

    expect(await readFigmaAppNap(read, 'linux')).toBeNull()
  })

  it.each([
    ['1\n', { state: 'off' }],
    ['0\n', { state: 'on', advice: APP_NAP_ADVICE }],
  ])('reads NSAppSleepDisabled %j', async (stdout, expected) => {
    expect(await readFigmaAppNap(() => Promise.resolve(stdout), 'darwin')).toStrictEqual(expected)
  })

  it('is on when the setting was never made', async () => {
    expect(await readFigmaAppNap(() => Promise.reject(missing), 'darwin')).toStrictEqual({
      state: 'on',
      advice: APP_NAP_ADVICE,
    })
  })

  it('reports any other failure as unknown, with its message', async () => {
    const failure = new Error('spawn defaults ENOENT')

    expect(await readFigmaAppNap(() => Promise.reject(failure), 'darwin')).toStrictEqual({
      state: 'unknown',
      error: 'spawn defaults ENOENT',
    })
  })
})
