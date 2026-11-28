<script setup>
// Advanced tab: settings profiles (export / import / recommended), the full settings dump,
// scanner information, maintenance (test menu, keyboard mode, factory reset) and QuickIMS-side
// connection settings. Everything that changes the scanner is confirmed first; the interface
// change and the factory reset need an extra "I understand" check.
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import SettingControl from './SettingControl.vue'
import {
  ACTIONS,
  ALL_KEYS,
  BY_KEY,
  RECOMMENDED,
  applySettings,
  diffSettings,
  exportProfile,
  factoryReset,
  hw,
  parseProfile,
  readSettings,
  resetHwSettings,
  runAction,
  settingsDump,
  visible,
} from '@/lib/scanner/honeywell'
import { confirmDialog, downloadBlob, fmtDate, toast } from '@/lib/ui'
import { forgetPrepared } from './scannerPage'

const ready = computed(() => hw.status === 'ready')
const busy = ref('') // export | import | recommended | dump | revinf | plginf | testmenu | keyboard | reset
const notice = ref(null) // { kind: 'ok'|'warn'|'error'|'info', text, steps? }
const noticeEl = ref(null)
// The result of an action further down the page (factory reset, keyboard mode) must be seen.
watch(notice, async (n) => {
  if (!n) return
  await nextTick()
  noticeEl.value?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
})

const STATUS_TEXT = {
  ack: 'saved',
  nak: 'value refused (NAK)',
  enq: 'not known to this scanner (ENQ)',
  timeout: 'no reply',
  disconnected: 'scanner disconnected',
  error: 'could not be sent',
  cancelled: 'cancelled',
  mixed: 'partly accepted',
}
const statusText = (s) => STATUS_TEXT[s] || s
const actionText = (s) => (s === 'ack' ? 'done' : statusText(s)) // commands such as VSUFCR or DEFALT

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
}
function scannerSlug() {
  return String(hw.identity?.serialNumber || '').replace(/[^A-Za-z0-9_-]/g, '') || 'scanner'
}
function identityLine(id = hw.identity) {
  if (!id) return ''
  return [id.model, id.serialNumber && `S/N ${id.serialNumber}`, id.firmware].filter(Boolean).join(' · ')
}

// ---- profiles -----------------------------------------------------------------------------------
async function exportProfileFile() {
  if (!ready.value || busy.value === 'export') return false
  busy.value = 'export'
  try {
    const got = await readSettings(ALL_KEYS, { table: 'saved' })
    const n = Object.keys(got).length
    if (!n) {
      notice.value = { kind: 'error', text: 'The scanner did not send its settings, so nothing was exported.' }
      return false
    }
    const profile = exportProfile(got, hw.identity)
    downloadBlob(new Blob([JSON.stringify(profile, null, 2) + '\n'], { type: 'application/json' }), `quickims-${scannerSlug()}-settings-${stamp()}.json`)
    const missing = ALL_KEYS.filter((k) => !(k in got))
    const unknown = missing.filter((k) => hw.unsupported[k])
    const noReply = missing.filter((k) => !hw.unsupported[k])
    let text = `Exported ${n} saved settings.`
    if (unknown.length) text += ` Not available on this scanner: ${unknown.join(', ')}.`
    if (noReply.length) text += ` The scanner stopped answering, so these are missing: ${noReply.join(', ')}.`
    notice.value = { kind: noReply.length ? 'warn' : 'ok', text }
    return true
  } finally {
    busy.value = ''
  }
}

const fileInput = ref(null)
function pickImport() {
  if (!ready.value || busy.value) return
  fileInput.value?.click()
}

// The diff dialog, shared by "Import and apply" and "Apply recommended".
const diff = ref(null) // { title, intro, source, rows, actions, skipped, unknown, invalid, changes, result }
const applying = ref(false)

async function openDiff({ title, intro = '', source = '', settings, actions = [], unknown = [], invalid = [], scanner = null }) {
  const keys = Object.keys(settings)
  const current = keys.length ? await readSettings(keys, { table: 'saved' }) : {}
  const skipped = keys.filter((k) => hw.unsupported[k])
  const wanted = Object.fromEntries(Object.entries(settings).filter(([k]) => !hw.unsupported[k]))
  const rows = diffSettings(current, wanted)
  diff.value = {
    title,
    intro,
    source,
    scanner,
    rows,
    actions,
    skipped,
    unknown,
    invalid,
    changes: Object.fromEntries(rows.map((r) => [r.key, r.to])),
    unchanged: keys.length - skipped.length - rows.length,
    result: null,
  }
}

