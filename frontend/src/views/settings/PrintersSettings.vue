<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import CalibrationWizard from '@/components/printer/CalibrationWizard.vue'
import RollPreview from '@/components/printer/RollPreview.vue'
import SrpSetupHelp from '@/components/printer/SrpSetupHelp.vue'
import { del, get, post, put } from '@/lib/api'
import {
  ESCPOS_KINDS, KIND_GROUPS, SHORT_KIND_LABELS, checkPrinter, isEscpos, printerAction, printerSummary, printsDirectly, statusText,
  stillCalibrated, toastPrintError,
} from '@/lib/printing'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'
import { DEFAULT_SDK_URL, normalizeSdkUrl, sdkUrlError } from '@/lib/webprint'

const ZPL_OPTIONS = { media: 'gap', darkness: '', speed: '', rotate: 0, offset_x_dots: 0, offset_y_dots: 0, print_mode: '' }
const DEFAULT_NAMES = { escpos: 'BIXOLON SRP-S300', zpl_tcp: 'Bixolon', browser: 'Browser / PDF' }

const edit = ref(null)
const original = ref(null) // the printer as saved, to see what changed
const busy = ref(false)
const results = reactive({}) // printer id -> last check / print result shown under the printer
const working = reactive({}) // printer id -> action in progress
const calibrating = ref(null)
const reloadNeeded = ref(false)
const papers = ref([])
const previewInfo = ref(null)
const previewTemplateId = ref(null)
const previewCalibrate = ref(false)
const calibrateNext = ref(null) // id of a printer just added: the form suggests Calibrate next
// The print line width and offset the printer was opened with (saved, or the defaults of a new printer):
// a changed print line keeps or restores this offset where it fits (headDots) and warns (headWarning).
const headRef = ref(null)
let lastKind = null

// Every printer, inactive ones too (GET /api/printers): the bootstrap's store.printers lists only active ones,
// for print dialogs and device defaults, so an inactive printer could not be edited or switched on again.
const printers = ref([...store.printers])
async function loadPrinters() {
  try {
    printers.value = await get('/api/printers')
  } catch (e) {
    toastError(e)
  }
}
onMounted(loadPrinters)

const escpos = computed(() => isEscpos(edit.value))
const o = computed(() => edit.value?.options || {})
const dpmm = computed(() => ((edit.value?.dpi || 203) === 203 ? 8 : (edit.value?.dpi || 203) / 25.4))
const mm = (dots) => (Number.isFinite(Number(dots)) && dots !== '' && dots !== null ? (Number(dots) / dpmm.value).toFixed(1) : '?')
const head = computed(() => Number(o.value.head_dots) || 576)
const paperRow = computed(() => papers.value.find((p) => p.paper_mm === Number(o.value.paper_mm)) || null)
const maxWidth = computed(() => Math.max(8, Math.min(head.value, paperRow.value?.max_print_width_dots ?? head.value)))
const maxOffset = computed(() => Math.max(0, head.value - (Number(o.value.print_width_dots) || 0)))
const sdkError = computed(() => (edit.value?.kind === 'escpos_sdk' ? sdkUrlError(o.value.sdk_url) : ''))
// Wider paper than saved (or than the 40 mm default): only right if that paper is really in the printer.
const paperWider = computed(() => escpos.value && Number(o.value.paper_mm) > Number(original.value?.options?.paper_mm ?? 40))
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
// What the length estimate under the preview means for the cut settings (backend escpos.build_job): one piece per
// label (top blank + label + feed), one strip (label + gap per label; blank at the top and the feed only once), or no
// cut (label + feed per label, the tear-off feed after the last one).
const lengthNote = computed(() => {
  const label = Number(previewInfo.value?.labelHeightMm)
  if (!label) return null
  const feed = Number(o.value.feed_mm) || 0
  const gap = Number(o.value.gap_mm) || 0
  const mm1 = (v) => Math.round(v * 10) / 10
  if (o.value.cut_each === false) return { mode: 'strip', perLabel: mm1(label + gap), gap, feed }
  if (o.value.cut === 'none') return { mode: 'tear', perLabel: mm1(label + feed), feed, tear: Number(o.value.tear_feed_mm) || 0 }
  return { mode: 'piece' }
})

// Default ESC/POS options for a roll width (GET /api/printers/escpos-defaults), cached per paper and dpi.
const defaultsCache = new Map()
async function escposDefaults(paper = 40, dpi = 203) {
  const key = `${paper}/${dpi}`
  if (!defaultsCache.has(key)) {
    defaultsCache.set(key, get('/api/printers/escpos-defaults', { paper_mm: paper, dpi }).catch((e) => {
      defaultsCache.delete(key)
      throw e
    }))
  }
  const d = await defaultsCache.get(key)
  papers.value = d.papers
  return d
}

