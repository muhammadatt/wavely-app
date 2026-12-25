<script setup>
import { ref, computed } from 'vue'
import { groupedOperations, searchOperations, operationsIn, isTile } from '../../ui/registry.js'
import { useWindows, CHAIN_WINDOW_ID } from '../../composables/useWindows.js'
import { useEditorState } from '../../composables/useEditorState.js'
import Icon from './Icon.vue'
import PlanBadge from './PlanBadge.vue'

/**
 * A category's menu in the rail, sized to fit without scrolling (owner,
 * December 2026: 64 px cards with a description had outgrown the rail — Edit
 * was ~1210 px tall).
 *
 *   - one header line: the category's name, the search field, and room for the
 *     rail's close button
 *   - the operations that RUN on a click (`surface: 'immediate'`) as a grid of
 *     icon tiles
 *   - everything that OPENS something as one-line rows under its group heading
 *
 * So the shape says what a click does: a tile acts, a row opens — except a
 * `row: true` verb (Select All), which is listed in its group. A chevron marks
 * the rows that open in the rail itself; a row without one opens a window. Descriptions
 * are the hover tooltip (and still show in the command palette and at the top
 * of a rail view). While searching, every hit is a row, tiles included.
 */
const props = defineProps({
  categoryId: { type: String, required: true },
  title: { type: String, required: true },
  desc: { type: String, default: '' },
  // Predicate from useOperationDispatch — whether a row should render as dead.
  isDisabled: { type: Function, default: () => false },
})

const emit = defineEmits(['select'])

const query = ref('')
const searching = computed(() => !!query.value.trim())

const actions = computed(() =>
  searching.value ? [] : operationsIn(props.categoryId).filter(isTile),
)

const groups = computed(() => {
  if (searching.value) {
    // Group headings would mostly be one row each — a flat list of hits reads
    // better and keeps the result order meaningful.
    const hits = searchOperations(query.value, { categoryId: props.categoryId })
    return hits.length ? [{ group: '', operations: hits }] : []
  }
  return groupedOperations(props.categoryId)
    .map(g => ({ group: g.group, operations: g.operations.filter(op => !isTile(op)) }))
    .filter(g => g.operations.length)
})

// A category holding plugins that can take a chain slot ends with a door to the
// Plugin Chain: the rail is where a new user goes looking for effects, and the
// chain is how to run several of them at once. Opening it closes the rail
// (usePluginChain.js), so the two lists are never on screen together.
const offersChain = computed(() => operationsIn(props.categoryId).some(op => op.chain))
const { openWindow } = useWindows()
const { closeRail } = useEditorState()
function openChain() {
  closeRail()
  openWindow(CHAIN_WINDOW_ID)
}

function select(op) {
  if (props.isDisabled(op)) return
  emit('select', op)
}
</script>

