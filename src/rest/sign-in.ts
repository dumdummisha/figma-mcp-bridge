import { type IStoredSignIn, PublicToolError, secretFields, storedSignIn } from '@dumdummisha/mcp-kit'

import { SERVER_INFO } from '../server-info.js'
import { isBridgeTokenFormat } from '../token.js'
import { verifyToken } from './api.js'
import { TOKEN_SCOPES_TEXT } from './config.js'

// Figma's account settings, whose Security tab lists the personal access tokens.
export const TOKEN_PAGE = 'https://www.figma.com/settings'

const TOKEN_LABEL = 'Figma personal access token'

// Whitespace and control characters, which no token holds and no HTTP header value may carry; fetch's refusal of such
// a header quotes the value.
const NOT_IN_A_TOKEN = /[\s\p{Cc}]/u

// Refuses a pasted value that cannot be a personal access token before anything is sent, naming what it is instead
// and quoting none of it.
const checkPasted = (key: string): void => {
  if (NOT_IN_A_TOKEN.test(key)) {
    throw new PublicToolError(
      'The pasted value holds a space, a line break or another control character, so it is not a Figma personal ' +
        'access token. Copy the token again and paste only the token; nothing was sent or stored.',
      'VALIDATION_ERROR'
    )
  }

  if (isBridgeTokenFormat(key)) {
    throw new PublicToolError(
      'That is the bridge token (the one in ~/.figma-mcp-bridge/token, which belongs in the Figma plugin window), not ' +
        "a Figma personal access token. Paste a personal access token from Figma's Settings > Security > Personal " +
        'access tokens instead; nothing was sent or stored.',
      'VALIDATION_ERROR'
    )
  }
}

// The reading tools' credential: a Figma personal access token the human pastes into the page figma_login opens,
// stored in ~/.misha-figma/sign-in/ once Figma lets it read files. It is a different thing from the bridge token in
// ~/.figma-mcp-bridge/token, which the plugin handshake uses. Figma names no owner for a token with only the file
// scopes, so the sign-in records proof of access, not an identity.
export const figmaSignIn = (apiBaseUrl: string): IStoredSignIn =>
  storedSignIn({
    serverInfo: SERVER_INFO,
    prefix: 'figma',
    slot: 'personal-access-token',
    label: TOKEN_LABEL,
    acquire: async (ctx) => {
      const { token } = await secretFields({
        title: TOKEN_LABEL,
        issuerPage: TOKEN_PAGE,
        details: [
          'In Figma, open Settings > Security > Personal access tokens and generate a token with the ' +
            `${TOKEN_SCOPES_TEXT} scopes. misha-figma's figma_outline, figma_inspect and figma_render use it; the ` +
            'bridge token the Figma plugin asks for is a different one.',
        ],
        fields: [{ name: 'token', label: TOKEN_LABEL, kind: 'secret', check: checkPasted }],
      })(ctx)

      return token
    },
    verify: async (token, signal) => {
      await verifyToken(apiBaseUrl, token, signal)

      return null
    },
    revoke: `Revoke the token in Figma under Settings > Security > Personal access tokens (${TOKEN_PAGE}).`,
  })