async function onImportFile(e) {
  const f = e.target.files?.[0]
  e.target.value = ''
  if (!f) return
  notice.value = null
  if (f.size > 512 * 1024) {
    notice.value = { kind: 'error', text: `${f.name} is too large to be a QuickIMS scanner profile.` }
    return
  }
  busy.value = 'import'
  try {
    const text = await f.text()
    const p = parseProfile(text)
    if (p.error) {
      notice.value = { kind: 'error', text: `${f.name}: ${p.error}` }
      return
    }
    let scanner = null
    try {
      const data = JSON.parse(text)
      if (data?.scanner || data?.exportedAt) scanner = { ...(data.scanner || {}), exportedAt: data.exportedAt || '' }
    } catch {
      /* parseProfile already accepted it */
    }
    await openDiff({ title: 'Import scanner settings', source: f.name, settings: p.settings, unknown: p.unknown, invalid: p.invalid, scanner })
  } catch (err) {
    notice.value = { kind: 'error', text: `Could not read ${f.name}: ${err?.message || err}` }
  } finally {
    busy.value = ''
  }
}

async function openRecommended() {
  if (!ready.value || busy.value) return
  busy.value = 'recommended'
  notice.value = null
  try {
    const actions = (RECOMMENDED.actions || []).map((body) => {
      const a = Object.values(ACTIONS).find((x) => x.body === body)
      return { body, label: a?.label || body, help: a?.help || '' }
    })
    await openDiff({ title: 'Apply the recommended settings for QuickIMS', intro: RECOMMENDED.help, settings: { ...RECOMMENDED.settings }, actions })
  } finally {
    busy.value = ''
  }
}

const nothingToDo = computed(() => !!diff.value && !diff.value.rows.length && !diff.value.actions.length)

async function applyDiff() {
  const d = diff.value
  if (!d || applying.value || nothingToDo.value) return
  applying.value = true
  const lines = []
  let bad = 0
  try {
    for (const a of d.actions) {
      const r = await runAction(a.body)
      a.status = r.status
      if (r.status !== 'ack') bad++
      lines.push(`${a.label}: ${actionText(r.status)}`)
      if (r.status === 'disconnected') break
    }
    if (Object.keys(d.changes).length && hw.status !== 'disconnected') {
      const r = await applySettings(d.changes)
      for (const row of d.rows) {
        row.status = r.perKey[row.key] || r.status
        if (row.status !== 'ack') bad++
      }
      const okN = d.rows.filter((row) => row.status === 'ack').length
      lines.push(`${okN} of ${d.rows.length} settings saved`)
    }
    d.result = { kind: bad ? 'warn' : 'ok', text: bad ? `Done, but not everything was accepted. ${lines.join(' · ')}` : `Done. ${lines.join(' · ')}` }
  } catch (err) {
    d.result = { kind: 'error', text: err?.message || String(err) }
  } finally {
    applying.value = false
  }
}
function closeDiff() {
  if (applying.value) return
  if (diff.value?.result) notice.value = diff.value.result
  diff.value = null
}

// ---- full settings dump ---------------------------------------------------------------------------
const dumpTable = ref('saved')
async function downloadDump() {
  if (!ready.value || busy.value) return
  busy.value = 'dump'
  notice.value = null
  try {
    const r = await settingsDump({ table: dumpTable.value })
    let body = r.text
    if (!r.lines.length) {
      if (!r.raw?.length) {
        notice.value = { kind: 'error', text: `The scanner did not send its settings (${statusText(r.status)}).` }
        return
      }
      body = `# The reply could not be split into settings; raw reply (control bytes shown as ⟨…⟩):\n${visible(r.raw)}`
    }
    const head = [`# QuickIMS - Honeywell scanner settings, ${dumpTable.value} table (query "?")`, `# ${new Date().toISOString()}`]
    if (identityLine()) head.push(`# ${identityLine()}`)
    head.push('# KEY=value per line; (NAK)/(ENQ) mark items the scanner did not answer with ACK.', '')
    downloadBlob(new Blob([head.join('\n') + '\n' + body + '\n'], { type: 'text/plain' }), `quickims-${scannerSlug()}-${dumpTable.value}-settings-${stamp()}.txt`)
    notice.value = r.lines.length
      ? { kind: r.status === 'timeout' ? 'warn' : 'ok', text: `${r.lines.length} settings downloaded (${(r.ms / 1000).toFixed(1)} s).${r.status === 'timeout' ? ' The reply may be incomplete (time-out).' : ''}` }
      : { kind: 'warn', text: 'The reply was downloaded as raw text because it could not be split into settings.' }
  } finally {
    busy.value = ''
  }
}

