// Address checks for First Setup and Administration → System:
//  - is the QuickIMS address (public URL) one that sign-in and Nextcloud can use: https, a name, and the
//    address this browser has open;
//  - are QuickIMS and Nextcloud the same site? Browsers treat QuickIMS inside Nextcloud as a third party
//    when they are not: its cookies are then partitioned or blocked. "Same site" means the same scheme and
//    the same registrable domain, which needs the Public Suffix List (duckdns.org, ts.net, co.uk,
//    github.io … are suffixes like .com). The list (tldts) is loaded only when that check runs.
// node scripts/test-site.mjs tests this file.

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

function hostOf(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
}
export function isIpHost(hostname) {
  const h = hostOf(hostname)
  return IPV4.test(h) || h.startsWith('[') || h.includes(':')
}
export function isLocalHost(hostname) {
  const h = hostOf(hostname)
  return h === 'localhost' || h.endsWith('.localhost')
}
function parse(url) {
  try {
    const u = new URL(String(url || '').trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

/** What the setup wizard proposes as the QuickIMS address: the browser's address when it is an https://
 * name, else '' (an http:// or IP address, like http://<server-ip>:8000, is not what people should use). */
export function suggestedPublicUrl(page = globalThis.location) {
  if (!page || page.protocol !== 'https:' || isIpHost(page.hostname) || isLocalHost(page.hostname)) return ''
  return page.origin
}

/** The notice for a browser that opened the wizard where no address can be proposed ('' if none). */
export function openedAtNote(page = globalThis.location) {
  if (!page?.origin || suggestedPublicUrl(page)) return ''
  return `You opened QuickIMS at ${page.origin}. Enter the https:// address people will use - the one you set up in Nginx Proxy Manager, e.g. https://inventory.example.com.`
}

/**
 * Warnings for a QuickIMS address: http://, an IP address or localhost, or another address than the one
 * this browser has open over https. `page` is the browser's location. Returns [{ code, text }].
 */
export function publicUrlProblems(url, page = globalThis.location) {
  const u = parse(url)
  if (!u) return []
  const out = []
  const why = []
  if (u.protocol === 'http:') why.push('starts with http://')
  if (isIpHost(u.hostname)) why.push('uses an IP address')
  else if (isLocalHost(u.hostname)) why.push('points to localhost')
  if (why.length) {
    out.push({
      code: 'not-https-name',
      text: `${u.origin} ${why.join(' and ')}. Use the https:// address from Nginx Proxy Manager (e.g. https://inventory.example.com): single sign-on sends people back to this address, Nextcloud shows it in its frame (an https page cannot show an http:// one), and phones need https for the camera.`,
    })
  }
  if (page?.protocol === 'https:' && page.origin && u.origin !== page.origin) {
    out.push({
      code: 'differs',
      text: `This browser has QuickIMS open at ${page.origin}, but the QuickIMS address is ${u.origin}. The sign-in redirect URI and the Nextcloud embed URL use the QuickIMS address.`,
    })
  }
  return out
}

let pslModule = null
const psl = () => (pslModule ||= import('tldts'))

/** "scheme://registrable-domain" of a URL (the host itself for IP addresses and single names), or null. */
export async function siteOf(url) {
  const u = parse(url)
  if (!u) return null
  const host = hostOf(u.hostname)
  if (isIpHost(host)) return `${u.protocol}//${host}`
  const { getDomain } = await psl()
  return `${u.protocol}//${getDomain(host, { allowPrivateDomains: true }) || host}`
}

/** true / false, or null when one of them is not a URL yet. */
export async function sameSite(a, b) {
  const [x, y] = await Promise.all([siteOf(a), siteOf(b)])
  return x && y ? x === y : null
}
