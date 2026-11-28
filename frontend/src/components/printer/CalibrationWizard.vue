<script setup>
// Calibration wizard for BIXOLON SRP (ESC/POS) printers: where the paper sits across the print head is not
// documented for narrow rolls (SRP-S300 User's Manual V2.01 p.27 only says where the partitions go), so the
// horizontal offset of the printable window is measured: 1) alignment print (a frame exactly on the printable
// width), 2) measure the blank paper left (L) and right (R) of the frame, new offset = offset + (R - L) / 2 mm,
// 3) save and print again. Also takes the measured blank at the top of each piece (top margin).
// Saving a measured offset marks the printer as calibrated (options.calibrated, shown in the printer list).
// The steps say what happened, so there are no extra toasts over this sheet (they would cover it on phones).
import { computed, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import RollPreview from './RollPreview.vue'
import { put } from '@/lib/api'
import { errorText, printerAction } from '@/lib/printing'
import { loadBootstrap } from '@/lib/store'
import { toast } from '@/lib/ui'

const props = defineProps({ printer: { type: Object, required: true } })
const emit = defineEmits(['close', 'saved'])

const current = ref(JSON.parse(JSON.stringify(props.printer)))
const step = ref(1)
const busy = ref(false)
const problem = ref(null) // {message, hint, code}
const printedAgain = ref(false)
const promptHint = ref('') // Web Print SDK: the browser may ask for local network access
const m = reactive({ left: '', right: '', top: '', missing: null })

const o = computed(() => current.value.options || {})
const dpmm = computed(() => ((current.value.dpi || 203) === 203 ? 8 : (current.value.dpi || 203) / 25.4))
const maxOffset = computed(() => Math.max(0, (o.value.head_dots || 576) - (o.value.print_width_dots || 256)))
const mm = (dots) => (dots / dpmm.value).toFixed(1)
const num = (v) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v))

// The proposed new offset (dots) from the measurements, clamped to the print line.
const proposal = computed(() => {
  const offset = o.value.offset_x_dots ?? 0
  let shift = null
  if (m.missing === 'left') shift = Math.round(3 * dpmm.value) // frame cut off on the left: move 3 mm right
  else if (m.missing === 'right') shift = -Math.round(3 * dpmm.value)
  else {
    const L = num(m.left)
    const R = num(m.right)
    if (L === null || R === null || L < 0 || R < 0) return null
    shift = Math.round(((R - L) / 2) * dpmm.value) // half the difference, in dots (8 dots per mm at 203 dpi)
  }
  const wanted = offset + shift
  const next = Math.min(maxOffset.value, Math.max(0, wanted))
  return { offset, next, shiftDots: next - offset, clamped: next !== wanted }
})
const centered = computed(() => {
  const L = num(m.left)
  const R = num(m.right)
  return !m.missing && L !== null && R !== null && Math.abs(R - L) <= 0.5
})
// L and R were measured (not "side missing"): the saved offset is then a calibration.
const measured = computed(() => !!proposal.value && !m.missing)
const topValue = computed(() => num(m.top))
const topError = computed(() => (topValue.value !== null && (topValue.value < 0 || topValue.value > 50) ? 'Enter 0 to 50 mm' : ''))
const canSave = computed(() => !busy.value && !topError.value
  && ((proposal.value && (proposal.value.shiftDots !== 0 || (measured.value && !o.value.calibrated))) || topValue.value !== null))

function direction(dots) {
  if (!dots) return 'stays where it is'
  return `moves ${mm(Math.abs(dots))} mm to the ${dots > 0 ? 'right' : 'left'}`
}
const reload = () => location.reload()

const onPrompt = (hint) => (promptHint.value = hint)

async function alignmentPrint() {
  busy.value = true
  problem.value = null
  try {
    await printerAction(current.value, 'calibrate', { onPrompt })
    step.value = 2
  } catch (e) {
    problem.value = { message: e.message, hint: e.hint || '', code: e.code || '' }
  } finally {
    busy.value = false
    promptHint.value = ''
  }
}

