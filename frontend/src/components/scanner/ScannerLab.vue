<script setup>
// Lab tab: tests that find out what this scanner really does where the User Guide is silent
// (lib/scanner/honeywell/lab.js), the report for support, the photo command options, and a
// console for raw menu commands. Every test puts back what it changed.
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import {
  PROBES,
  bel,
  buildReport,
  clearLog,
  command,
  hw,
  hwSettings,
  labState,
  photoBody,
  restoreAllTests,
  runAutoProbes,
  runProbe,
  trigger,
} from '@/lib/scanner/honeywell'
import { serial } from '@/lib/scanner/serial'
import { confirmDialog, copyText, downloadBlob, fmtDate, toast } from '@/lib/ui'

const PROBE_ICONS = {
  commands: 'console',
  identity: 'identifier',
  customPitch: 'sine-wave',
  hostAck: 'swap-horizontal',
  bel: 'bell-ring',
  belBeepOff: 'bell-off',
  menuSound: 'music-note',
  errorTone: 'alert',
  photo: 'camera-iris',
  trigger: 'gesture-tap-button',
}
// Help under a test's question, and what "do it again" repeats (for answers the user missed).
const ASK_HINTS = {
  bel: { icon: 'bell-ring', hint: 'Missed it? Press "Beep again" and listen to the scanner.', repeat: 'Beep again' },
  belBeepOff: { icon: 'bell-ring', hint: 'Missed it? Press "Beep again" and listen to the scanner.', repeat: 'Beep again' },
  menuSound: { icon: 'music-note', hint: 'The setup-code sound is what the scanner plays when you scan a programming barcode from the User Guide.' },
  errorTone: { icon: 'alert', hint: 'Listen to the scanner while you scan the code.' },
  trigger: { icon: 'lightbulb', hint: 'Missed it? Press "Trigger again" and look at the front of the scanner.', repeat: 'Trigger again' },
}
const ANSWER_ICONS = { yes: 'check', no: 'close', unsure: 'help-circle', skip: 'chevron-right' }

const ready = computed(() => hw.status === 'ready')
const connected = computed(() => serial.connected && hw.status !== 'disconnected')
const autoRunning = ref(false)
const busy = computed(() => !!labState.running || autoRunning.value)

function resultOf(id) {
  return labState.results[id] || hw.caps.probes?.[id] || null
}
function fromEarlier(id) {
  return !labState.results[id] && !!hw.caps.probes?.[id]
}
function statusText(id) {
  if (labState.running === id) return 'Running…'
  const r = resultOf(id)
  if (!r) return 'Not run yet'
  return { ok: 'Done', failed: 'Failed', skipped: 'Skipped' }[r.status] || r.status
}
function chipClass(id) {
  if (labState.running === id) return 'info'
  return { ok: 'ok', failed: 'err', skipped: '' }[resultOf(id)?.status] || ''
}
function canRun(p) {
  if (busy.value) return false
  if (p.id === 'commands') return ready.value || hw.status === 'no-reply'
  return ready.value
}

// ---- questions from the tests ----------------------------------------------------------------
const askState = reactive({ open: false, probe: null, context: '', question: '', choices: [], testCode: false, resolve: null })

// Plain-language wording for the questions of lib/scanner/honeywell/lab.js. Unknown questions are
// shown as they are, split into what happened (context) and the question itself.
const PLAIN = {
  'QuickIMS just sent one BEL character. Did the scanner beep?': {
    context: 'QuickIMS just asked the scanner to beep once (with a BEL signal).',
    question: 'Did the scanner beep just now?',
  },
  'The good-read beep is off for this test. QuickIMS sent one BEL. Did the scanner beep?': {
    context: 'For this test the normal scan beep is switched off for a moment. QuickIMS just asked the scanner to beep once.',
    question: 'Did the scanner beep just now?',
  },
  'QuickIMS just sent a temporary command that changes nothing. Did the scanner play its setup-code sound?': {
    context: 'QuickIMS just sent the scanner a setting that changes nothing (only until it is unplugged).',
    question: 'Did the scanner play its setup-code sound just now?',
  },
  'And now (a saved command that changes nothing)?': {
    context: 'QuickIMS sent the same setting again, this time saved in the scanner (it still changes nothing).',
    question: 'Did the scanner play its setup-code sound this time?',
  },
  'QuickIMS started a scan. Did the scanner light up?': {
    context: 'QuickIMS just started a scan, as if the trigger had been pulled.',
    question: 'Did the scanner light up just now?',
  },
}
function splitQuestion(text) {
  const t = String(text || '').trim()
  if (PLAIN[t]) return PLAIN[t]
  const parts = t.split(/(?<=[.!?])\s+(?=[A-Z])/)
  const question = parts.pop() || ''
  return { context: parts.join(' '), question }
}

