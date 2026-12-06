import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { hmacSha256Hex } from '../plugin/src/hmac.js'
import { createNonce, createProof } from '../src/handshake.js'

describe('plugin HMAC-SHA256', () => {
  it('matches RFC 4231 test case 2', () => {
    expect(hmacSha256Hex('Jefe', 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'
    )
  })

  it('matches node:crypto across message lengths that cross the padding boundaries', () => {
    const key = createNonce()

    for (let length = 0; length <= 200; length++) {
      const message = 'a'.repeat(length)

      expect(hmacSha256Hex(key, message)).toBe(createHmac('sha256', key).update(message).digest('hex'))
    }
  })

  it('matches node:crypto for a key longer than one block', () => {
    const key = 'k'.repeat(131)

    expect(hmacSha256Hex(key, 'message')).toBe(createHmac('sha256', key).update('message').digest('hex'))
  })

  it('computes the same handshake proofs as the server', () => {
    const token = createNonce()
    const hubNonce = createNonce()
    const clientNonce = createNonce()

    expect(hmacSha256Hex(token, `plugin\n${hubNonce}\n${clientNonce}`)).toBe(
      createProof(token, 'plugin', hubNonce, clientNonce)
    )

    expect(hmacSha256Hex(token, `hub\n${hubNonce}\n${clientNonce}`)).toBe(
      createProof(token, 'hub', hubNonce, clientNonce)
    )
  })
})
