// Turn keyboard events from a keyboard-mode (HID) scanner into characters.
//
// The scanner sends *key positions* for a US keyboard. If the computer's active layout is
// Ukrainian, the browser reports "ф" for the key the scanner meant as "a". KeyboardEvent.code
// tells us the physical key ("KeyA") no matter which layout is active, so we can rebuild the
// original text. Caps Lock is handled too: the Shift state the scanner sent is what counts.

const US = {
  Backquote: ['`', '~'], Digit1: ['1', '!'], Digit2: ['2', '@'], Digit3: ['3', '#'], Digit4: ['4', '$'],
  Digit5: ['5', '%'], Digit6: ['6', '^'], Digit7: ['7', '&'], Digit8: ['8', '*'], Digit9: ['9', '('],
  Digit0: ['0', ')'], Minus: ['-', '_'], Equal: ['=', '+'], BracketLeft: ['[', '{'], BracketRight: [']', '}'],
  Backslash: ['\\', '|'], IntlBackslash: ['\\', '|'], Semicolon: [';', ':'], Quote: ["'", '"'],
  Comma: [',', '<'], Period: ['.', '>'], Slash: ['/', '?'], Space: [' ', ' '],
  Numpad0: ['0', '0'], Numpad1: ['1', '1'], Numpad2: ['2', '2'], Numpad3: ['3', '3'], Numpad4: ['4', '4'],
  Numpad5: ['5', '5'], Numpad6: ['6', '6'], Numpad7: ['7', '7'], Numpad8: ['8', '8'], Numpad9: ['9', '9'],
  NumpadDecimal: ['.', '.'], NumpadDivide: ['/', '/'], NumpadMultiply: ['*', '*'], NumpadSubtract: ['-', '-'],
  NumpadAdd: ['+', '+'],
}
for (let i = 0; i < 26; i++) {
  const ch = String.fromCharCode(97 + i)
  US[`Key${ch.toUpperCase()}`] = [ch, ch.toUpperCase()]
}

// Control characters a scanner may send as Ctrl+key (e.g. GS separators in GS1 / carrier codes)
const CTRL = { BracketLeft: 27, Backslash: 28, BracketRight: 29 }

/** Character for a keydown event, or null for keys that do not produce text. */
export function charFromEvent(e, layout = 'auto') {
  if (e.isComposing) return null
  if (e.ctrlKey && !e.altKey && !e.metaKey) {
    if (/^Key[A-Z]$/.test(e.code)) return String.fromCharCode(e.code.charCodeAt(3) - 64)
    if (e.code in CTRL) return String.fromCharCode(CTRL[e.code])
    if (e.code === 'Digit6' && e.shiftKey) return '\x1e' // RS
    if (e.code === 'Minus' && e.shiftKey) return '\x1f' // US
    return null
  }
  if (e.metaKey) return null
  const capsOn = typeof e.getModifierState === 'function' && e.getModifierState('CapsLock')
  const ascii = e.key && e.key.length === 1 && e.key.charCodeAt(0) >= 32 && e.key.charCodeAt(0) < 127
  if (layout === 'auto' && ascii && !capsOn) return e.key
  const m = US[e.code]
  if (m) return e.shiftKey ? m[1] : m[0]
  if (e.key && e.key.length === 1) return e.key
  return null
}

export function isEditable(el) {
  if (!el || el === document.body) return false
  if (el.isContentEditable) return true
  const tag = el.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const t = (el.type || 'text').toLowerCase()
    return !['button', 'submit', 'checkbox', 'radio', 'range', 'color', 'file', 'reset', 'image'].includes(t)
  }
  return false
}