function ask(text, choices, extra = {}) {
  return new Promise((resolve) => {
    const { context, question } = splitQuestion(text)
    Object.assign(askState, { open: true, probe: labState.running, context, question, choices: choices || [], testCode: !!extra?.testCode, resolve })
  })
}
function answer(value) {
  const r = askState.resolve
  Object.assign(askState, { open: false, resolve: null })
  r?.(value)
}
const askHint = computed(() => ASK_HINTS[askState.probe] || null)
const askTitle = computed(() => PROBES.find((p) => p.id === askState.probe)?.title || 'Scanner test')
const repeating = ref(false)
async function repeatAction() {
  if (repeating.value) return
  repeating.value = true
  try {
    const ok = askState.probe === 'trigger' ? await trigger(true) : await bel(1)
    if (!ok) toast('Could not send it to the scanner', 'err')
  } finally {
    repeating.value = false
  }
}
// The scanner went away while a question is open: close it (the test is skipped and cleans up).
watch(
  () => hw.status,
  (s) => {
    if (s === 'disconnected' && askState.open) answer(null)
  },
)

async function run(p) {
  if (!canRun(p)) return
  try {
    const r = await runProbe(p.id, ask)
    if (r.status === 'failed') toast(`${p.title}: ${r.summary}`, 'err')
  } catch (e) {
    toast(e?.message || String(e), 'err')
  }
}
async function runAuto() {
  if (busy.value || !ready.value) return
  autoRunning.value = true
  try {
    const out = await runAutoProbes()
    const failedN = out.filter((r) => r.status === 'failed').length
    toast(failedN ? `Automatic tests finished: ${failedN} of ${out.length} failed` : `Automatic tests finished (${out.length} tests)`, failedN ? 'warn' : 'ok')
  } catch (e) {
    toast(e?.message || String(e), 'err')
  } finally {
    autoRunning.value = false
  }
}

// ---- report ------------------------------------------------------------------------------------
function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
}
function scannerSlug() {
  return String(hw.identity?.serialNumber || '').replace(/[^A-Za-z0-9_-]/g, '') || 'scanner'
}
function copyReport() {
  copyText(buildReport())
}
function downloadReport() {
  downloadBlob(new Blob([buildReport() + '\n'], { type: 'text/plain' }), `quickims-${scannerSlug()}-report-${stamp()}.txt`)
}

// ---- photo command options (spec: storage '!'|'.'|'', SYN M CR prefix, transfer protocol) ----------
const photoCommandText = computed(() => `${hwSettings.photo.prefix !== false ? '⟨SYN⟩M⟨CR⟩' : ''}${photoBody()}${hwSettings.photo.storage ?? '!'}`)

