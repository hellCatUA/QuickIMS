// A notice instead of a blank page when QuickIMS fails while it starts (an error while its code loads or
// while the app mounts). main.js imports this module first, so the listener is in place before any other
// module runs. Inside Nextcloud the likely cause is a browser that denies QuickIMS its site data in the
// frame; the way out is QuickIMS in its own tab.
let done = false

function framed() {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
}

function el(tag, text, attrs = {}) {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

function showNotice() {
  const root = document.getElementById('app')
  if (!root || root.querySelector('[data-testid=boot-failed]')) return
  const box = el('div', '', { 'data-testid': 'boot-failed', role: 'alert', style: 'max-width:420px;margin:15vh auto;padding:1rem;font:15px/1.5 system-ui,sans-serif' })
  box.append(el('h1', 'QuickIMS could not start here', { style: 'font-size:1.25rem;margin:0 0 .5rem' }))
  if (framed()) {
    box.append(el('p', 'This browser may block cookies and site data for QuickIMS inside Nextcloud.'))
    const url = new URL(location.href)
    url.searchParams.delete('embedded')
    box.append(el('a', 'Open QuickIMS in its own tab', { href: url.href, target: '_blank', rel: 'noopener' }))
  } else {
    box.append(el('p', 'Reload the page. If that does not help, allow cookies and site data for this site.'))
  }
  root.replaceChildren(box)
}

function onError() {
  if (!done) showNotice()
}
window.addEventListener('error', onError)

/** The app is mounted: later errors are the app's own business. */
export function bootDone() {
  done = true
  window.removeEventListener('error', onError)
}
