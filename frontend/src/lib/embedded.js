// QuickIMS shown inside another site's page (Nextcloud's External sites frame).
// Embedded mode follows from being in a frame only. The External sites URL carries ?embedded=1, but the same
// URL also opens at top level - "Open in new tab" from the frame, External sites "Redirect" on phones - and
// such a tab must behave like any other: the normal top bar, no "Open in new tab", the normal camera messages.

export function isFramed() {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
}

/** ``href`` (default: this page) without the embedded parameter, for QuickIMS in a tab of its own. */
export function standaloneUrl(href = location.href) {
  const url = new URL(href, location.origin)
  url.searchParams.delete('embedded')
  return url.href
}

/** Open ``href`` (default: this page) in a new tab of its own. Also a click handler (the event is ignored). */
export function openStandalone(href) {
  window.open(standaloneUrl(typeof href === 'string' ? href : location.href), '_blank', 'noopener')
}