async function open(p) {
  previewInfo.value = null
  previewTemplateId.value = null
  previewCalibrate.value = false
  calibrateNext.value = null
  let copy
  if (p) {
    copy = JSON.parse(JSON.stringify(p))
    if (isEscpos(copy)) {
      const d = await escposDefaults(copy.options?.paper_mm || 40, copy.dpi || 203).catch(() => null)
      copy.options = { ...(d?.options || {}), ...copy.options } // adds device / sdk keys when switching kinds later
    } else {
      copy.options = { ...ZPL_OPTIONS, ...copy.options }
    }
  } else {
    copy = {
      name: DEFAULT_NAMES.escpos, kind: 'escpos_tcp', host: '', port: 9100, dpi: 203, options: {}, default_template_id: null,
      is_default: !printers.value.some((x) => x.is_active), is_active: true,
    }
    try {
      copy.options = { ...(await escposDefaults(40, 203)).options }
    } catch (e) {
      toastError(e)
    }
  }
  original.value = p ? JSON.parse(JSON.stringify(p)) : null
  lastKind = copy.kind
  edit.value = copy
  rememberHead()
}
function rememberHead() {
  const opts = edit.value?.options || {}
  headRef.value = isEscpos(edit.value) && Number.isInteger(Number(opts.head_dots)) && opts.head_dots !== ''
    ? { head: Number(opts.head_dots), offset: Number(opts.offset_x_dots) || 0 } : null
}

const nameFor = (kind) => (ESCPOS_KINDS.includes(kind) ? DEFAULT_NAMES.escpos : DEFAULT_NAMES[kind])
async function kindChanged() {
  const from = lastKind
  const to = edit.value.kind
  lastKind = to
  if (!edit.value.id && edit.value.name === nameFor(from)) edit.value.name = nameFor(to)
  const was = ESCPOS_KINDS.includes(from)
  const now = ESCPOS_KINDS.includes(to)
  if (now && !was) {
    // Fresh ESC/POS settings: a ZPL "shift X" of 0 would mean "print at the far left of the head", beside a narrow roll.
    if (![180, 203].includes(edit.value.dpi)) edit.value.dpi = 203
    if (!edit.value.port) edit.value.port = 9100
    edit.value.options = { ...(await escposDefaults(40, edit.value.dpi)).options }
    rememberHead()
  } else if (was && !now) {
    edit.value.options = { ...ZPL_OPTIONS }
    headRef.value = null
  }
}

async function dpiChanged() {
  if (!escpos.value) return
  const d = await escposDefaults(o.value.paper_mm || 40, edit.value.dpi)
  Object.assign(edit.value.options, {
    head_dots: d.options.head_dots, print_width_dots: d.options.print_width_dots, offset_x_dots: d.options.offset_x_dots, calibrated: false,
  })
  rememberHead()
}

// Paper preset: printable width and a centered window from the server's paper table (User's Manual p.41). The
// window is in the middle again, not where the calibration put it: calibrated is cleared (stillCalibrated()).
async function setPaper(paper) {
  if (Number(o.value.paper_mm) === paper) return
  try {
    const d = await escposDefaults(paper, edit.value.dpi || 203)
    const row = d.papers.find((x) => x.paper_mm === paper)
    const width = Math.max(8, Math.min(head.value, row?.print_width_dots ?? d.options.print_width_dots))
    Object.assign(edit.value.options, { paper_mm: paper, print_width_dots: width, offset_x_dots: Math.floor((head.value - width) / 2), calibrated: false })
  } catch (e) {
    toastError(e)
  }
}

// A narrower or wider printable width keeps the window centered where it was (the calibration stays valid).
const widthDots = computed({
  get: () => o.value.print_width_dots,
  set: (v) => {
    const opts = edit.value.options
    const before = Number(opts.print_width_dots)
    opts.print_width_dots = v
    const now = Number(v)
    if (v === '' || !Number.isInteger(now) || now % 8 || now < 8 || now > head.value || !Number.isFinite(before)) return
    opts.offset_x_dots = clamp(Number(opts.offset_x_dots) + Math.round((before - now) / 2), 0, head.value - now)
  },
})
// Print line width: the printer's own setting (Printing Width Selection in BIXOLON Utility), not the paper.
// Never re-clamps the calibrated offset silently: back at the print line the form started with, that offset
// comes back; elsewhere it stays when the window still fits, else it moves as little as possible, and
// headWarning says what changed.
const headDots = computed({
  get: () => o.value.head_dots,
  set: (v) => {
    const opts = edit.value.options
    const ref0 = headRef.value
    // offset changes made at the starting print line (nudges, a new width) belong to it
    if (ref0 && Number(opts.head_dots) === ref0.head) ref0.offset = Number(opts.offset_x_dots) || 0
    opts.head_dots = v
    const h = Number(v)
    const w = Number(opts.print_width_dots)
    if (v === '' || !Number.isInteger(h) || h < w) return // the server explains invalid values on save
    const off = ref0 ? ref0.offset : Number(opts.offset_x_dots) || 0
    opts.offset_x_dots = clamp(off, 0, h - w)
  },
})
const headWarning = computed(() => {
  const ref0 = headRef.value
  const h = Number(o.value.head_dots)
  if (!escpos.value || !ref0 || o.value.head_dots === '' || !Number.isInteger(h) || h === ref0.head) return null
  const shift = (Number(o.value.offset_x_dots) || 0) - ref0.offset
  return { from: ref0.head, to: h, offsetFrom: ref0.offset, offsetTo: Number(o.value.offset_x_dots) || 0, shift }
})
function nudge(mmDelta) {
  const opts = edit.value.options
  opts.offset_x_dots = clamp((Number(opts.offset_x_dots) || 0) + Math.round(mmDelta * dpmm.value), 0, maxOffset.value)
}