// ---- console --------------------------------------------------------------------------------------
const con = reactive({ body: '', storage: '!', prefix: true, hex: false, sending: false, last: null, history: [], hpos: -1 })
const STATUS_TEXT = {
  ack: 'ACK - accepted',
  enq: 'ENQ - unknown command or setting',
  nak: 'NAK - value out of range',
  mixed: 'Partly accepted',
  none: 'No status in the reply',
  timeout: 'No reply',
  disconnected: 'Not connected',
  error: 'Could not send',
  cancelled: 'Canceled',
}
const STATUS_CHIP = { ack: 'ok', enq: 'warn', nak: 'warn', mixed: 'warn', timeout: 'err', disconnected: 'err', error: 'err' }
const EXAMPLES = ['BEPLVL?', 'BEP?', 'BEPFQ1*', 'TRGSSW?', 'REVINF', 'PLGINF', 'HSTACK?']
// Commands that change the interface or erase settings: confirm first (the serial port can vanish).
const DANGER = [
  { re: /^DEF(ALT|OVR)/i, why: 'resets the scanner settings (factory defaults). The scanner returns to keyboard mode and the serial port disappears.' },
  { re: /^PAP\d/i, why: 'changes the scanner interface (PAP124 = USB keyboard). The serial port disappears and QuickIMS loses the connection.' },
  { re: /^TRM(?!USB130(\D|$))/i, why: 'changes the scanner interface. The serial port can disappear and QuickIMS loses the connection.' },
  { re: /^HSTACK1/i, why: 'turns on Host ACK: the scanner then waits for an answer from the computer after every scan, which QuickIMS does not send (documented for cordless scanners only).' },
  { re: /^USBACK1/i, why: 'turns on ACK/NAK mode: the scanner then waits for an answer after every transmission, which QuickIMS does not send.' },
]

// The first dangerous part of a command ('DEFALT', 'BEPLVL2;PAP124'); queries ('PAP?') are harmless.
function dangerOf(body) {
  for (const part of String(body).split(';')) {
    const p = part.trim()
    if (!p || /[?^*]$/.test(p)) continue
    const d = DANGER.find((x) => x.re.test(p))
    if (d) return d
  }
  return null
}

async function send() {
  let body = con.body.trim()
  if (!body || con.sending) return
  // typed with its storage character ('BEPLVL?.'): use it
  const last = body.slice(-1)
  if (last === '.' || last === '!') {
    con.storage = last
    body = body.slice(0, -1)
  }
  if (!body) return
  const danger = dangerOf(body)
  if (danger && !(await confirmDialog('Send this command?', `${body} ${danger.why}\n\nSend it anyway?`, { confirmText: 'Send', danger: true }))) return
  con.sending = true
  const storage = con.storage
  try {
    const r = await command(body, { storage, prefix: con.prefix })
    con.last = { body, storage, prefix: con.prefix, status: r.status, ms: r.ms, items: r.items || [], text: r.text || '', error: r.error || '' }
  } catch (e) {
    con.last = { body, storage, prefix: con.prefix, status: 'error', ms: 0, items: [], text: '', error: e?.message || String(e) }
  } finally {
    con.sending = false
  }
  con.history = [body, ...con.history.filter((h) => h !== body)].slice(0, 30)
  con.hpos = -1
}
function historyStep(dir) {
  if (!con.history.length) return
  con.hpos = Math.max(-1, Math.min(con.history.length - 1, con.hpos + dir))
  con.body = con.hpos < 0 ? '' : con.history[con.hpos]
}
function useExample(x) {
  con.body = x
  con.storage = '!'
}

const logEl = ref(null)
const stick = ref(true)
const shownLog = computed(() => hw.log.slice(-300))
function timeOf(at) {
  const d = new Date(at)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}
const DIR_CHIP = { tx: 'info', rx: 'ok', error: 'err', info: '' }
const DIR_TEXT = { tx: 'TX', rx: 'RX', error: 'ERR', info: 'INFO' }
function onLogScroll() {
  const el = logEl.value
  if (el) stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}
watch(
  () => [hw.log.length, hw.log[hw.log.length - 1]],
  async () => {
    if (!stick.value) return
    await nextTick()
    if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight
  },
)
function downloadLog() {
  const lines = hw.log.map((e) => `${new Date(e.at).toISOString()} ${(DIR_TEXT[e.dir] || e.dir).padEnd(4)} ${e.text}${e.hex ? `\n${' '.repeat(29)}${e.hex}` : ''}`)
  downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/plain' }), `quickims-${scannerSlug()}-log-${stamp()}.txt`)
}

onBeforeUnmount(() => {
  if (askState.open) answer(null) // the running test is skipped and restores what it changed
  restoreAllTests().catch(() => {})
})
</script>

