<script setup>
// What went wrong when QuickIMS tried to pick or open the serial port, with the steps that may help on this
// computer's system (lib/scanner/serial.js describeSerialError). The Scanner page and the COM card on This
// device show the same notice. The browser's own message is in the last line.
import Icon from '@/components/Icon.vue'
import { choosePort, serial } from '@/lib/scanner/serial'
import { copyText } from '@/lib/ui'

const props = defineProps({
  // link to the Troubleshooting tips (Connection tab of the Scanner page)
  tipsLink: { type: Boolean, default: false },
  // runs before an open port is closed for another one ("Show all ports")
  beforeSwitch: { type: Function, default: null },
})

function showAll() {
  // straight from the click: the browser opens its port list only during it
  choosePort({ all: true, beforeSwitch: props.beforeSwitch })
}
</script>

<template>
  <div
    v-if="serial.problem"
    class="notice serial-problem"
    :class="serial.problem.level === 'info' ? 'info' : 'error'"
    data-testid="serial-problem"
    :data-kind="serial.problem.kind"
  >
    <Icon :name="serial.problem.level === 'info' ? 'information-outline' : 'alert-circle'" size="sm" />
    <div class="small grow">
      <strong data-testid="serial-problem-title">{{ serial.problem.title }}</strong>
      <component :is="serial.problem.steps.length > 1 ? 'ol' : 'div'" class="problem-steps">
        <component :is="serial.problem.steps.length > 1 ? 'li' : 'p'" v-for="(s, i) in serial.problem.steps" :key="i" data-testid="serial-problem-step">
          {{ s.text }}
          <span v-if="s.command" class="cmd">
            <code data-testid="serial-problem-command">{{ s.command }}</code>
            <button class="btn ghost icon-only small" type="button" title="Copy the command" aria-label="Copy the command" @click="copyText(s.command)">
              <Icon name="content-copy" size="sm" />
            </button>
          </span>
          <template v-if="s.after">{{ ' ' + s.after }}</template>
        </component>
      </component>
      <div v-if="serial.problem.showAll || tipsLink" class="btn-row problem-actions">
        <button v-if="serial.problem.showAll" class="btn small" type="button" data-testid="serial-show-all" :disabled="serial.connecting" @click="showAll">
          <Icon name="format-list-bulleted" size="sm" /> Show all ports…
        </button>
        <RouterLink v-if="tipsLink" class="btn ghost small" :to="{ path: '/me/scanner', query: { tab: 'connection', tips: '1' } }" data-testid="serial-problem-tips">
          <Icon name="help-circle" size="sm" /> Troubleshooting
        </RouterLink>
      </div>
      <div v-if="serial.problem.details" class="tiny muted problem-details" data-testid="serial-problem-details">Browser message: {{ serial.problem.details }}</div>
    </div>
  </div>
</template>

<style scoped>
.serial-problem .grow { min-width: 0; overflow-wrap: anywhere; }
.problem-steps { margin: 0.35rem 0 0 1.1rem; padding: 0; display: flex; flex-direction: column; gap: 0.3rem; }
div.problem-steps { margin-left: 0; }
.problem-steps p { margin: 0; }
.cmd { display: inline-flex; align-items: center; gap: 0.15rem; max-width: 100%; vertical-align: middle; }
.cmd code { font-size: 0.85em; padding: 0.1rem 0.35rem; border-radius: 4px; background: var(--bg-sunken); color: var(--text); overflow-wrap: anywhere; }
.problem-actions { margin-top: 0.45rem; }
.problem-details { margin-top: 0.4rem; }
</style>
