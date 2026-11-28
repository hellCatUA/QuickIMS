/**
 * The sign-in page's ?next=: a path on this site, else '/'. The browser's own URL parser decides, as it does
 * for the address that uses the value later: '//host', '/\host' and '/<tab>/host' lead to another site (the
 * server's safe_next refuses the same). The sign-in page itself is no target either.
 */
export function safeNext(value, origin = location.origin) {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/'
  let url
  try {
    url = new URL(value, origin)
  } catch {
    return '/'
  }
  if (url.origin !== origin || url.pathname.startsWith('/login')) return '/'
  return url.pathname + url.search + url.hash
}

// "Signed out" state of this tab: after Sign out, the login page does not start single sign-on by
// itself (with "Sign in automatically" on, the Nextcloud session would sign the user straight back
// in) until the user presses the single sign-on button or signs in with a local account. Kept in
// memory and in sessionStorage (survives a reload where the browser allows storage; inside Nextcloud
// it may not), and the login page also gets ?manual=1, which works without any storage.
const KEY = 'qims.signedOut'
let signedOutHere = false

export function markSignedOut() {
  signedOutHere = true
  try {
    sessionStorage.setItem(KEY, '1')
  } catch {
    /* storage denied */
  }
}
export function isSignedOut() {
  if (signedOutHere) return true
  try {
    return sessionStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}
export function clearSignedOut() {
  signedOutHere = false
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    /* storage denied */
  }
}
