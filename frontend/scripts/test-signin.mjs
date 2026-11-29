// node scripts/test-signin.mjs - the sign-in page's helpers: src/lib/handoff.js (the secret and proof of a
// sign-in through the pop-up window inside Nextcloud: SHA-256 without crypto.subtle; the frame's notice for
// that window) and safeNext() of src/lib/signin.js (?next= must stay on this site, as the server's safe_next).
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { BLOCKED_AFTER_MS, base64url, newAttempt, proofOf, sha256, windowNotice } from '../src/lib/handoff.js'
import { safeNext } from '../src/lib/signin.js'

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log('ok   - ' + name)
  } catch (e) {
    failed++
    console.log('FAIL - ' + name + '\n' + (e.stack || e))
  }
}
const hex = (u8) => Buffer.from(u8).toString('hex')
const utf8 = (s) => new TextEncoder().encode(s)

await test('SHA-256: published test vectors', () => {
  assert.equal(hex(sha256(utf8(''))), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(hex(sha256(utf8('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(hex(sha256(utf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
  assert.equal(hex(sha256(utf8('a'.repeat(1000000)))), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0')
})

await test('SHA-256: the same as Node for every length around the block boundaries', () => {
  for (let n = 0; n <= 200; n++) {
    const data = randomBytes(n)
    assert.equal(hex(sha256(new Uint8Array(data))), createHash('sha256').update(data).digest('hex'), `length ${n}`)
  }
})

await test('proof: base64url(SHA-256(secret)) without padding, as the server computes it', () => {
  // backend auth/handoff.py proof_of('abc')
  assert.equal(proofOf('abc'), 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0')
  assert.equal(base64url(Uint8Array.of(0xfb, 0xff)), '-_8')
  for (let i = 0; i < 50; i++) {
    const { secret, proof } = newAttempt()
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/)
    assert.match(proof, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(proof, createHash('sha256').update(secret).digest('base64url'))
  }
  const a = newAttempt()
  const b = newAttempt()
  assert.notEqual(a.secret, b.secret)
})

await test('window notice: a window that looks closed is "closed", also right after it opened', () => {
  // the user closed it (quickly, on Nextcloud's consent page) - or Cross-Origin-Opener-Policy cut it off on its
  // way: the frame cannot tell, so it blames no header until such a window signs in ('done', the caller)
  const open = { shown: 'open', handle: true, closed: true, blocked: false }
  for (const age of [400, 1000, BLOCKED_AFTER_MS - 1, 6000, 600000]) {
    for (const state of ['unknown', 'opened']) assert.equal(windowNotice({ ...open, state, age }), 'closed', `${state}, ${age} ms`)
  }
  // signed in or failed: the window closed itself after its message, or the caller decides after a grace
  for (const state of ['done', 'failed']) assert.equal(windowNotice({ ...open, state, age: 1000 }), 'open')
  assert.equal(windowNotice({ ...open, closed: false, state: 'opened', age: 1000 }), 'open')
  assert.equal(windowNotice({ ...open, shown: 'closed', state: 'opened', age: 9000 }), 'closed')
})

await test('window notice: blocked, or cut off as it opened (no handle)', () => {
  const none = { shown: 'checking', handle: false, closed: false, blocked: false }
  assert.equal(windowNotice({ ...none, state: 'unknown', age: BLOCKED_AFTER_MS - 1 }), 'checking')
  assert.equal(windowNotice({ ...none, state: 'unknown', age: BLOCKED_AFTER_MS }), 'blocked')
  // the server saw the window, but window.open() gave nothing: Cross-Origin-Opener-Policy: same-origin
  assert.equal(windowNotice({ ...none, state: 'opened', age: 500 }), 'detached')
  // ... unless it opened only after the user allowed the blocked pop-up
  assert.equal(windowNotice({ ...none, shown: 'blocked', blocked: true, state: 'opened', age: 9000 }), 'open')
  assert.equal(windowNotice({ ...none, shown: 'blocked', blocked: true, state: 'unknown', age: 9000 }), 'blocked')
})

await test('safeNext: paths on this site only', () => {
  const at = 'https://inv.example.com'
  for (const [value, expected] of [
    ['/items', '/items'],
    ['/items?q=1#top', '/items?q=1#top'],
    ['/scan?code=http%3A%2F%2Fexample.com%2F1', '/scan?code=http%3A%2F%2Fexample.com%2F1'],
    ['/', '/'],
    ['', '/'],
    [undefined, '/'],
    [['/items'], '/'],
    ['items', '/'],
    ['https://evil.example/x', '/'],
    ['//evil.example/x', '/'],
    ['/\\evil.example/x', '/'],
    ['/\t/evil.example/x', '/'],
    ['/\n/evil.example', '/'],
    ['\\\\evil.example', '/'],
    ['/login', '/'],
    ['/login?next=/items', '/'],
  ]) {
    assert.equal(safeNext(value, at), expected, JSON.stringify(value))
  }
  // what stays: the browser's own reading of it (a tab inside a path is dropped, as in the address bar)
  assert.equal(safeNext('/it\tems', at), '/items')
})

console.log(failed ? `${failed} failed` : 'all sign-in helper tests passed')
process.exit(failed ? 1 : 0)
