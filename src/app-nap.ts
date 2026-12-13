import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// macOS App Nap throttles Figma while another app is in front: a script waiting on Figma's own async calls then
// stalls at 0% CPU, for hours, and keeps the file busy (README, Setup step 6). figma_status reports it, so an agent
// can tell the user before long work instead of waiting on a stalled script.
export type AppNap = { state: 'off' } | { state: 'on'; advice: string } | { state: 'unknown'; error: string }

export const APP_NAP_ADVICE =
  'macOS App Nap is on for Figma: while another app is in front, scripts can stall for hours. It is a setting on ' +
  "the user's Mac, so ask them: run defaults write com.figma.Desktop NSAppSleepDisabled -bool YES, then quit and " +
  'reopen Figma and run the plugin again'

type ReadDefault = (domain: string, key: string) => Promise<string>

const readDefault: ReadDefault = async (domain, key) => {
  const { stdout } = await promisify(execFile)('defaults', ['read', domain, key])

  return stdout
}

// null off macOS, where there is no App Nap. `defaults` fails naming the missing pair when the setting was never
// made, which leaves App Nap on, macOS's default; any other failure is reported as it is.
export const readFigmaAppNap = async (
  read: ReadDefault = readDefault,
  platform: NodeJS.Platform = process.platform
): Promise<AppNap | null> => {
  if (platform !== 'darwin') {
    return null
  }

  try {
    return (await read('com.figma.Desktop', 'NSAppSleepDisabled')).trim() === '1'
      ? { state: 'off' }
      : { state: 'on', advice: APP_NAP_ADVICE }
  } catch (error) {
    const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''

    if (stderr.includes('does not exist')) {
      return { state: 'on', advice: APP_NAP_ADVICE }
    }

    return { state: 'unknown', error: error instanceof Error ? error.message : String(error) }
  }
}
