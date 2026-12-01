// Labels of a Quick scan batch (design F2 Q4): the items print in scan order, in chunks of 100 targets, with skip_errors,
// so one label that cannot print (not found, no template, does not render or fit) is listed and the others print. The
// template is the workflow's (none = Automatic: the item's status, category or type template); automatic prints send no
// fallback_template_id (the device default stays a print-dialog setting). A failing chunk stops the job: what printed
// stays printed, and the rest is offered again ("Print labels").
import { printLabels } from '../printing.js'

export const PRINT_CHUNK = 100

/**
 * Print item labels in chunks.
 * job: {printer, ids (item ids, in the order to print), template_id, copies, chunk, onPrompt, print (printLabels, for tests)}
 * -> {labels (printed, copies included), printed: [item ids printed], skipped: [{id, code, error}], skippedCount,
 *     error (what stopped the job, or null), rest: [item ids not tried because of it], pdf}
 */
export async function printInChunks({ printer, ids, template_id = null, copies = 1, chunk = PRINT_CHUNK, onPrompt = null, print = printLabels } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => Number.isInteger(id)))]
  const size = Math.max(1, Math.min(PRINT_CHUNK, Math.round(Number(chunk)) || PRINT_CHUNK))
  const out = { labels: 0, printed: [], skipped: [], skippedCount: 0, error: null, rest: [], pdf: false }
  for (let i = 0; i < list.length; i += size) {
    const part = list.slice(i, i + size)
    let r
    try {
      r = await print({ printer, targets: part.map((id) => ({ type: 'item', id })), template_id: template_id || null, copies, skip_errors: true, onPrompt })
    } catch (e) {
      out.error = e
      out.rest = list.slice(i)
      break
    }
    out.pdf ||= !!r?.pdf
    out.labels += Number(r?.labels) || 0
    const skipped = Array.isArray(r?.skipped) ? r.skipped : []
    out.skipped.push(...skipped)
    out.skippedCount += Math.max(Number(r?.skippedCount) || 0, skipped.length)
    const left = new Set(skipped.map((s) => s?.id).filter((id) => id !== null && id !== undefined))
    out.printed.push(...part.filter((id) => !left.has(id)))
  }
  return out
}

/** "1 label not printed", "3 labels not printed". */
export const notPrintedText = (n) => `${n} label${n === 1 ? '' : 's'} not printed`
