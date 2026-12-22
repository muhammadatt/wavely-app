<script setup>
import StatisticsGoTo from './StatisticsGoTo.vue'

/** One headline figure of the Statistics window: value, ACX's limit, how it compares. */
defineProps({
  label: { type: String, required: true },
  value: { type: String, required: true },
  unit: { type: String, required: true },
  limit: { type: String, default: '' },
  /** `{ ok, text }` against ACX's limit, or null. */
  verdict: { type: Object, default: null },
  /** Said in the verdict's place when there is none. */
  note: { type: String, default: '' },
  /** Where it was found, seconds into the region; null for no Go to. */
  atS: { type: Number, default: null },
  busy: { type: Boolean, default: false },
})
defineEmits(['go-to'])
</script>

<template>
  <div class="st-card">
    <span class="m-caption st-label">{{ label }}</span>
    <span class="st-value">{{ value }}<span class="st-unit">{{ unit }}</span></span>
    <span class="st-limit">{{ limit }}</span>
    <span v-if="verdict" class="st-verdict" :class="verdict.ok ? 'is-ok' : 'is-off'">{{ verdict.text }}</span>
    <span v-else-if="note" class="st-verdict">{{ note }}</span>
    <StatisticsGoTo v-if="atS !== null" class="st-card-goto" :disabled="busy" :label="`Go to: ${label}`" @click="$emit('go-to', atS)" />
  </div>
</template>

<style scoped>
/* One line each, or the values beside a wrapped label fall out of line. */
.st-label {
  white-space: nowrap;
  font-size: 9.5px;
  letter-spacing: .04em;
}
.st-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  min-height: 122px;
  padding: 12px;
  border-radius: 10px;
  background: var(--m-well);
  box-shadow: var(--m-shadow-well);
}
.st-value {
  font: 700 22px/1 var(--m-font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--m-ink);
}
.st-unit {
  margin-left: 5px;
  font-size: 9px;
  color: var(--m-ink-4);
}
.st-limit {
  font: 500 10px/1.3 var(--m-font-ui);
  color: var(--m-ink-4);
}
.st-verdict {
  font: 600 10.5px/1.3 var(--m-font-ui);
  color: var(--m-ink-3);
}
.st-verdict.is-ok { color: var(--m-ok); }
.st-verdict.is-off { color: #ffb094; }
.st-card-goto { margin-top: auto; }
</style>