<template>
  <div>
    <!-- pr-[46px] clears the rail's close button (24 px, 14 px from the edge). -->
    <div class="flex items-center gap-[10px] pl-4 pr-[46px] py-3 border-b border-border-1">
      <div class="text-[14px] font-bold text-text shrink-0" :title="desc">{{ title }}</div>
      <div class="relative flex-1 min-w-0">
        <Icon
          name="search" :size="12"
          class="absolute left-[9px] top-1/2 -translate-y-1/2 text-text-faint pointer-events-none"
        />
        <input
          v-model="query"
          type="search"
          class="op-search w-full h-[28px] pl-[27px] pr-2 rounded-[8px] text-[12px] font-medium"
          placeholder="Search…"
          :aria-label="`Search ${title}`"
        />
      </div>
    </div>

    <div class="px-2 pt-2 pb-3 flex flex-col">
      <div v-if="actions.length" class="grid grid-cols-4 gap-[6px] px-1 pt-1 pb-[2px]">
        <button
          v-for="op in actions"
          :key="op.id"
          class="op-tile h-[52px] flex flex-col items-center justify-center gap-[5px] rounded-[10px] border cursor-pointer select-none"
          :class="isDisabled(op) ? 'op--disabled' : ''"
          :disabled="isDisabled(op)"
          :title="`${op.label} — ${op.desc}`"
          :aria-label="op.label"
          @click="select(op)"
        >
          <Icon :name="op.icon" :size="15" />
          <span class="text-[9.5px] font-semibold whitespace-nowrap">{{ op.tile || op.label }}</span>
        </button>
      </div>

      <div v-for="g in groups" :key="g.group" class="flex flex-col gap-[2px]">
        <div
          v-if="g.group"
          class="px-[10px] pt-[10px] pb-[2px] text-[9.5px] font-extrabold uppercase tracking-[.11em] text-text-faint"
        >
          {{ g.group }}
        </div>

        <button
          v-for="op in g.operations"
          :key="op.id"
          class="op-row w-full h-[34px] flex items-center gap-[10px] pl-[10px] pr-2 rounded-[8px] cursor-pointer text-left select-none"
          :class="isDisabled(op) ? 'op--disabled' : ''"
          :disabled="isDisabled(op)"
          :title="op.desc"
          @click="select(op)"
        >
          <Icon :name="op.icon" :size="15" class="op-icon" />
          <span class="text-[12.5px] font-semibold text-text truncate">{{ op.railLabel ?? op.label }}</span>
          <!-- No RENDER tag here: the window carries it. -->
          <PlanBadge :feature="op.feature" />
          <span class="flex-1"></span>
          <!-- A row that switches something says which way it is. -->
          <span v-if="op.active?.()" class="op-on" data-testid="op-on">ON</span>
          <!-- A chevron means "opens here in the rail": not the windows, nor
               the verbs that just run. -->
          <Icon
            v-if="op.surface === 'rail'"
            name="chevronRight" :size="14" :stroke-width="2.5" class="text-text-faint"
          />
        </button>
      </div>

      <div v-if="searching && !groups.length" class="px-1 py-6 text-center text-[11.5px] font-medium text-text-faint">
        No operations match “{{ query }}”
      </div>

      <button
        v-if="offersChain && !searching"
        type="button"
        class="chain-door w-full h-[36px] flex items-center gap-[10px] pl-[10px] pr-2 mt-2 rounded-[8px] cursor-pointer text-left select-none"
        title="Stack them in the Effect Chain and apply in one pass"
        @click="openChain"
      >
        <Icon name="chain" :size="15" class="chain-door-accent" />
        <span class="text-[12.5px] font-semibold text-text">Use several at once?</span>
        <span class="flex-1"></span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.op-search {
  background: var(--color-surface-1);
  border: 1px solid var(--color-border-2);
  color: var(--color-text);
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.op-search::placeholder {
  color: var(--color-text-faint);
}
.op-search:focus {
  outline: none;
  border-color: color-mix(in srgb, var(--color-accent) 50%, transparent);
  background: var(--color-surface-2);
}

.op-row {
  background: transparent;
  border: none;
  transition: background-color 0.15s ease;
}
.op-icon {
  color: var(--color-text-dim);
  transition: color 0.15s ease;
}
.op-row:hover {
  background: var(--color-surface-2);
}
.op-row:hover .op-icon {
  color: var(--color-accent-bright);
}

.op-on {
  padding: 2px 6px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--color-accent) 18%, transparent);
  color: var(--color-accent-bright);
  font: 700 9.5px/1.2 'JetBrains Mono', monospace;
  letter-spacing: .06em;
}

.op-tile {
  background: var(--color-surface-1);
  border-color: var(--color-border-2);
  color: var(--color-text-soft);
  transition: background-color 0.15s ease, color 0.15s ease;
}
.op-tile:hover {
  background: var(--color-surface-3);
  color: var(--color-accent-bright);
}

.op-row:focus-visible,
.op-tile:focus-visible {
  outline: 2px solid var(--color-accent-bright);
  outline-offset: 2px;
}

/* Reserved for operations that genuinely cannot be clicked, so dimming keeps
   meaning "unavailable" rather than "this one needs a selection". */
.op--disabled {
  opacity: 0.45;
  cursor: default;
}
.op-row.op--disabled:hover {
  background: transparent;
}
.op-row.op--disabled:hover .op-icon {
  color: var(--color-text-dim);
}
.op-tile.op--disabled:hover {
  background: var(--color-surface-1);
  color: var(--color-text-soft);
}

.chain-door {
  border: 1px dashed rgba(232, 163, 61, 0.45);
  background: rgba(232, 163, 61, 0.05);
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.chain-door:hover {
  border-color: #e8a33d;
  background: rgba(232, 163, 61, 0.1);
}
.chain-door:focus-visible {
  outline: 2px solid #e8a33d;
  outline-offset: 2px;
}
.chain-door-accent {
  color: #e8a33d;
}
</style>
