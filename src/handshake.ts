import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

// Who a proof speaks for. Each side signs its own label, so a proof cannot be replayed as the other side's.
export type ProofLabel = 'plugin' | 'agent' | 'hub'

// 32 random bytes, the same size as the token: a nonce that never repeats in practice.
const NONCE_BYTES = 32

export const createNonce = (): string => randomBytes(NONCE_BYTES).toString('hex')

// HMAC-SHA256 keyed with the token over the label and both nonces. plugin/src/hmac.ts computes the same value in the
// plugin sandbox, which has no crypto API; test/handshake.test.ts checks that they agree.
export const createProof = (token: string, label: ProofLabel, hubNonce: string, clientNonce: string): string =>
  createHmac('sha256', token).update(`${label}\n${hubNonce}\n${clientNonce}`).digest('hex')

export const isValidProof = (
  proof: string,
  token: string,
  label: ProofLabel,
  hubNonce: string,
  clientNonce: string
): boolean => {
  const expected = Buffer.from(createProof(token, label, hubNonce, clientNonce), 'hex')
  const actual = Buffer.from(proof, 'hex')

  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
