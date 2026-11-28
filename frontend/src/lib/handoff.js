// The secret of a sign-in through the pop-up window inside the Nextcloud frame (backend auth/handoff.py).
// The frame keeps the secret in memory and opens the window with its SHA-256 only (the "proof"); the code the
// window hands over works only together with the secret. SHA-256 is computed here, synchronously: window.open()
// must run in the click itself (pop-up blockers), and crypto.subtle is missing on plain http:// addresses.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const rotr = (x, n) => (x >>> n) | (x << (32 - n))

/** SHA-256 of ``data`` (a Uint8Array), as 32 bytes. */
export function sha256(data) {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const buf = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  const bits = data.length * 8
  view.setUint32(buf.length - 8, Math.floor(bits / 0x100000000))
  view.setUint32(buf.length - 4, bits >>> 0)
  const w = new Uint32Array(64)
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, k] = h
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      k = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    ;[a, b, c, d, e, f, g, k].forEach((v, i) => (h[i] = (h[i] + v) >>> 0))
  }
  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  h.forEach((v, i) => ov.setUint32(i * 4, v))
  return out
}

/** base64url without padding. */
export function base64url(bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The proof the window carries for ``secret``: base64url(SHA-256(secret)), 43 characters. */
export function proofOf(secret) {
  return base64url(sha256(new TextEncoder().encode(secret)))
}

/** A new sign-in attempt of the frame: { secret, proof }. */
export function newAttempt() {
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)))
  return { secret, proof: proofOf(secret) }
}

// No request from the sign-in window by then: the browser blocked it.
export const BLOCKED_AFTER_MS = 3000

/**
 * The frame's notice for its sign-in window after a look at what the server says of it (GET
 * /api/auth/handoff/status: state 'unknown' | 'opened' | 'done' | 'failed'), for a window that cannot report back
 * itself. shown: the notice now ('checking' | 'open' | 'blocked' | ...); handle: window.open() returned the
 * window; closed: that handle says it is closed; blocked: the frame said "blocked" before; age: milliseconds
 * since the window was opened. Done and failed are the caller's: after a grace for the window's own message.
 */
export function windowNotice({ state, shown, handle, closed, blocked, age }) {
  // Closed by the user - or cut off on its way through Nextcloud (Cross-Origin-Opener-Policy:
  // same-origin-allow-popups on its pages), which looks just the same from here, even a second after opening.
  // Only a sign-in that such a window finishes without passing it here tells the two apart ('done').
  if (handle && closed && shown === 'open' && state !== 'done' && state !== 'failed') return 'closed'
  // opened although window.open() gave nothing: cut off from this page as it opened (Cross-Origin-Opener-Policy:
  // same-origin) - unless it opened only later, after the user allowed the blocked pop-up
  if (state === 'opened' && !handle && (shown === 'checking' || shown === 'blocked')) return blocked ? 'open' : 'detached'
  if (state === 'unknown' && shown === 'checking' && age >= BLOCKED_AFTER_MS) return 'blocked'
  return shown
}
