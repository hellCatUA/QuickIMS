// node scripts/test-site.mjs - src/lib/site.js: the setup wizard's and Administration → System's address
// checks. "Different sites" must follow the Public Suffix List (docs/nextcloud.md: two duckdns.org names
// or two tailnets are different sites) and the scheme; the QuickIMS address is only proposed when it is
// an https:// name, and http://, IP, localhost and "not the address in this browser" are warned about.
import assert from 'node:assert/strict'
import { openedAtNote, publicUrlProblems, sameSite, siteOf, suggestedPublicUrl } from '../src/lib/site.js'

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
const page = (url) => {
  const u = new URL(url)
  return { protocol: u.protocol, hostname: u.hostname, origin: u.origin }
}
const codes = (url, at) => publicUrlProblems(url, at && page(at)).map((p) => p.code)

await test('different sites, following the Public Suffix List and the scheme', async () => {
  for (const [a, b] of [
    ['https://inv.alice.duckdns.org', 'https://cloud.bob.duckdns.org'],
    ['https://a.duckdns.org', 'https://b.duckdns.org'],
    ['https://inventory.tail1234.ts.net', 'https://nextcloud.tail9999.ts.net'],
    ['https://inventory.example.co.uk', 'https://cloud.other.co.uk'],
    ['https://inv.example.com', 'http://cloud.example.com'],
    ['https://alice.github.io', 'https://bob.github.io'],
    ['https://inv.example.net', 'https://cloud.example.com'],
    ['https://192.168.1.10', 'https://192.168.1.11'],
  ]) assert.equal(await sameSite(a, b), false, `${a} vs ${b}`)
})

await test('same site', async () => {
  for (const [a, b] of [
    ['https://inventory.example.com', 'https://cloud.example.com'],
    ['https://inventory.example.com:8443', 'https://cloud.example.com'],
    ['https://inventory.tail1234.ts.net', 'https://nextcloud.tail1234.ts.net'],
    ['https://inv.example.co.uk', 'https://cloud.example.co.uk'],
    ['https://inv.test:9401', 'https://inv.test:9404'],
    ['https://192.168.1.10:8443', 'https://192.168.1.10'],
    ['https://INVENTORY.Example.com.', 'https://cloud.example.com'],
  ]) assert.equal(await sameSite(a, b), true, `${a} vs ${b}`)
  assert.equal(await siteOf('https://inventory.example.co.uk/x'), 'https://example.co.uk')
})

await test('not a URL yet: no answer', async () => {
  assert.equal(await sameSite('', 'https://cloud.example.com'), null)
  assert.equal(await sameSite('https://inv.example.com', 'cloud.example'), null)
  assert.equal(await siteOf('ftp://example.com'), null)
})

await test('the wizard proposes the browser address only when it is an https:// name', () => {
  assert.equal(suggestedPublicUrl(page('https://inventory.example.com/setup')), 'https://inventory.example.com')
  assert.equal(suggestedPublicUrl(page('https://inv.test:9401/setup')), 'https://inv.test:9401')
  for (const at of ['http://192.168.1.10:8000/setup', 'http://inventory.example.com/setup', 'https://192.168.1.10/setup',
    'https://[fd00::5]:8443/setup', 'http://localhost:8000/setup', 'https://localhost/setup', 'http://127.0.0.1:9403/setup']) {
    assert.equal(suggestedPublicUrl(page(at)), '', at)
    assert.match(openedAtNote(page(at)), /Enter the https:\/\/ address/, at)
  }
  assert.equal(openedAtNote(page('https://inventory.example.com/setup')), '')
})

await test('warnings for the QuickIMS address', () => {
  assert.deepEqual(codes('https://inventory.example.com', 'https://inventory.example.com/settings/system'), [])
  assert.deepEqual(codes('https://inventory.example.com', 'http://192.168.1.10:8000/setup'), []) // nothing to compare over http
  assert.deepEqual(codes('http://192.168.1.10:8000', 'http://192.168.1.10:8000/setup'), ['not-https-name'])
  assert.deepEqual(codes('http://inventory.example.com'), ['not-https-name'])
  assert.deepEqual(codes('https://10.0.0.5'), ['not-https-name'])
  assert.deepEqual(codes('http://localhost:8000'), ['not-https-name'])
  assert.deepEqual(codes('http://127.0.0.1:9403', 'https://inv.test:9404/settings/system'), ['not-https-name', 'differs'])
  assert.deepEqual(codes('https://inventory.example.com', 'https://inv.lan.example.com/settings/system'), ['differs'])
  assert.deepEqual(codes('https://inventory.example.com/', 'https://inventory.example.com:443/x'), [])
  assert.deepEqual(codes('not a url'), [])
  const [ip] = publicUrlProblems('http://192.168.1.10:8000', null)
  assert.match(ip.text, /^http:\/\/192\.168\.1\.10:8000 starts with http:\/\/ and uses an IP address\. /)
})

if (failed) {
  console.log(`\n${failed} test(s) failed`)
  process.exit(1)
}
console.log('\nall site.js tests passed')
