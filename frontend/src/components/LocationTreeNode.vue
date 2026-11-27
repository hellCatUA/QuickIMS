<script setup>
import Icon from './Icon.vue'

defineProps({
  node: { type: Object, required: true },
  childrenMap: { type: Map, required: true },
  open: { type: Set, required: true },
  selectedId: { type: Number, default: null },
  showCounts: { type: Boolean, default: false },
})
const emit = defineEmits(['toggle', 'pick'])
</script>

<template>
  <li>
    <div class="node" :class="{ selected: node.id === selectedId }">
      <button
        class="twisty"
        type="button"
        :style="{ visibility: childrenMap.get(node.id) ? 'visible' : 'hidden' }"
        :aria-label="open.has(node.id) ? 'Collapse' : 'Expand'"
        @click="emit('toggle', node.id)"
      >
        <Icon :name="open.has(node.id) ? 'chevron-down' : 'chevron-right'" size="sm" />
      </button>
      <a href="#" class="grow truncate" @click.prevent="emit('pick', node)">{{ node.name }}</a>
      <span v-if="showCounts && node.item_count" class="chip tiny">{{ node.item_count }}</span>
      <span class="tiny muted mono">{{ node.code }}</span>
    </div>
    <ul v-if="open.has(node.id)">
      <LocationTreeNode
        v-for="c in childrenMap.get(node.id) || []"
        :key="c.id"
        :node="c"
        :children-map="childrenMap"
        :open="open"
        :selected-id="selectedId"
        :show-counts="showCounts"
        @toggle="emit('toggle', $event)"
        @pick="emit('pick', $event)"
      />
    </ul>
  </li>
</template>