function sideMissing(side) {
  m.missing = m.missing === side ? null : side
  m.left = ''
  m.right = ''
}

// Step 3: print the frame with the saved offset (again, after a failure).
async function printAgain() {
  busy.value = true
  problem.value = null
  printedAgain.value = false
  try {
    await printerAction(current.value, 'calibrate', { onPrompt })
    printedAgain.value = true
  } catch (e) {
    problem.value = { message: e.message, hint: e.hint || '', code: e.code || '' }
  } finally {
    busy.value = false
    promptHint.value = ''
  }
}

async function save(andPrint) {
  busy.value = true
  problem.value = null
  try {
    const p = current.value
    const options = { ...p.options }
    if (proposal.value) {
      options.offset_x_dots = proposal.value.next
      options.calibrated = measured.value // "side missing" only moves the frame: measure again
    }
    if (topValue.value !== null) options.top_margin_mm = topValue.value
    const saved = await put(`/api/printers/${p.id}`, {
      name: p.name, kind: p.kind, host: p.host, port: p.port, dpi: p.dpi, options,
      default_template_id: p.default_template_id, is_default: p.is_default, is_active: p.is_active,
    })
    current.value = saved
    await loadBootstrap()
    emit('saved', saved)
    Object.assign(m, { left: '', right: '', missing: null, top: '' }) // saved values show as placeholders
    if (!andPrint) {
      toast(`Saved: offset ${saved.options.offset_x_dots} dots`, 'ok') // the wizard closes: say it on the page
      return emit('close')
    }
    step.value = 3
    busy.value = false
    await printAgain()
  } catch (e) {
    problem.value = { message: e.message, hint: e.hint || '', code: e.code || '' }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :title="`Calibrate ${current.name}`" @close="emit('close')">
    <div class="steps" aria-hidden="true"><span v-for="i in 3" :key="i" :class="{ done: i <= step }"></span></div>
    <div v-if="problem" class="notice error small" data-testid="calibrate-error">
      <Icon name="alert-circle" size="sm" />
      <div>{{ errorText(problem) }}
        <div v-if="problem.code === 'reload'" class="mt"><button class="btn small" type="button" @click="reload">Reload page</button></div>
      </div>
    </div>

    <!-- 1. alignment print -->
    <div v-if="step === 1" data-testid="calibrate-step-1">
      <h3>1. Print the alignment frame</h3>
      <p class="small">QuickIMS prints a frame exactly on the printable width ({{ o.print_width_dots }} dots = {{ mm(o.print_width_dots) }} mm) with a millimeter scale and the current offset. It is about 24 mm long.</p>
      <RollPreview :kind="current.kind" :options="o" :dpi="current.dpi || 203" calibrate />
      <div class="btn-row mt">
        <button class="btn primary" type="button" :disabled="busy" data-testid="calibrate-print" @click="alignmentPrint">
          <Icon :name="busy ? 'sync' : 'printer'" size="sm" :class="{ spin: busy }" /> {{ busy ? 'Printing…' : 'Alignment print' }}
        </button>
        <button class="btn ghost" type="button" :disabled="busy" @click="step = 2">I already have one</button>
      </div>
      <p v-if="busy && promptHint" class="small muted mb0">{{ promptHint }}</p>
    </div>

    <!-- 2. measure -->
    <div v-if="step === 2" data-testid="calibrate-step-2">
      <h3>2. Measure the blank paper beside the frame</h3>
      <p class="small">Hold the strip so you can read the text (the scale starts with 0 on the left). Measure the blank paper between the paper edge and the frame, in millimeters. If the text is mirrored, stop and report it: the printer then needs a fix in QuickIMS.</p>
      <div class="form-grid two">
        <div class="field">
          <label for="cal-left">Left of the frame (L), mm</label>
          <input id="cal-left" v-model="m.left" type="number" min="0" max="40" step="0.5" inputmode="decimal" :disabled="!!m.missing" data-testid="calibrate-left" />
        </div>
        <div class="field">
          <label for="cal-right">Right of the frame (R), mm</label>
          <input id="cal-right" v-model="m.right" type="number" min="0" max="40" step="0.5" inputmode="decimal" :disabled="!!m.missing" data-testid="calibrate-right" />
        </div>
      </div>
      <div class="field">
        <label>A side of the frame is missing</label>
        <div class="btn-row">
          <button class="btn small" :class="{ primary: m.missing === 'left' }" type="button" data-testid="calibrate-missing-left" @click="sideMissing('left')">Left side missing</button>
          <button class="btn small" :class="{ primary: m.missing === 'right' }" type="button" data-testid="calibrate-missing-right" @click="sideMissing('right')">Right side missing</button>
        </div>
        <span class="help">The print then moves 3 mm toward the other side. Print again and measure.</span>
      </div>
      <div v-if="proposal" class="notice small" :class="proposal.clamped ? 'warn' : 'info'" data-testid="calibrate-result">
        <Icon :name="proposal.clamped ? 'alert-outline' : 'information-outline'" size="sm" />
        <div>
          <template v-if="centered && !proposal.shiftDots">The frame is centered.<template v-if="!o.calibrated"> Save marks the printer as calibrated.</template><template v-else> Nothing to change.</template></template>
          <template v-else>New offset <strong data-testid="calibrate-new-offset">{{ proposal.next }}</strong> dots ({{ mm(proposal.next) }} mm), was {{ proposal.offset }} dots: the print {{ direction(proposal.shiftDots) }}.<template v-if="centered"> The frame is already centered within 0.5 mm, so this is optional.</template></template>
          <div v-if="proposal.clamped">The print cannot move further: the printable width would leave the print line ({{ maxOffset }} dots at most). Check that both partitions sit at Positions #1 and #2, and the paper width in the printer settings.</div>
        </div>
      </div>
      <div class="field mt">
        <label for="cal-top">Blank at the top: from the cut edge to the frame's top line, mm (optional)</label>
        <input id="cal-top" v-model="m.top" type="number" min="0" max="50" step="0.5" inputmode="decimal" :placeholder="o.top_margin_mm ?? 'not measured'" data-testid="calibrate-top" />
        <span v-if="topError" class="error">{{ topError }}</span>
        <span v-else class="help">Only used to estimate the length of each piece (top blank + label + feed).</span>
      </div>
    </div>

    <!-- 3. printed again -->
    <div v-if="step === 3" data-testid="calibrate-step-3">
      <h3>3. Check the new print</h3>
      <p class="small">Saved: offset <strong data-testid="calibrate-saved-offset">{{ o.offset_x_dots }}</strong> dots ({{ mm(o.offset_x_dots) }} mm)<template v-if="o.top_margin_mm !== null && o.top_margin_mm !== undefined">, top blank {{ o.top_margin_mm }} mm</template>.
        <template v-if="busy"> Printing the frame again…</template><template v-else-if="printedAgain"> The frame was printed again: when the blank paper is about the same on both sides (within 0.5 mm), the position is right.</template><template v-else> The frame was not printed again (see above).</template></p>
      <p v-if="busy && promptHint" class="small muted mb0">{{ promptHint }}</p>
    </div>

    <template #footer>
      <button class="btn" type="button" @click="emit('close')">{{ step === 3 ? 'Done' : 'Close' }}</button>
      <template v-if="step === 2">
        <button class="btn" type="button" :disabled="!canSave" data-testid="calibrate-save" @click="save(false)">Save</button>
        <button class="btn primary" type="button" :disabled="!canSave" data-testid="calibrate-save-print" @click="save(true)"><Icon name="printer" size="sm" /> Save &amp; print again</button>
      </template>
      <button v-if="step === 3 && !printedAgain && !busy" class="btn" type="button" :disabled="busy" data-testid="calibrate-print-again" @click="printAgain"><Icon name="printer" size="sm" /> Print again</button>
      <button v-if="step === 3" class="btn primary" type="button" :disabled="busy" data-testid="calibrate-measure-again" @click="step = 2">Measure again</button>
    </template>
  </Modal>
</template>
