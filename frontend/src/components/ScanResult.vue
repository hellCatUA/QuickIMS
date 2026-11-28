<script setup>
// Shows what a scanned code is: items / locations / item types it matches, carrier tracking
// info, GS1 data, or actions for an unknown code.
import { computed } from 'vue'
import Icon from './Icon.vue'
import StatusChip from './StatusChip.vue'
import TypeIcon from './TypeIcon.vue'
import TrackingChip from './TrackingChip.vue'
import { can, find } from '@/lib/store'
import { fmtQty } from '@/lib/ui'

const props = defineProps({ result: { type: Object, required: true } })
const emit = defineEmits(['create-item', 'attach', 'create-location'])
const r = computed(() => props.result)
const unknown = computed(() => !r.value.matches?.length)
</script>

<template>
  <div class="card flush">
    <div class="list">
      <div class="list-item">
        <Icon name="barcode-scan" class="muted" />
        <div class="grow">
          <div class="title mono">{{ r.text || r.query }}</div>
          <div class="sub">
            <span v-if="r.offline">offline lookup · </span>
            {{ r.matches?.length ? `${r.matches.length} match${r.matches.length > 1 ? 'es' : ''}` : 'Not in QuickIMS' }}
          </div>
        </div>
      </div>

      <template v-for="m in r.matches" :key="m.entity_type + m.id">
        <RouterLink v-if="m.entity_type === 'item'" class="list-item" :to="`/items/${m.id}`">
          <TypeIcon :type-id="m.item.type?.id" />
          <div class="grow">
            <div class="title">{{ m.item.name }}</div>
            <div class="sub">
              <span class="code-tag">{{ m.item.code }}</span>
              <span v-if="m.item.location"> · {{ m.item.location.path || m.item.location.name }}</span>
              <span v-if="m.identifier_kind"> · matched {{ m.identifier_kind }}</span>
              <span v-if="m.item.tracking === 'bulk' || (m.item.quantity && m.item.quantity !== 1)"> · qty {{ fmtQty(m.item.quantity) }}</span>
            </div>
          </div>
          <StatusChip :status="m.item.status" />
          <Icon name="chevron-right" class="muted" />
        </RouterLink>
        <RouterLink v-else-if="m.entity_type === 'location'" class="list-item" :to="`/locations/${m.id}`">
          <TypeIcon :location-type-id="m.location.type?.id" />
          <div class="grow">
            <div class="title">{{ m.location.name }}</div>
            <div class="sub"><span class="code-tag">{{ m.location.code }}</span> · {{ m.location.full_path }}</div>
          </div>
          <Icon name="chevron-right" class="muted" />
        </RouterLink>
        <RouterLink v-else class="list-item" :to="`/items?type_id=${m.id}`">
          <TypeIcon :type-id="m.id" />
          <div class="grow">
            <div class="title">{{ find.type(m.id)?.name || 'Item type' }} <span class="chip tiny">product code</span></div>
            <div class="sub">
              <template v-if="m.item_type?.stock">{{ m.item_type.stock.items }} records · {{ fmtQty(m.item_type.stock.quantity) }} in stock</template>
              <template v-else>Matched {{ m.identifier_kind }}</template>
            </div>
          </div>
          <Icon name="chevron-right" class="muted" />
        </RouterLink>
      </template>

      <div v-for="t in r.tracking" :key="t.carrier + t.tracking_number" class="list-item">
        <Icon name="truck-delivery" class="muted" />
        <div class="grow">
          <TrackingChip :t="t" />
          <div class="sub">{{ t.format_name }}<span v-if="t.service"> · {{ t.service }}</span><span v-if="t.strength === 'weak'"> · could also be another kind of number</span></div>
        </div>
      </div>

      <div v-if="r.gs1?.length" class="list-item">
        <Icon name="information-outline" class="muted" />
        <div class="grow small">
          <div v-for="g in r.gs1" :key="g.ai"><span class="muted">({{ g.ai }}) {{ g.name }}:</span> <span class="mono">{{ g.value }}</span></div>
        </div>
      </div>

      <div v-if="unknown && can.edit()" class="list-item">
        <div class="grow">
          <div class="small muted" style="margin-bottom: 0.4rem">
            {{ r.reserved_code ? 'This is a pre-printed QuickIMS label that is not used yet.' : 'What is this code?' }}
          </div>
          <div class="btn-row">
            <button class="btn primary small" type="button" @click="emit('create-item')"><Icon name="plus" size="sm" /> New item with this code</button>
            <button v-if="!r.reserved_code" class="btn small" type="button" @click="emit('attach')"><Icon name="link-variant" size="sm" /> Add to existing item</button>
            <button v-if="r.reserved_code" class="btn small" type="button" @click="emit('create-location')"><Icon name="map-marker" size="sm" /> New location with this code</button>
          </div>
        </div>
      </div>

      <div v-for="s in r.suggestions" :key="'s' + s.id" class="list-item">
        <span class="chip tiny">similar</span>
        <RouterLink class="grow truncate" :to="`/items/${s.id}`">{{ s.item.name }} <span class="code-tag">{{ s.item.code }}</span></RouterLink>
      </div>
    </div>
  </div>
</template>
