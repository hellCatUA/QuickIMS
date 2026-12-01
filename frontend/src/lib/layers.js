// Sheets, popovers and dialogs opened on top of another dialog (design §3.9).
//
// Modal.vue closes on Escape through a keydown listener on window in the bubble phase, so every open
// Modal reacts to the same Escape: a sheet opened over a dialog would close together with the dialog.
// A layer registered here is closed first. One keydown listener on window in the capture phase - it
// runs before the listeners of any element and before the bubble listeners on window - closes only
// the top-most layer on Escape and stops the event, so neither the dialog underneath nor a lower
// sheet reacts. Modal.vue, IconPicker and LocationPicker stay unchanged.
//
//   const release = openLayer(() => (open.value = false))   // when the sheet opens
//   release()                                                // when it closes or unmounts
//
// close() may keep the layer open (e.g. while it asks "Discard changes?"); the layer stays the top
// one until release() is called, and a later Escape calls close() again. release() can be called
// more than once. Pure module (no Vue): runs in Node with a window stub.

const stack = []
let listening = false

function onKeyDown(e) {
  if (e.key !== 'Escape' || e.isComposing || !stack.length) return
  const top = stack[stack.length - 1]
  e.stopPropagation()
  try {
    top.close(e)
  } catch (err) {
    console.error(err)
  }
}

function listen(on) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  if (on && !listening) window.addEventListener('keydown', onKeyDown, true)
  else if (!on && listening) window.removeEventListener('keydown', onKeyDown, true)
  listening = on
}

/** Register a layer that Escape closes before anything under it. -> release() */
export function openLayer(close) {
  const entry = { close: typeof close === 'function' ? close : () => {} }
  stack.push(entry)
  listen(true)
  let released = false
  return function release() {
    if (released) return
    released = true
    const i = stack.lastIndexOf(entry)
    if (i >= 0) stack.splice(i, 1)
    if (!stack.length) listen(false)
  }
}