<template>
  <div>
    <div class="card">
      <div class="card-head"><h2>Lab</h2><Icon name="flask" class="muted" /></div>
      <p class="small">
        The User Guide does not say everything about how this scanner behaves over the serial port (for example which
        tone a BEL plays, or how a photo is sent). These tests find out on your scanner. Every test puts back what it
        changed; results are kept on this computer for this scanner<template v-if="hw.identity?.serialNumber"> (S/N {{ hw.identity.serialNumber }})</template>.
      </p>
      <div v-if="!ready" class="notice warn small" data-testid="lab-not-ready">
        <Icon name="alert" size="sm" />
        <span v-if="hw.status === 'no-reply'">The scanner does not answer commands. Only the first test ("Commands and replies") can run - see the Connection tab for the setup steps.</span>
        <span v-else-if="hw.status === 'checking'">Checking the scanner…</span>
        <span v-else>Connect the scanner (Connection tab) to run the tests.</span>
      </div>
      <div class="btn-row mb">
        <button class="btn primary" type="button" data-testid="lab-run-auto" :disabled="busy || !ready" @click="runAuto">
          <Icon :name="autoRunning ? 'refresh' : 'play'" size="sm" :class="{ spin: autoRunning }" /> Run automatic tests
        </button>
        <button class="btn" type="button" data-testid="lab-report-copy" @click="copyReport"><Icon name="content-copy" size="sm" /> Copy report</button>
        <button class="btn" type="button" data-testid="lab-report-download" @click="downloadReport"><Icon name="download" size="sm" /> Download report</button>
      </div>

      <div class="list" style="border: 1px solid var(--border); border-radius: var(--radius)">
        <div v-for="p in PROBES" :key="p.id" class="list-item" style="align-items: flex-start" :data-testid="`lab-row-${p.id}`">
          <Icon :name="PROBE_ICONS[p.id] || 'test-tube'" class="muted" />
          <div class="grow">
            <div class="row wrap" style="gap: 0.35rem">
              <span class="strong">{{ p.title }}</span>
              <span class="chip tiny">{{ p.kind === 'auto' ? 'Automatic' : 'Asks you' }}</span>
              <span v-if="p.experimental" class="chip warn tiny">Experimental</span>
              <span class="chip tiny" :class="chipClass(p.id)" :data-testid="`lab-status-${p.id}`">{{ statusText(p.id) }}</span>
            </div>
            <div v-if="resultOf(p.id)?.summary" class="small" style="overflow-wrap: anywhere" :data-testid="`lab-summary-${p.id}`">
              {{ resultOf(p.id).summary }}
              <span v-if="fromEarlier(p.id)" class="tiny muted"> (earlier: {{ fmtDate(resultOf(p.id).at) }})</span>
            </div>
            <div class="tiny muted">{{ p.help }}</div>
            <img v-if="p.id === 'photo' && labState.photoUrl" :src="labState.photoUrl" alt="Photo from the test" data-testid="lab-photo-image" style="max-height: 120px; margin-top: 0.4rem; border-radius: var(--radius-sm)" />
          </div>
          <button class="btn small" type="button" :data-testid="`lab-probe-${p.id}`" :disabled="!canRun(p)" @click="run(p)">
            <Icon :name="labState.running === p.id ? 'refresh' : 'play'" size="sm" :class="{ spin: labState.running === p.id }" /> Run
          </button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Photo command (troubleshooting)</h2>
      <p class="small muted">
        The User Guide does not say exactly how photo commands are framed, or which transfer protocol a scanner in USB Serial
        mode uses by default (p. 225: 2P for USB, 3P Hmodem for RS232 - QuickIMS cannot read Hmodem). Change these only if
        the Photo test above fails, then run it again.
      </p>
      <div class="form-grid three">
        <div class="field">
          <label for="lab-photo-storage">Storage character</label>
          <select id="lab-photo-storage" v-model="hwSettings.photo.storage" data-testid="lab-photo-storage">
            <option value="!">! - temporary table (QuickIMS default)</option>
            <option value=".">. - saved table</option>
            <option value="">None</option>
          </select>
        </div>
        <div class="field">
          <label for="lab-photo-protocol">Transfer protocol</label>
          <select id="lab-photo-protocol" v-model="hwSettings.photo.protocol" data-testid="lab-photo-protocol">
            <option value="2">2P - none, the USB default (QuickIMS default)</option>
            <option value="0">0P - none (raw data)</option>
            <option value="">No P modifier (the scanner's own setting)</option>
          </select>
        </div>
        <div class="field" style="justify-content: flex-end">
          <label class="check"><input v-model="hwSettings.photo.prefix" type="checkbox" data-testid="lab-photo-prefix" /> Send the SYN M CR prefix</label>
        </div>
      </div>
      <div class="tiny muted mono" style="overflow-wrap: anywhere">Sent: {{ photoCommandText }}</div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Console</h2><Icon name="console" class="muted" /></div>
      <p class="small muted">
        Send one menu command and see the raw reply. Type it without the SYN M CR prefix and without the final
        "." or "!" - choose them here. Queries: <span class="mono">?</span> current value,
        <span class="mono">^</span> default, <span class="mono">*</span> range (for example <span class="mono">BEPLVL?</span>).
        With "!" a query reads the active settings, with "." the saved ones.
      </p>
      <form class="row wrap" style="align-items: flex-end" @submit.prevent="send">
        <div class="field mb0" style="flex: 1 1 12rem">
          <label for="console-input">Command</label>
          <input
            id="console-input"
            v-model="con.body"
            class="mono"
            type="text"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            placeholder="BEPLVL?"
            data-testid="console-input"
            @keydown.up.prevent="historyStep(1)"
            @keydown.down.prevent="historyStep(-1)"
          />
        </div>
        <div class="field mb0">
          <label for="console-storage">Ends with</label>
          <select id="console-storage" v-model="con.storage" data-testid="console-storage" style="width: auto">
            <option value="!">! (temporary / active)</option>
            <option value=".">. (saved)</option>
            <option value="">nothing</option>
          </select>
        </div>
        <label class="check small" style="margin-bottom: 0.55rem"><input v-model="con.prefix" type="checkbox" data-testid="console-prefix" /> SYN M CR prefix</label>
        <button class="btn primary" type="submit" data-testid="console-send" :disabled="!connected || con.sending || !con.body.trim()">
          <Icon :name="con.sending ? 'refresh' : 'chevron-right'" size="sm" :class="{ spin: con.sending }" /> Send
        </button>
      </form>
      <div class="row wrap mt" style="gap: 0.35rem">
        <span class="tiny muted">Examples:</span>
        <button v-for="x in EXAMPLES" :key="x" class="btn ghost small mono" type="button" @click="useExample(x)">{{ x }}</button>
      </div>
      <div v-if="!connected" class="notice warn small mt"><Icon name="alert" size="sm" /><span>Connect the scanner to send commands.</span></div>

      <div v-if="con.last" class="mt" data-testid="console-reply">
        <div class="row wrap">
          <span class="chip" :class="STATUS_CHIP[con.last.status] || ''" data-testid="console-status">{{ STATUS_TEXT[con.last.status] || con.last.status }}</span>
          <span class="mono small" style="overflow-wrap: anywhere">{{ con.last.prefix ? '⟨SYN⟩M⟨CR⟩' : '' }}{{ con.last.body }}{{ con.last.storage }}</span>
          <span v-if="con.last.ms" class="tiny muted">{{ con.last.ms }} ms</span>
        </div>
        <div v-if="con.last.error" class="error small">{{ con.last.error }}</div>
        <table v-if="con.last.items.length" class="table small mt">
          <thead><tr><th>Tag</th><th>Sub</th><th>Value</th><th>Status</th></tr></thead>
          <tbody>
            <tr v-for="(it, i) in con.last.items.slice(0, 60)" :key="i">
              <td class="mono">{{ it.tag }}</td><td class="mono">{{ it.sub }}</td><td class="mono" style="overflow-wrap: anywhere">{{ it.data }}</td><td>{{ String(it.status || '').toUpperCase() }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="con.last.items.length > 60" class="tiny muted">… and {{ con.last.items.length - 60 }} more (see the log or the settings dump).</div>
        <pre v-if="con.last.text && !con.last.items.length" class="mono small mt" style="white-space: pre-wrap; background: var(--bg-sunken); padding: 0.6rem; border-radius: var(--radius-sm); margin-bottom: 0">{{ con.last.text }}</pre>
        <pre v-else-if="con.last.text && /\n/.test(con.last.text)" class="mono small mt" style="white-space: pre-wrap; background: var(--bg-sunken); padding: 0.6rem; border-radius: var(--radius-sm); margin-bottom: 0">{{ con.last.text }}</pre>
      </div>

      <div class="row wrap mt">
        <h3 style="margin: 0; flex: 1">Log</h3>
        <label class="check small"><input v-model="con.hex" type="checkbox" data-testid="console-hex" /> Hex</label>
        <button class="btn ghost small" type="button" data-testid="console-clear" @click="clearLog"><Icon name="delete" size="sm" /> Clear</button>
        <button class="btn ghost small" type="button" data-testid="console-download" :disabled="!hw.log.length" @click="downloadLog"><Icon name="download" size="sm" /> Download</button>
      </div>
      <div
        ref="logEl"
        class="mono tiny mt"
        data-testid="console-log"
        style="max-height: 340px; overflow-y: auto; background: var(--bg-sunken); border-radius: var(--radius-sm); padding: 0.4rem 0.5rem"
        @scroll="onLogScroll"
      >
        <div v-if="!shownLog.length" class="muted">Nothing sent or received yet.</div>
        <div v-for="(e, i) in shownLog" :key="`${e.at}-${i}`" class="row top" style="gap: 0.4rem; padding: 0.1rem 0; border-bottom: 1px dashed var(--border)">
          <span class="muted" style="white-space: nowrap">{{ timeOf(e.at) }}</span>
          <span class="chip tiny" :class="DIR_CHIP[e.dir] || ''" style="min-width: 2.6rem; justify-content: center">{{ DIR_TEXT[e.dir] || e.dir }}</span>
          <span style="overflow-wrap: anywhere; min-width: 0">{{ con.hex && e.hex ? e.hex : e.text }}</span>
        </div>
      </div>
      <div v-if="hw.log.length > shownLog.length" class="tiny muted">Showing the last {{ shownLog.length }} of {{ hw.log.length }} lines; Download has all of them.</div>
    </div>

    <Modal v-if="askState.open" :title="askTitle" @close="answer(null)">
      <div data-testid="lab-ask-dialog">
        <div class="row top" style="gap: 0.75rem">
          <Icon :name="askHint?.icon || 'help-circle'" size="lg" class="muted" />
          <div class="grow">
            <p v-if="askState.context" style="margin-bottom: 0.4rem">{{ askState.context }}</p>
            <p style="font-size: 1.2rem; font-weight: 700; margin-bottom: 0.4rem" data-testid="lab-ask-question">{{ askState.question }}</p>
            <p v-if="askHint?.hint" class="small muted">{{ askHint.hint }}</p>
          </div>
        </div>
        <div v-if="askState.testCode" class="center mb">
          <img src="/scanner-test-code.svg" alt="Test code to scan" data-testid="lab-test-code" style="width: 200px; max-width: 70vw; background: #fff; padding: 10px; border-radius: var(--radius-sm)" />
        </div>
        <div class="btn-row" style="justify-content: center">
          <button
            v-for="c in askState.choices"
            :key="c.value"
            class="btn large"
            :class="{ primary: c.value === 'yes' }"
            type="button"
            style="min-width: 7rem"
            :data-testid="`lab-answer-${c.value}`"
            @click="answer(c.value)"
          >
            <Icon :name="ANSWER_ICONS[c.value] || 'chevron-right'" size="sm" /> {{ c.label }}
          </button>
        </div>
        <div v-if="askHint?.repeat" class="center mt">
          <button class="btn ghost small" type="button" data-testid="lab-ask-repeat" :disabled="repeating" @click="repeatAction">
            <Icon name="refresh" size="sm" /> {{ askHint.repeat }}
          </button>
        </div>
        <p class="tiny muted center mt mb0">Closing this window skips the test; anything it changed is put back.</p>
      </div>
    </Modal>
  </div>
</template>
