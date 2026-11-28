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