const CUT_HELP = {
  partial: 'The label hangs on by one small uncut point. Models with a taken sensor (T, TX) need this.',
  full: 'Separate pieces. Save, then try it once with Feed & cut.',
  none: 'Nothing is cut: the paper is fed past the tear bar after the last label.',
}

function clean(opts) {
  const out = {}
  for (const [k, v] of Object.entries(opts)) if (v !== '' && v !== null && v !== undefined) out[k] = v
  return out
}
function sdkOrigin(url) {
  try {
    return new URL(normalizeSdkUrl(url)).origin
  } catch {
    return null
  }
}
async function save() {
  busy.value = true
  try {
    const { id, ...body } = JSON.parse(JSON.stringify(edit.value))
    if (body.kind === 'escpos_sdk') {
      const url = normalizeSdkUrl(body.options.sdk_url)
      if (!url) throw new Error(sdkUrlError(body.options.sdk_url))
      body.options.sdk_url = url
    }
    body.options = clean(body.options)
    // same paper, print line and resolution: a fine-tuned offset stays calibrated (lib/rollfit.js stillCalibrated)
    if (isEscpos(body)) body.options.calibrated = isEscpos(original.value) && stillCalibrated(original.value, body)
    const saved = id ? await put(`/api/printers/${id}`, body) : await post('/api/printers', body)
    const before = original.value
    // The page may only reach Web Print SDK addresses it was loaded with (Content-Security-Policy connect-src).
    if (saved.kind === 'escpos_sdk' && saved.is_active
      && (!before || before.kind !== 'escpos_sdk' || !before.is_active || sdkOrigin(before.options?.sdk_url) !== sdkOrigin(saved.options?.sdk_url))) {
      reloadNeeded.value = true
    }
    edit.value.id = saved.id
    if (isEscpos(saved)) Object.assign(edit.value.options, saved.options) // the server's normalized values
    original.value = JSON.parse(JSON.stringify(saved))
    rememberHead()
    // a new BIXOLON SRP printer (or one that just became one) is not calibrated yet: say what comes next
    if (isEscpos(saved) && !saved.options.calibrated && (!before || !isEscpos(before))) calibrateNext.value = saved.id
    await Promise.all([loadBootstrap(), loadPrinters()])
    toast('Printer saved', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}

async function check(p) {
  working[p.id] = 'check'
  try {
    const r = await checkPrinter(p)
    const details = []
    if (r.model) details.push(`Model: ${r.model}`)
    if (r.firmware) details.push(`Firmware: ${r.firmware}`)
    if (p.kind === 'escpos_tcp' && r.reachable) details.push(`Status: ${statusText(r.status) || 'unknown (the printer did not answer)'}`)
    results[p.id] = { ok: r.ok, message: r.message, hint: r.hint || '', code: r.code || '', details }
    toast(r.message, r.ok ? 'ok' : 'err')
  } catch (e) {
    results[p.id] = { ok: false, message: e.message, hint: e.hint || '', code: e.code || '', details: [] }
    toastPrintError(e)
  } finally {
    delete working[p.id]
  }
}
async function act(p, action) {
  working[p.id] = action
  try {
    const r = await printerAction(p, action)
    const st = statusText(r.status)
    results[p.id] = { ok: true, message: r.message, hint: '', code: '', details: st ? [`Printer status before printing: ${st}`] : [] }
    toast(r.message, 'ok')
  } catch (e) {
    results[p.id] = { ok: false, message: e.message, hint: e.hint || '', code: e.code || '', details: [] }
    toastPrintError(e)
  } finally {
    delete working[p.id]
  }
}
const dismiss = (id) => delete results[id]
const reload = () => location.reload()
function startCalibration() {
  const p = printers.value.find((x) => x.id === calibrateNext.value)
  edit.value = null
  if (p) calibrating.value = p
}

async function remove(p) {
  if (!(await confirmDialog(`Delete printer ${p.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/printers/${p.id}`)
    await Promise.all([loadBootstrap(), loadPrinters()])
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb">
      <p class="small muted grow mb0">Network label printers receive ZPL on TCP port 9100. BIXOLON SRP receipt/linerless printers such as the SRP-S300 get each label as an image (ESC/POS) over the network, over USB on the QuickIMS server, or over USB on this computer through BIXOLON Web Print SDK. Each device can pick its own default printer under "This device".</p>
      <button class="btn primary" type="button" data-testid="printer-new" @click="open(null)"><Icon name="plus" size="sm" /> Printer</button>
    </div>
    <div v-if="reloadNeeded" class="notice warn small" data-testid="printer-reload-notice">
      <Icon name="alert-outline" size="sm" />
      <div class="grow">Reload this page before printing through BIXOLON Web Print SDK: the browser only lets the page reach the Web Print SDK address that was saved when the page was loaded.</div>
      <button class="btn small" type="button" @click="reload">Reload page</button>
    </div>
    <div class="card flush">
      <div v-for="p in printers" :key="p.id" class="list-item printer-row" :class="{ inactive: !p.is_active }" :data-testid="`printer-${p.id}`">
        <Icon :name="isEscpos(p) ? 'printer-pos' : 'printer'" class="muted" />
        <span class="grow"><span class="title">{{ p.name }} <span v-if="p.is_default" class="chip tiny info">default</span>
          <span v-if="!p.is_active" class="chip tiny" data-testid="printer-inactive" title="Not offered in print dialogs; Edit to switch it on again">inactive</span>
          <span v-if="isEscpos(p) && !p.options?.calibrated" class="chip tiny warn" data-testid="printer-uncalibrated" title="The horizontal offset has not been measured for this paper and print line: Calibrate">not calibrated</span></span>
          <span class="sub">{{ printerSummary(p) }}<template v-if="!isEscpos(p) || p.dpi !== 203"> · {{ p.dpi }} dpi</template><template v-if="isEscpos(p)"> · offset {{ p.options.offset_x_dots }} dots</template></span></span>
        <span class="printer-actions">
          <Icon v-if="working[p.id]" name="sync" size="sm" class="spin muted" />
          <template v-if="p.is_active">
          <button v-if="p.kind !== 'browser'" class="btn small" type="button" :disabled="!!working[p.id]" data-testid="printer-check" @click="check(p)">Check</button>
          <button v-if="printsDirectly(p)" class="btn small" type="button" :disabled="!!working[p.id]" data-testid="printer-test" @click="act(p, 'test')">Test print</button>
          <template v-if="isEscpos(p)">
            <button class="btn small" type="button" :disabled="!!working[p.id]" data-testid="printer-align" @click="act(p, 'calibrate')">Alignment print</button>
            <button class="btn small" type="button" :disabled="!!working[p.id]" data-testid="printer-feed-cut" @click="act(p, 'feed-cut')">Feed &amp; cut</button>
            <button class="btn small" type="button" :disabled="!!working[p.id]" data-testid="printer-calibrate" @click="calibrating = p"><Icon name="ruler" size="sm" /> Calibrate</button>
          </template>
          </template>
          <button class="btn ghost icon-only small" type="button" title="Edit" data-testid="printer-edit" @click="open(p)"><Icon name="pencil" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" title="Delete" data-testid="printer-delete" @click="remove(p)"><Icon name="delete" size="sm" /></button>
        </span>
        <div v-if="results[p.id]" class="notice small print-result" :class="results[p.id].ok ? 'ok' : 'error'" data-testid="printer-result">
          <Icon :name="results[p.id].ok ? 'check-circle-outline' : 'alert-circle'" size="sm" />
          <div class="grow">
            <div>{{ results[p.id].message }}</div>
            <div v-if="results[p.id].hint" class="muted">{{ results[p.id].hint }}</div>
            <div v-if="results[p.id].details.length" data-testid="printer-result-details">{{ results[p.id].details.join(' · ') }}</div>
            <button v-if="results[p.id].code === 'reload'" class="btn small mt" type="button" @click="reload">Reload page</button>
          </div>
          <button class="btn ghost icon-only small" type="button" title="Dismiss" @click="dismiss(p.id)"><Icon name="close" size="sm" /></button>
        </div>
      </div>
      <div v-if="!printers.length" class="empty small">No printers. Labels can still be printed as PDF.</div>
    </div>
    <SrpSetupHelp />

    <Modal v-if="edit" :wide="escpos" :title="edit.id ? `Printer: ${edit.name}` : 'New printer'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label for="pr-name">Name</label><input id="pr-name" v-model="edit.name" /></div>
        <div class="field">
          <label for="pr-kind">Connection</label>
          <select id="pr-kind" v-model="edit.kind" data-testid="printer-kind" @change="kindChanged">
            <optgroup v-for="g in KIND_GROUPS" :key="g.label" :label="g.label">
              <option v-for="k in g.kinds" :key="k" :value="k">{{ SHORT_KIND_LABELS[k] }}</option>
            </optgroup>
          </select>
        </div>
        <template v-if="edit.kind === 'zpl_tcp' || edit.kind === 'escpos_tcp'">
          <div class="field"><label for="pr-host">IP address / host</label><input id="pr-host" v-model="edit.host" class="mono" placeholder="192.168.1.50" data-testid="printer-host" /></div>
          <div class="field"><label for="pr-port">Port</label><input id="pr-port" v-model.number="edit.port" type="number" min="1" max="65535" data-testid="printer-port" /></div>
        </template>
        <div v-if="edit.kind === 'escpos_usb'" class="field" style="grid-column: 1 / -1">
          <label for="pr-device">Device on the QuickIMS server</label>
          <input id="pr-device" v-model="edit.options.device" class="mono" placeholder="/dev/usb/lp0" data-testid="printer-device" />
          <span class="help">The printer's device file inside the QuickIMS container, usually /dev/usb/lp0. In docker-compose.yml set <code>USB_PRINTER</code> and <code>device_cgroup_rules</code> (see docs/printing.md): QuickIMS then starts even while the printer is off and prints once it is switched on. With <code>devices:</code> instead, Docker does not start QuickIMS while the printer is off or unplugged.</span>
        </div>
        <template v-if="edit.kind === 'escpos_sdk'">
          <div class="field">
            <label for="pr-sdk-url">Web Print SDK address</label>
            <input id="pr-sdk-url" v-model="edit.options.sdk_url" class="mono" :placeholder="DEFAULT_SDK_URL" data-testid="printer-sdk-url" />
            <span v-if="sdkError" class="error" data-testid="printer-sdk-url-error">{{ sdkError }}</span>
            <span class="help">Windows: {{ DEFAULT_SDK_URL }} - on macOS the SDK uses HTTPS by default: https://127.0.0.1:18080/WebPrintSDK/ (trust the BIXOLON certificate in Keychain Access). Safari needs the https address.</span>
          </div>
          <div class="field">
            <label for="pr-sdk-name">Logical name (as set in BIXOLON Web Print SDK)</label>
            <input id="pr-sdk-name" v-model="edit.options.sdk_printer" placeholder="Printer1" autocapitalize="off" data-testid="printer-sdk-name" />
            <span class="help">The same name on every computer that prints (case-sensitive). The SDK's own example name is Printer1.</span>
          </div>
        </template>
        <div class="field">
          <label for="pr-dpi">Resolution</label>
          <select v-if="escpos" id="pr-dpi" v-model.number="edit.dpi" @change="dpiChanged"><option :value="203">203 dpi (SRP-S300)</option><option :value="180">180 dpi</option></select>
          <select v-else id="pr-dpi" v-model.number="edit.dpi"><option :value="203">203 dpi</option><option :value="300">300 dpi</option><option :value="600">600 dpi</option></select>
        </div>
        <div class="field"><label for="pr-tpl">Default template</label>
          <select id="pr-tpl" v-model="edit.default_template_id"><option :value="null">Per item/location type</option><option v-for="t in store.templates" :key="t.id" :value="t.id">{{ t.name }}</option></select>
          <span class="help" data-testid="printer-template-help">Used for direct prints when the item's status and category choose no template and this device has no default.</span>
        </div>
      </div>
      <div v-if="edit.kind === 'escpos_sdk'" class="notice info small">
        <Icon name="information-outline" size="sm" />
        <div>This browser sends the labels to BIXOLON Web Print SDK on this computer, which passes them to the printer on USB (or, on Windows, also on a serial COM port). Install the SDK on every computer that prints and add the printer there under the same Logical name. QuickIMS must be opened over HTTPS; after saving, reload the page once.</div>
      </div>

      <template v-if="escpos">
        <fieldset data-testid="escpos-paper">
          <legend>Paper and position</legend>
          <div class="field">
            <label>Paper width (roll)</label>
            <div class="paper-presets" role="radiogroup" aria-label="Paper width">
              <button v-for="pp in papers" :key="pp.paper_mm" type="button" role="radio" :aria-checked="Number(o.paper_mm) === pp.paper_mm"
                      :class="{ on: Number(o.paper_mm) === pp.paper_mm }" :data-testid="`paper-${pp.paper_mm}`" @click="setPaper(pp.paper_mm)">
                <span class="big">{{ pp.paper_mm }} mm</span><span class="tiny">prints {{ pp.print_mm }} mm</span>
              </button>
            </div>
            <span class="help">Set by the partitions in the printer (40 mm: both partitions at Positions #1 and #2). A new paper width puts the print in the middle again: then calibrate.</span>
          </div>
          <div v-if="paperWider" class="notice warn small" data-testid="paper-wider-warning">
            <Icon name="alert-outline" size="sm" />
            <div>Choose {{ o.paper_mm }} mm only if that paper and its partitions are in the printer. Printing wider than the loaded paper puts dots on the bare platen roller beside it.</div>
          </div>
          <div class="form-grid three">
            <div class="field">
              <label for="pr-width">Printable width (dots)</label>
              <input id="pr-width" v-model.lazy.number="widthDots" type="number" min="8" :max="maxWidth" step="8" data-testid="escpos-width" />
              <span class="help">{{ mm(o.print_width_dots) }} mm; at most {{ maxWidth }} dots ({{ mm(maxWidth) }} mm) on this paper. A multiple of 8.</span>
            </div>
            <div class="field">
              <label for="pr-offset">Horizontal offset (dots)</label>
              <div class="input-group">
                <button class="btn" type="button" title="Move the print 1 mm to the left" data-testid="offset-minus" @click="nudge(-1)">−1 mm</button>
                <input id="pr-offset" v-model.number="o.offset_x_dots" type="number" min="0" :max="maxOffset" data-testid="escpos-offset" />
                <button class="btn" type="button" title="Move the print 1 mm to the right" data-testid="offset-plus" @click="nudge(1)">+1 mm</button>
              </div>
              <span class="help">{{ mm(o.offset_x_dots) }} mm from the left end of the print line (0 to {{ maxOffset }} dots). Calibrate measures it.</span>
            </div>
            <div class="field">
              <label for="pr-head">Print line width (dots)</label>
              <input id="pr-head" v-model.lazy.number="headDots" type="number" min="8" step="8" data-testid="escpos-head" />
              <span class="help">{{ mm(o.head_dots) }} mm, not the paper width. The SRP-S300 prints 576 dots (72 mm) unless Printing Width Selection was changed in BIXOLON Utility.</span>
            </div>
            <div class="field">
              <label for="pr-align">Label position</label>
              <select id="pr-align" v-model="o.align"><option value="center">Center of the printable width</option><option value="left">Left</option><option value="right">Right</option></select>
            </div>
            <div class="field">
              <label for="pr-rotate">Rotate</label>
              <select id="pr-rotate" v-model.number="o.rotate"><option :value="0">0°</option><option :value="90">90°</option><option :value="180">180°</option><option :value="270">270°</option></select>
            </div>
            <div class="field"><label class="check" style="margin-top: 1.6rem"><input v-model="o.auto_rotate" type="checkbox" data-testid="escpos-auto-rotate" /> Rotate labels that are too wide</label></div>
          </div>
          <div v-if="headWarning" class="notice warn small" data-testid="head-changed-warning">
            <Icon name="alert-outline" size="sm" />
            <div>Print line width changed from {{ headWarning.from }} to {{ headWarning.to }} dots. Set it only to the printer's own Printing Width Selection in BIXOLON Utility (if your printer has it); it is not the paper width.
              <template v-if="headWarning.shift"> The horizontal offset had to change from {{ headWarning.offsetFrom }} to {{ headWarning.offsetTo }} dots, so the labels move {{ mm(Math.abs(headWarning.shift)) }} mm to the {{ headWarning.shift < 0 ? 'left' : 'right' }}.</template>
              After saving, print the alignment frame and calibrate again.</div>
          </div>
        </fieldset>

        <fieldset data-testid="escpos-preview">
          <legend>Preview on the roll</legend>
          <div class="row wrap mb small">
            <select v-model="previewTemplateId" class="grow" style="min-width: 12rem; max-width: 24rem" aria-label="Template for the preview" :disabled="previewCalibrate">
              <option :value="null">{{ edit.default_template_id ? 'Default template of this printer' : 'Default item template' }}</option>
              <option v-for="t in store.templates" :key="t.id" :value="t.id">{{ t.name }} · {{ t.width_mm }}×{{ t.height_mm }} mm</option>
            </select>
            <div class="pill-toggle">
              <button type="button" :class="{ on: !previewCalibrate }" @click="previewCalibrate = false">Label</button>
              <button type="button" :class="{ on: previewCalibrate }" data-testid="preview-alignment" @click="previewCalibrate = true">Alignment print</button>
            </div>
          </div>
          <RollPreview :kind="edit.kind" :options="o" :dpi="edit.dpi" :template-id="previewTemplateId || edit.default_template_id" :calibrate="previewCalibrate" @info="previewInfo = $event" />
          <p v-if="!previewCalibrate && lengthNote" class="small mt mb0" data-testid="piece-length">
            Label {{ previewInfo.labelWidthMm }} × {{ previewInfo.labelHeightMm }} mm as printed<template v-if="previewInfo.rotation"> (turned {{ previewInfo.rotation }}°)</template>.
            <template v-if="lengthNote.mode === 'strip'">
              One strip per print: about <strong>{{ lengthNote.perLabel }} mm</strong> per label ({{ previewInfo.labelHeightMm }} mm label + {{ lengthNote.gap }} mm gap), plus <template v-if="previewInfo.topMarginMm !== null">{{ previewInfo.topMarginMm }} mm</template><template v-else>the</template> blank at the top and {{ lengthNote.feed }} mm feed<template v-if="o.cut === 'none'"> + {{ o.tear_feed_mm }} mm tear-off feed</template> at the end.
            </template>
            <template v-else-if="lengthNote.mode === 'tear'">
              No cut: about <strong>{{ lengthNote.perLabel }} mm</strong> per label ({{ previewInfo.labelHeightMm }} mm label + {{ lengthNote.feed }} mm feed); after the last label the paper moves {{ lengthNote.tear }} mm more for the tear bar.
            </template>
            <template v-else>
              Each piece is about <strong>{{ previewInfo.pieceMm }} mm</strong> long:
              <template v-if="previewInfo.topMarginMm !== null">{{ previewInfo.topMarginMm }} mm blank at the top + </template>{{ previewInfo.labelHeightMm }} mm label + {{ o.feed_mm }} mm feed<template v-if="previewInfo.topMarginMm === null">, plus the blank at the top (not measured yet: Calibrate measures it)</template>.
            </template>
          </p>
        </fieldset>

        <fieldset data-testid="escpos-cut">
          <legend>Cutting</legend>
          <div class="form-grid three">
            <div class="field">
              <label for="pr-cut">Cut</label>
              <select id="pr-cut" v-model="o.cut" data-testid="escpos-cut-mode"><option value="partial">Partial cut</option><option value="full">Full cut</option><option value="none">No cut (tear off)</option></select>
              <span class="help">{{ CUT_HELP[o.cut] }}</span>
            </div>
            <div class="field">
              <label for="pr-cut-each">Several labels</label>
              <select id="pr-cut-each" v-model="o.cut_each"><option :value="true">Cut after each label</option><option :value="false">One strip, cut after the last label</option></select>
            </div>
            <div v-if="o.cut_each === false" class="field">
              <label for="pr-gap">Gap between labels (mm)</label>
              <input id="pr-gap" v-model.number="o.gap_mm" type="number" min="0" max="50" step="0.5" />
              <span class="help">With a dashed line to cut along.</span>
            </div>
            <div class="field">
              <label for="pr-feed">Feed before cut (mm)</label>
              <input id="pr-feed" v-model.number="o.feed_mm" type="number" min="0" max="50" step="0.5" />
              <span class="help">Blank paper after each label.</span>
            </div>
            <div v-if="o.cut === 'none'" class="field">
              <label for="pr-tear">Tear-off feed (mm)</label>
              <input id="pr-tear" v-model.number="o.tear_feed_mm" type="number" min="0" max="100" step="1" />
              <span class="help">After the last label, so it passes the tear bar.</span>
            </div>
          </div>
        </fieldset>

        <fieldset data-testid="escpos-printing">
          <legend>Printing</legend>
          <div class="form-grid three">
            <div class="field">
              <label for="pr-top">Measured top margin (mm)</label>
              <input id="pr-top" v-model.number="o.top_margin_mm" type="number" min="0" max="50" step="0.5" placeholder="not measured" />
              <span class="help">Blank paper from the cut to the first printed line. Only for the length estimate.</span>
            </div>
            <div class="field">
              <label for="pr-oy">Blank rows before each label</label>
              <input id="pr-oy" v-model.number="o.offset_y_dots" type="number" min="0" max="800" />
              <span class="help">{{ mm(o.offset_y_dots) }} mm.</span>
            </div>
            <div v-if="edit.kind !== 'escpos_sdk'" class="field">
              <label for="pr-timeout">Timeout (seconds)</label>
              <input id="pr-timeout" v-model.number="o.timeout" type="number" min="1" max="120" />
            </div>
            <div class="field">
              <label for="pr-threshold">Black threshold (1-255)</label>
              <input id="pr-threshold" v-model.number="o.threshold" type="number" min="1" max="255" />
              <span class="help">Gray darker than this prints black, without dithering. 128 suits most labels.</span>
            </div>
          </div>
          <label v-if="edit.kind !== 'escpos_usb'" class="check"><input v-model="o.status_check" type="checkbox" /> Check the printer status before printing</label>
          <p v-if="edit.kind !== 'escpos_usb'" class="small muted mb0">With the cover open, no paper or a cutter error nothing is sent.<template v-if="edit.kind === 'escpos_tcp'"> If the printer does not answer the status request, QuickIMS prints anyway.</template></p>
        </fieldset>
      </template>

      <fieldset v-if="edit.kind === 'zpl_tcp'">
        <legend>Advanced</legend>
        <div class="form-grid three">
          <div class="field"><label>Media</label><select v-model="edit.options.media"><option value="gap">Gap labels</option><option value="mark">Black mark</option><option value="continuous">Continuous</option><option value="">Printer setting</option></select></div>
          <div class="field"><label>Print mode</label><select v-model="edit.options.print_mode"><option value="">Printer setting</option><option value="direct">Direct thermal</option><option value="transfer">Thermal transfer</option></select></div>
          <div class="field"><label>Darkness 0-30</label><input v-model="edit.options.darkness" type="number" min="0" max="30" placeholder="printer" /></div>
          <div class="field"><label>Speed (ips)</label><input v-model="edit.options.speed" type="number" min="1" max="14" placeholder="printer" /></div>
          <div class="field"><label>Rotate</label><select v-model.number="edit.options.rotate"><option :value="0">0°</option><option :value="90">90°</option><option :value="180">180°</option><option :value="270">270°</option></select></div>
          <div class="field"><label>Shift X / Y (dots)</label><div class="input-group"><input v-model.number="edit.options.offset_x_dots" type="number" /><input v-model.number="edit.options.offset_y_dots" type="number" /></div></div>
        </div>
      </fieldset>
      <div class="row wrap checks">
        <label class="check"><input v-model="edit.is_default" type="checkbox" /> Default printer</label>
        <label class="check"><input v-model="edit.is_active" type="checkbox" data-testid="printer-active" /> Active</label>
      </div>
      <p class="small muted mb0">Inactive printers are not offered in print dialogs or as a device's default printer; they stay in this list, where Edit switches them on again.</p>
      <div v-if="calibrateNext && edit.id === calibrateNext" class="notice info small mt" data-testid="calibrate-next">
        <Icon name="ruler" size="sm" />
        <div class="grow">Next: <strong>Calibrate</strong>. QuickIMS prints an alignment frame, you measure the blank paper left and right of it, and QuickIMS centers the labels on the roll.<template v-if="reloadNeeded"> Reload the page first, then press Calibrate in the printer list.</template></div>
        <button v-if="!reloadNeeded" class="btn small primary" type="button" data-testid="calibrate-next-start" @click="startCalibration"><Icon name="ruler" size="sm" /> Calibrate</button>
      </div>
      <div v-if="reloadNeeded && edit.kind === 'escpos_sdk'" class="notice warn small mt">
        <Icon name="alert-outline" size="sm" />
        <div class="grow">Saved. Reload the page before printing: the browser only reaches Web Print SDK addresses that were saved when the page was loaded.</div>
        <button class="btn small" type="button" @click="reload">Reload page</button>
      </div>
      <SrpSetupHelp v-if="escpos" class="mt" />
      <template #footer>
        <button class="btn" type="button" @click="edit = null">Close</button>
        <button class="btn primary" type="button" :disabled="busy || !edit.name" data-testid="printer-save" @click="save">Save</button>
      </template>
    </Modal>
    <CalibrationWizard v-if="calibrating" :printer="calibrating" @saved="loadPrinters" @close="calibrating = null" />
  </div>
</template>

<style scoped>
.printer-row { flex-wrap: wrap; }
.printer-row.inactive > .icon, .printer-row.inactive > .grow { opacity: 0.6; }
.printer-row > .grow { min-width: 14rem; }
.printer-row .sub { white-space: normal; overflow-wrap: anywhere; }
/* the name wraps instead of an ellipsis, so its chips (default, inactive, not calibrated) stay readable on a phone */
.printer-row .title { display: flex; flex-wrap: wrap; align-items: center; gap: 0.15rem 0.4rem; white-space: normal; overflow: visible; overflow-wrap: anywhere; }
.printer-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.35rem; margin-left: auto; }
.print-result { flex-basis: 100%; margin: 0; }
.print-result .grow { min-width: 0; overflow-wrap: anywhere; }
.paper-presets { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 0.4rem; }
.paper-presets button {
  display: flex; flex-direction: column; align-items: center; gap: 0.1rem; padding: 0.5rem 0.25rem; min-height: 56px;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--bg-elev); color: var(--text);
  font: inherit; cursor: pointer;
}
.paper-presets button:hover { background: var(--bg-hover); }
.paper-presets button .big { font-size: 1.1rem; font-weight: 700; white-space: nowrap; }
.paper-presets button .tiny { color: var(--text-muted); text-align: center; }
.paper-presets button.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.paper-presets button.on .tiny { color: var(--accent); }
@media (max-width: 480px) {
  .paper-presets { gap: 0.3rem; }
  .paper-presets button { padding: 0.45rem 0.1rem; }
  .paper-presets button .big { font-size: 0.92rem; }
}
.checks { gap: 0.4rem 1.5rem; }
</style>