// ---- scanner information ----------------------------------------------------------------------------
const info = ref(null) // { title, text, status }
async function showInfo(kind) {
  if (!ready.value || busy.value) return
  const a = kind === 'revinf' ? ACTIONS.showRevision : ACTIONS.listApps
  busy.value = kind
  try {
    const r = await runAction(a.body)
    const empty = r.status === 'ack' ? (kind === 'plginf' ? 'The scanner listed no apps.' : '(The scanner sent no text.)') : ''
    info.value = { title: a.label, text: r.text || empty, status: r.status }
  } finally {
    busy.value = ''
  }
}

// ---- maintenance ------------------------------------------------------------------------------------
const testMenuKey = ref(0)
function readTestMenu() {
  if (ready.value && hw.values.TSTMNU === undefined && !hw.unsupported.TSTMNU) readSettings(['TSTMNU'])
}
onMounted(readTestMenu)
watch(() => hw.status, readTestMenu)

async function setTestMenu(value) {
  if (!ready.value) return
  busy.value = 'testmenu'
  try {
    const r = await applySettings({ TSTMNU: value })
    const st = r.perKey.TSTMNU
    if (st === 'ack') toast(value === '1' ? 'Test menu on (saved in the scanner)' : 'Test menu off', 'ok')
    else toast(`Test menu: ${statusText(st)}`, 'err')
  } catch (err) {
    toast(err?.message || String(err), 'err')
  } finally {
    busy.value = ''
    testMenuKey.value++ // show what the scanner really has now
  }
}

// Strong confirmation: consequences + an "I understand" check before the button works.
const strong = reactive({ open: false, title: '', intro: '', points: [], check: '', confirmText: '', offerExport: false, checked: false, resolve: null })
function strongConfirm(opts) {
  return new Promise((resolve) => Object.assign(strong, { offerExport: false, ...opts, open: true, checked: false, resolve }))
}
function closeStrong(result) {
  const r = strong.resolve
  Object.assign(strong, { open: false, resolve: null })
  r?.(result)
}

const COMEBACK = [
  'Scan the "USB Serial" barcode in the User Guide (p. 12). On Windows, install Honeywell\'s USB serial driver first - without it the scanner may stop scanning.',
  'Then connect again (Scanner settings → Connect) and run "Prepare scanner for QuickIMS" on the Connection tab.',
]

async function keyboardMode() {
  if (!ready.value || busy.value) return
  const ok = await strongConfirm({
    title: 'Switch the scanner to keyboard mode?',
    intro: 'The scanner leaves USB Serial (COM port) mode and works like a USB keyboard (PC).',
    points: [
      'The serial port disappears: QuickIMS loses the connection right away.',
      'Sounds, scanning and code settings, photos, the trigger button, scanner beeps for QuickIMS and the Lab only work in USB Serial mode.',
      'The scanner then types its scans into whatever window is active; QuickIMS still understands keyboard scans while its window is active.',
      'The keyboard-mode code also adds a CR suffix (User Guide p. 11).',
      `To come back: ${COMEBACK[0]}`,
    ],
    check: 'I know how to switch the scanner back to USB Serial mode.',
    confirmText: 'Switch to keyboard mode',
  })
  if (!ok) return
  busy.value = 'keyboard'
  try {
    const r = await runAction(ACTIONS.keyboardMode.body)
    if (r.status === 'ack' || r.status === 'disconnected' || r.status === 'timeout') {
      notice.value = {
        kind: r.status === 'ack' || r.status === 'disconnected' ? 'ok' : 'warn',
        text: r.status === 'timeout'
          ? 'No reply to the keyboard-mode command. If the scanner now types into other windows, it switched anyway.'
          : 'The scanner is switching to USB keyboard mode; the serial connection ends.',
        steps: ['QuickIMS reads it as a keyboard scanner (This device → Barcode scanner (keyboard mode)).', `To use USB Serial again: ${COMEBACK[0]}`, COMEBACK[1]],
      }
    } else notice.value = { kind: 'error', text: `The scanner did not switch (${statusText(r.status)}).` }
  } finally {
    busy.value = ''
  }
}

