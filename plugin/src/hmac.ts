// HMAC-SHA256 (RFC 2104, FIPS 180-4) for the plugin sandbox, which has no crypto API; the plugin UI cannot use
// crypto.subtle either, because Figma does not run it in a secure context. The bridge server computes the same
// proofs with node:crypto (src/handshake.ts), and test/handshake.test.ts checks the two agree.

const ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
])

const INITIAL_HASH = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

// The eight 32-bit working variables of a SHA-256 round.
type HashWords = [number, number, number, number, number, number, number, number]

// SHA-256 works on 64-byte blocks; HMAC pads its key to one block.
const BLOCK_BYTES = 64

const rotateRight = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits))

const sha256 = (message: Uint8Array): Uint8Array => {
  // Padding: a 1 bit, zeros, then the message length in bits as a 64-bit big-endian integer, to a whole block.
  const paddedLength = Math.ceil((message.length + 9) / BLOCK_BYTES) * BLOCK_BYTES
  const padded = new Uint8Array(paddedLength)
  padded.set(message)
  padded[message.length] = 0x80

  const view = new DataView(padded.buffer)
  const bitLength = message.length * 8
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(paddedLength - 4, bitLength >>> 0)

  const hash = new Uint32Array(INITIAL_HASH)
  const schedule = new Uint32Array(64)

  for (let offset = 0; offset < paddedLength; offset += BLOCK_BYTES) {
    for (let i = 0; i < 16; i++) {
      schedule[i] = view.getUint32(offset + i * 4)
    }

    for (let i = 16; i < 64; i++) {
      const w15 = schedule[i - 15] as number
      const w2 = schedule[i - 2] as number
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3)
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10)
      schedule[i] = ((schedule[i - 16] as number) + s0 + (schedule[i - 7] as number) + s1) >>> 0
    }

    let [a, b, c, d, e, f, g, h] = Array.from(hash) as HashWords

    for (let i = 0; i < 64; i++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const choice = (e & f) ^ (~e & g)
      const t1 = (h + s1 + choice + (ROUND_CONSTANTS[i] as number) + (schedule[i] as number)) >>> 0
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + majority) >>> 0

      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }

    const results = [a, b, c, d, e, f, g, h]

    for (let i = 0; i < 8; i++) {
      hash[i] = ((hash[i] as number) + (results[i] as number)) >>> 0
    }
  }

  const digest = new Uint8Array(32)
  const digestView = new DataView(digest.buffer)

  for (let i = 0; i < 8; i++) {
    digestView.setUint32(i * 4, hash[i] as number)
  }

  return digest
}

// Tokens, nonces and labels are ASCII, so each character is one byte; anything else is a caller error.
const asciiBytes = (text: string): Uint8Array => {
  const bytes = new Uint8Array(text.length)

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)

    if (code > 0x7f) {
      throw new Error('HMAC input must be ASCII')
    }

    bytes[i] = code
  }

  return bytes
}

const toHex = (bytes: Uint8Array): string => {
  let hex = ''

  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0')
  }

  return hex
}

export const hmacSha256Hex = (key: string, message: string): string => {
  const keyBytes = asciiBytes(key)
  const block = new Uint8Array(BLOCK_BYTES)
  block.set(keyBytes.length > BLOCK_BYTES ? sha256(keyBytes) : keyBytes)

  const messageBytes = asciiBytes(message)
  const inner = new Uint8Array(BLOCK_BYTES + messageBytes.length)
  const outer = new Uint8Array(BLOCK_BYTES + 32)

  for (let i = 0; i < BLOCK_BYTES; i++) {
    inner[i] = (block[i] as number) ^ 0x36
    outer[i] = (block[i] as number) ^ 0x5c
  }

  inner.set(messageBytes, BLOCK_BYTES)
  outer.set(sha256(inner), BLOCK_BYTES)

  return toHex(sha256(outer))
}
