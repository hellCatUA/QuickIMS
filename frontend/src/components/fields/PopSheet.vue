<script setup>
// The shell of a sheet or popover opened over the page or over a dialog: a bottom sheet on phones, a popover at
// its anchor on wider screens (centered without an anchor). Used by the field picker, the field options and the
// naming popovers. Escape closes only the top-most one (lib/layers.js, so a dialog underneath stays open), a tap
// outside closes it (a press that started inside does not), toasts never cover it, and the focus goes back where
// it was when it closes. The parent mounts it with v-if and unmounts it on "close".
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { openLayer } from '@/lib/layers'
import { vLiftToasts } from '@/lib/ui'

const props = defineProps({
  title: { type: String, default: '' },
  // the element (or component) the popover is placed at; none: centered
  anchor: { type: Object, default: null },
  // popover width in px (never wider than the window less 16 px)
  width: { type: Number, default: 380 },
  // auto: a sheet below 640 px, else a popover | sheet | popover
  mode: { type: String, default: 'auto' },
  testid: { type: String, default: undefined },
})
const emit = defineEmits(['close'])

const PHONE = '(max-width: 639px)'
const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(PHONE) : null
const phone = ref(!!media?.matches)
const onMedia = (e) => (phone.value = e.matches)
const asSheet = computed(() => props.mode === 'sheet' || (props.mode === 'auto' && phone.value))
const panel = ref(null)
const pos = ref(null) // {left, top | bottom, width, maxHeight} of the popover

function anchorEl() {
  const a = props.anchor
  return a?.$el || a || null
}

function place() {
  const el = anchorEl()
  if (asSheet.value || !el?.getBoundingClientRect || !el.isConnected) return
  const r = el.getBoundingClientRect()
  if (!r.width && !r.height) return
  const vw = document.documentElement.clientWidth
  const vh = window.innerHeight
  const width = Math.min(props.width, vw - 16)
  const left = Math.round(Math.max(8, Math.min(r.left, vw - width - 8)))
  const below = vh - r.bottom - 12
  const above = r.top - 12
  pos.value = below >= 300 || below >= above
    ? { left, top: Math.round(r.bottom + 4), width, maxHeight: Math.max(180, Math.round(below)) }
    : { left, bottom: Math.round(vh - r.top + 4), width, maxHeight: Math.max(180, Math.round(above)) }
}
let frame = 0
function placeSoon() {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    place()
  })
}

const style = computed(() => {
  if (asSheet.value) return null
  const p = pos.value
  if (!p) return { width: `min(${props.width}px, calc(100vw - 16px))` }
  return {
    left: `${p.left}px`, width: `${p.width}px`, maxHeight: `${p.maxHeight}px`,
    ...(p.top !== undefined ? { top: `${p.top}px` } : { bottom: `${p.bottom}px` }),
  }
})
const centered = computed(() => !asSheet.value && !pos.value)

// a tap outside closes it; a press that started inside (selecting text in an input) does not
let downOutside = false
function onDown(e) {
  downOutside = e.target === e.currentTarget
}
function onClick(e) {
  if (downOutside && e.target === e.currentTarget) emit('close')
  downOutside = false
}

let release = null
let before = null
onMounted(() => {
  before = document.activeElement
  release = openLayer(() => emit('close'))
  media?.addEventListener?.('change', onMedia)
  window.addEventListener('resize', placeSoon)
  window.addEventListener('scroll', placeSoon, true)
  place()
  nextTick(() => {
    const el = panel.value
    if (!el) return
    const first = el.querySelector('[data-autofocus]')
    ;(first && !(phone.value && first.tagName === 'INPUT') ? first : el).focus({ preventScroll: true })
  })
})
onBeforeUnmount(() => {
  release?.()
  media?.removeEventListener?.('change', onMedia)
  window.removeEventListener('resize', placeSoon)
  window.removeEventListener('scroll', placeSoon, true)
  if (frame) cancelAnimationFrame(frame)
  const el = panel.value
  if (before?.isConnected && typeof before.focus === 'function' && (!el || el.contains(document.activeElement) || document.activeElement === document.body)) {
    before.focus({ preventScroll: true })
  }
})
defineExpose({ place })
</script>

<template>
  <Teleport to="body">
    <div class="ps-backdrop" :class="{ sheet: asSheet, 'ps-center': centered }" @pointerdown="onDown" @click="onClick">
      <div
        ref="panel"
        v-lift-toasts:dialog
        class="ps-panel"
        :class="asSheet ? 'ps-sheet' : 'ps-pop'"
        :style="style"
        role="dialog"
        :aria-label="title || undefined"
        tabindex="-1"
        :data-testid="testid"
      >
        <div v-if="title || $slots.head" class="ps-head">
          <slot name="head"><h3 class="ps-title">{{ title }}</h3></slot>
          <button class="btn ghost icon-only small" type="button" title="Close" data-testid="sheet-close" @click="emit('close')"><Icon name="close" size="sm" /></button>
        </div>
        <div class="ps-body"><slot /></div>
        <div v-if="$slots.foot" class="ps-foot"><slot name="foot" /></div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ps-backdrop { position: fixed; inset: 0; z-index: 100; }
.ps-backdrop.sheet { background: rgba(2, 6, 23, 0.45); display: flex; align-items: flex-end; justify-content: center; }
.ps-backdrop.ps-center { display: flex; align-items: center; justify-content: center; padding: 1rem; background: rgba(2, 6, 23, 0.25); }
.ps-panel { background: var(--bg-elev); color: var(--text); outline: none; display: flex; flex-direction: column; min-height: 0; }
.ps-sheet {
  width: 100%; max-height: 88vh; border-radius: 16px 16px 0 0; box-shadow: var(--shadow-lg);
  padding: 0.75rem 1rem calc(0.9rem + env(safe-area-inset-bottom)); overflow-y: auto; overscroll-behavior: contain;
}
.ps-pop {
  position: fixed; border: 1px solid var(--border-strong); border-radius: var(--radius); box-shadow: var(--shadow-lg);
  padding: 0.75rem; overflow-y: auto; overscroll-behavior: contain; max-height: calc(100vh - 16px);
}
.ps-backdrop.ps-center .ps-pop { position: static; max-height: calc(100vh - 2rem); }
.ps-head { display: flex; align-items: center; gap: 0.4rem; margin-bottom: 0.6rem; }
.ps-head :deep(.ps-title), .ps-head :deep(h3) { margin: 0; flex: 1; font-size: 1.02rem; min-width: 0; overflow-wrap: anywhere; }
.ps-body { min-height: 0; }
.ps-foot { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; margin-top: 0.8rem; }
</style>