async function resetScanner() {
  if (!ready.value || busy.value) return
  const ok = await strongConfirm({
    title: 'Reset the scanner to factory defaults?',
    intro: 'QuickIMS sends "Remove Custom Defaults" and then "Activate Defaults" (User Guide p. 238).',
    points: [
      'Every setting in the scanner is erased: sounds, volume, scanning, codes, prefixes and suffixes. All plug-ins are disabled.',
      'The scanner goes back to its factory interface (USB keyboard): the serial port disappears and QuickIMS loses the connection.',
      `To use it with QuickIMS again: ${COMEBACK[0]} ${COMEBACK[1]}`,
      'Settings stored in QuickIMS (photo options, confirmation beeps) are kept, but the scanner\'s own settings must be set again - export them first to import them afterwards.',
    ],
    check: 'I understand that all settings in the scanner will be erased.',
    confirmText: 'Reset to factory defaults',
    offerExport: true,
  })
  if (!ok) return
  busy.value = 'reset'
  const serialNumber = hw.identity?.serialNumber // the identity is gone once the port closes
  try {
    const r = await factoryReset()
    const steps = r.steps.map((s) => `${s.body}: ${actionText(s.status)}`).join(' · ')
    const sentAll = r.steps.length === 2
    const last = r.steps[r.steps.length - 1]?.status
    if (r.status === 'ack' || (sentAll && ['disconnected', 'timeout'].includes(last))) {
      forgetPrepared(serialNumber) // the CR suffix was erased: "Prepare scanner" is to do again
      notice.value = {
        kind: r.status === 'ack' || last === 'disconnected' ? 'ok' : 'warn',
        text: `${last === 'timeout' ? 'No reply to the last command - the scanner probably reset anyway. ' : ''}Factory reset sent (${steps}). The scanner is a USB keyboard again.`,
        steps: COMEBACK,
      }
    } else notice.value = { kind: 'error', text: `The factory reset did not go through (${steps}).` }
  } finally {
    busy.value = ''
  }
}

async function exportFromConfirm() {
  await exportProfileFile()
}

// ---- QuickIMS-side settings ------------------------------------------------------------------------
async function resetLocal() {
  if (!(await confirmDialog('Reset QuickIMS scanner settings?', 'Connection options, photo options, the trigger button and the scanner beeps for QuickIMS go back to the defaults on this computer. The scanner itself is not changed.', { confirmText: 'Reset' }))) return
  resetHwSettings()
  toast('QuickIMS scanner settings reset', 'ok')
}

const unsupportedKeys = computed(() => Object.keys(hw.unsupported))
const labelOf = (k) => BY_KEY[k]?.label || k
</script>

