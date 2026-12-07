import {
  createKeySignIn,
  errorMessage,
  type IKeyInput,
  type IKeyOutput,
  loginCommand,
  loginRequiredHint,
  ToolError,
} from '@dumdummisha/mcp-kit'

import { SERVER_INFO } from '../server-info.js'
import { isBridgeTokenFormat } from '../token.js'
import { verifyToken } from './api.js'
import { TOKEN_SCOPES_TEXT } from './config.js'

// What figma_status reports about the personal access token: whether a usable file holds one, never the token.
export type PersonalAccessTokenStatus =
  | { file: string; state: 'stored' }
  | { file: string; state: 'missing'; next: string }
  | { file: string; state: 'unusable'; error: string }

export interface IPersonalAccessToken {
  readonly read: (signal: AbortSignal) => Promise<string>
  readonly status: (signal: AbortSignal) => Promise<PersonalAccessTokenStatus>
  readonly login: (input?: IKeyInput, output?: IKeyOutput) => Promise<void>
}

// Whitespace and control characters, which no token holds and no HTTP header value may carry; fetch's refusal of such
// a header quotes the value.
const NOT_IN_A_TOKEN = /[\s\p{Cc}]/u

// Refuses a pasted value that cannot be a personal access token before anything is sent, naming what it is instead
// and quoting none of it.
const checkPasted = (key: string): void => {
  if (NOT_IN_A_TOKEN.test(key)) {
    throw new Error(
      'The pasted value holds a space, a line break or another control character, so it is not a Figma personal ' +
        'access token. Copy the token again and paste only the token; nothing was sent or stored.'
    )
  }

  if (isBridgeTokenFormat(key)) {
    throw new Error(
      'That is the bridge token (the one in ~/.figma-mcp-bridge/token, which belongs in the Figma plugin window), not ' +
        "a Figma personal access token. Paste a personal access token from Figma's Settings > Security > Personal " +
        'access tokens instead; nothing was sent or stored.'
    )
  }
}

// The reading tools' credential: a Figma personal access token in ~/.misha-figma/personal-access-token, stored by the
// login subcommand. It is a different thing from the bridge token in ~/.figma-mcp-bridge/token, which the plugin
// handshake uses, so every message here names which token and which tools it is about.
export const personalAccessToken = (apiBaseUrl: string): IPersonalAccessToken => {
  const signIn = createKeySignIn({
    serverName: SERVER_INFO.name,
    keyLabel: 'Figma personal access token',
    fileName: 'personal-access-token',
    keySource:
      'Create a personal access token in Figma: Settings > Security > Personal access tokens, with the ' +
      `${TOKEN_SCOPES_TEXT} scopes. misha-figma's figma_outline, figma_inspect and figma_render use it; the bridge ` +
      'token the Figma plugin asks for is a different one.',
    verify: (key) => {
      checkPasted(key)

      return verifyToken(apiBaseUrl, key)
    },
  })

  const missing =
    'figma_outline, figma_inspect and figma_render need a Figma personal access token, and none is stored. They read ' +
    "files through Figma's REST API and do not use the Figma desktop app or the bridge token. " +
    loginRequiredHint({
      interactive: `Ask the user to run this in a terminal and paste a token when it asks: ${loginCommand()}`,
      blocker: `misha-figma has no Figma personal access token; run ${loginCommand()} in a terminal`,
    })

  const read = (signal: AbortSignal): Promise<string> =>
    signIn.readKey(signal).catch((error: unknown) => {
      if (error instanceof ToolError && error.code === 'AUTH_MISSING') {
        throw new ToolError(missing, 'AUTH_MISSING', { cause: error })
      }

      throw error
    })

  const status = async (signal: AbortSignal): Promise<PersonalAccessTokenStatus> => {
    try {
      await signIn.readKey(signal)

      return { file: signIn.path, state: 'stored' }
    } catch (error) {
      if (error instanceof ToolError && error.code === 'AUTH_MISSING') {
        return { file: signIn.path, state: 'missing', next: `Run in a terminal: ${loginCommand()}` }
      }

      return { file: signIn.path, state: 'unusable', error: errorMessage(error) }
    }
  }

  return { read, status, login: (input, output) => signIn.login(input, output) }
}