<template>
  <div>
    <div v-if="!ready" class="notice warn small" data-testid="advanced-not-ready">
      <Icon name="alert" size="sm" />
      <span v-if="hw.status === 'no-reply'">The scanner does not answer commands, so these tools are not available. See the Connection tab for the setup steps.</span>
      <span v-else-if="hw.status === 'checking'">Checking the scanner…</span>
      <span v-else>Connect the scanner (Connection tab) to use these tools.</span>
    </div>

    <div v-if="notice" ref="noticeEl" class="notice" :class="notice.kind === 'ok' ? 'ok' : notice.kind === 'error' ? 'error' : notice.kind === 'warn' ? 'warn' : 'info'" data-testid="advanced-notice">
      <Icon :name="notice.kind === 'ok' ? 'check-circle' : notice.kind === 'error' ? 'alert-circle' : 'information'" size="sm" />
      <div class="grow">
        <div>{{ notice.text }}</div>
        <ol v-if="notice.steps?.length" class="small" style="margin: 0.4rem 0 0; padding-left: 1.2rem">
          <li v-for="(s, i) in notice.steps" :key="i">{{ s }}</li>
        </ol>
      </div>
      <button class="btn ghost icon-only small" type="button" title="Dismiss" @click="notice = null"><Icon name="close" size="sm" /></button>
    </div>

    <div class="card">
      <div class="card-head"><h2>Settings profiles</h2><Icon name="file-export" class="muted" /></div>
      <p class="small">
        A profile is a file with the scanner settings QuickIMS manages (sounds, scanning, codes, test menu). Use it as a
        backup or to set up another scanner the same way. Imported settings are saved in the scanner after you check the
        changes.
      </p>
      <div class="btn-row">
        <button class="btn" type="button" data-testid="profile-export" :disabled="!ready || !!busy" @click="exportProfileFile">
          <Icon :name="busy === 'export' ? 'refresh' : 'file-export'" size="sm" :class="{ spin: busy === 'export' }" /> Export QuickIMS-managed settings
        </button>
        <button class="btn" type="button" data-testid="profile-import" :disabled="!ready || !!busy" @click="pickImport">
          <Icon :name="busy === 'import' ? 'refresh' : 'file-import'" size="sm" :class="{ spin: busy === 'import' }" /> Import and apply…
        </button>
        <input ref="fileInput" type="file" accept=".json,application/json" hidden data-testid="profile-import-file" @change="onImportFile" />
        <button class="btn primary" type="button" data-testid="profile-recommended" :disabled="!ready || !!busy" @click="openRecommended">
          <Icon :name="busy === 'recommended' ? 'refresh' : 'check-circle-outline'" size="sm" :class="{ spin: busy === 'recommended' }" /> Apply recommended for QuickIMS…
        </button>
      </div>
      <p class="tiny muted mt mb0">Recommended: {{ RECOMMENDED.help }}</p>
    </div>

    <div class="card">
      <div class="card-head"><h2>Full settings dump</h2><Icon name="text-box-search" class="muted" /></div>
      <p class="small">Every setting the scanner reports - also the ones QuickIMS does not show - as a text file, for support or for your records. Nothing is changed.</p>
      <div class="row wrap">
        <select v-model="dumpTable" data-testid="settings-dump-table" style="width: auto" aria-label="Which settings">
          <option value="saved">Saved settings (after power-on)</option>
          <option value="active">Active settings (right now)</option>
        </select>
        <button class="btn" type="button" data-testid="settings-dump" :disabled="!ready || !!busy" @click="downloadDump">
          <Icon :name="busy === 'dump' ? 'refresh' : 'download'" size="sm" :class="{ spin: busy === 'dump' }" /> Download full settings dump
        </button>
      </div>
      <p class="tiny muted mt mb0">This can take a few seconds. The file can not be used to restore the scanner - it also lists commands such as the factory reset.</p>
    </div>

    <div class="card">
      <div class="card-head"><h2>Scanner information</h2><Icon name="information-outline" class="muted" /></div>
      <div class="btn-row">
        <button class="btn" type="button" data-testid="maint-revinf" :disabled="!ready || !!busy" @click="showInfo('revinf')">
          <Icon :name="busy === 'revinf' ? 'refresh' : 'chip'" size="sm" :class="{ spin: busy === 'revinf' }" /> Show software revision
        </button>
        <button class="btn" type="button" data-testid="maint-plginf" :disabled="!ready || !!busy" @click="showInfo('plginf')">
          <Icon :name="busy === 'plginf' ? 'refresh' : 'format-list-bulleted'" size="sm" :class="{ spin: busy === 'plginf' }" /> List apps
        </button>
      </div>
      <div v-if="info" class="mt" data-testid="maint-info-output">
        <div class="row"><span class="strong grow">{{ info.title }}</span><span class="chip tiny" :class="info.status === 'ack' ? 'ok' : 'warn'">{{ info.status === 'ack' ? 'OK' : statusText(info.status) }}</span></div>
        <pre class="mono small" style="white-space: pre-wrap; background: var(--bg-sunken); padding: 0.6rem; border-radius: var(--radius-sm); margin: 0.4rem 0 0">{{ info.text || '(no text received)' }}</pre>
      </div>
      <div v-if="unsupportedKeys.length" class="small mt" data-testid="adv-unsupported">
        <span class="muted">Settings this scanner does not know (it answered ENQ):</span>
        {{ unsupportedKeys.map(labelOf).join(', ') }}
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Maintenance</h2><Icon name="wrench" class="muted" /></div>
      <SettingControl
        :key="testMenuKey"
        :setting="BY_KEY.TSTMNU"
        :model-value="hw.values.TSTMNU ?? null"
        :disabled="!ready || !!busy || !!hw.unsupported.TSTMNU"
        testid="maint-test-menu"
        @update:model-value="setTestMenu"
      />
      <p class="tiny muted" style="margin-top: -0.5rem">Saved in the scanner (it stays on after unplugging) - turn it off again when you are done.</p>

      <h3 class="mt">Danger zone</h3>
      <div class="list" style="border: 1px solid var(--danger); border-radius: var(--radius)">
        <div class="list-item" style="align-items: flex-start; flex-wrap: wrap">
          <Icon name="keyboard-variant" class="muted" />
          <div class="grow" style="flex: 1 1 14rem">
            <div class="strong">Switch the scanner to keyboard mode</div>
            <div class="small muted">USB keyboard (PC). Ends the serial connection; scan "USB Serial" (User Guide p. 12) to come back.</div>
          </div>
          <button class="btn danger small" type="button" data-testid="maint-keyboard-mode" :disabled="!ready || !!busy" @click="keyboardMode">
            <Icon :name="busy === 'keyboard' ? 'refresh' : 'keyboard-variant'" size="sm" :class="{ spin: busy === 'keyboard' }" /> Keyboard mode…
          </button>
        </div>
        <div class="list-item" style="align-items: flex-start; flex-wrap: wrap">
          <Icon name="restore" class="muted" />
          <div class="grow" style="flex: 1 1 14rem">
            <div class="strong">Factory reset</div>
            <div class="small muted">Erases every scanner setting (User Guide p. 238). The scanner becomes a USB keyboard again; scan "USB Serial" (p. 12) and reconnect afterwards.</div>
          </div>
          <button class="btn danger small" type="button" data-testid="maint-factory-reset" :disabled="!ready || !!busy" @click="resetScanner">
            <Icon :name="busy === 'reset' ? 'refresh' : 'restore'" size="sm" :class="{ spin: busy === 'reset' }" /> Factory reset…
          </button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>QuickIMS settings on this computer</h2><Icon name="tune" class="muted" /></div>
      <p class="small muted">
        The connection options (Connection tab), photo options (Photo tab) and scanner beeps for QuickIMS (Sounds tab) are
        stored in this browser, not in the scanner. This puts all of them back to the defaults; the scanner is not changed.
      </p>
      <button class="btn small" type="button" data-testid="adv-reset-local" @click="resetLocal"><Icon name="restore" size="sm" /> Reset QuickIMS scanner settings…</button>
    </div>

    <Modal v-if="diff" :title="diff.title" wide @close="closeDiff">
      <div data-testid="profile-diff-dialog">
        <p v-if="diff.intro" class="small">{{ diff.intro }}</p>
        <p v-if="diff.source" class="small">
          File: <span class="mono">{{ diff.source }}</span>
          <template v-if="diff.scanner && (diff.scanner.model || diff.scanner.serialNumber)"> · from {{ identityLine(diff.scanner) }}</template>
          <template v-if="diff.scanner?.exportedAt"> · exported {{ fmtDate(diff.scanner.exportedAt) }}</template>
        </p>

        <template v-if="diff.actions.length">
          <h3>Commands</h3>
          <ul class="small" style="padding-left: 1.2rem">
            <li v-for="a in diff.actions" :key="a.body" :data-testid="`profile-action-${a.body}`">
              <strong>{{ a.label }}</strong> <span class="mono tiny">({{ a.body }})</span>
              <span v-if="a.status" class="chip tiny" :class="a.status === 'ack' ? 'ok' : 'warn'">{{ actionText(a.status) }}</span>
              <div v-if="a.help" class="muted">{{ a.help }}</div>
            </li>
          </ul>
        </template>

        <template v-if="diff.rows.length">
          <h3>Settings that change</h3>
          <div class="table-wrap">
            <table class="table small">
              <thead><tr><th>Setting</th><th>In the scanner now</th><th>New</th><th v-if="diff.result"></th></tr></thead>
              <tbody>
                <tr v-for="r in diff.rows" :key="r.key" :data-testid="`profile-diff-${r.key}`">
                  <td>{{ r.label }} <span class="tiny muted mono">{{ r.key }}</span></td>
                  <td>{{ r.from === null ? 'unknown' : r.fromLabel }}</td>
                  <td class="strong">{{ r.toLabel }}</td>
                  <td v-if="diff.result"><span class="chip tiny" :class="r.status === 'ack' ? 'ok' : 'warn'">{{ statusText(r.status) }}</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
        <div v-if="nothingToDo" class="notice ok small" data-testid="profile-nothing"><Icon name="check-circle" size="sm" /><span>The scanner already has these settings - nothing to change.</span></div>
        <p v-else-if="diff.unchanged > 0" class="tiny muted">{{ diff.unchanged }} other setting(s) in the file are already the same.</p>

        <div v-if="diff.skipped.length" class="notice warn small"><Icon name="alert" size="sm" /><span>Skipped, this scanner does not know them: {{ diff.skipped.map(labelOf).join(', ') }}</span></div>
        <div v-if="diff.unknown.length" class="notice warn small"><Icon name="alert" size="sm" /><span>Ignored, not settings QuickIMS manages: {{ diff.unknown.join(', ') }}</span></div>
        <div v-if="diff.invalid.length" class="notice warn small"><Icon name="alert" size="sm" /><span>Ignored, invalid values: {{ diff.invalid.map((x) => x.error).join('; ') }}</span></div>

        <p v-if="!nothingToDo && !diff.result" class="small muted">The changes are saved in the scanner and stay after it is unplugged.</p>
        <div v-if="diff.result" class="notice small" :class="diff.result.kind === 'ok' ? 'ok' : diff.result.kind === 'error' ? 'error' : 'warn'" data-testid="profile-result">
          <Icon :name="diff.result.kind === 'ok' ? 'check-circle' : 'alert'" size="sm" /><span>{{ diff.result.text }}</span>
        </div>
      </div>
      <template #footer>
        <button class="btn" type="button" data-testid="profile-cancel" :disabled="applying" @click="closeDiff">{{ diff.result || nothingToDo ? 'Close' : 'Cancel' }}</button>
        <button v-if="!diff.result && !nothingToDo" class="btn primary" type="button" data-testid="profile-apply" :disabled="applying || !ready" @click="applyDiff">
          <Icon :name="applying ? 'refresh' : 'check'" size="sm" :class="{ spin: applying }" /> Apply and save to the scanner
        </button>
      </template>
    </Modal>

    <Modal v-if="strong.open" :title="strong.title" @close="closeStrong(false)">
      <div data-testid="maint-confirm-dialog">
        <p>{{ strong.intro }}</p>
        <ul class="small" style="padding-left: 1.2rem">
          <li v-for="(t, i) in strong.points" :key="i" style="margin-bottom: 0.3rem">{{ t }}</li>
        </ul>
        <div v-if="strong.offerExport" class="notice info small">
          <Icon name="file-export" size="sm" />
          <div class="grow">Export the scanner settings first to import them after the reset.</div>
          <button class="btn small" type="button" data-testid="maint-export-first" :disabled="!!busy" @click="exportFromConfirm">
            <Icon :name="busy === 'export' ? 'refresh' : 'file-export'" size="sm" :class="{ spin: busy === 'export' }" /> Export
          </button>
        </div>
        <label class="check"><input v-model="strong.checked" type="checkbox" data-testid="maint-confirm-check" /> {{ strong.check }}</label>
      </div>
      <template #footer>
        <button class="btn" type="button" data-testid="maint-cancel" @click="closeStrong(false)">Cancel</button>
        <button class="btn danger solid" type="button" data-testid="maint-confirm" :disabled="!strong.checked || !!busy" @click="closeStrong(true)">{{ strong.confirmText }}</button>
      </template>
    </Modal>
  </div>
</template>
