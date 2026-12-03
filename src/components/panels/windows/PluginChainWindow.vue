<script setup>
/**
 * PLUGIN CHAIN — the rack every engaged plugin plays through.
 *
 * + ADD EFFECT, the empty slot under the last row, opens a picker (the Search
 * Operations palette, narrowed to the plugins that can run in the chain and
 * grouped by category); picking one appends it and opens it to tune. It sits
 * where the new slot will land, at the end of the signal flow, rather than in
 * the header above the list. That picker is the ONLY way into the chain — opening a plugin from the
 * rail opens its own SOLO copy, with its own settings and Apply, and closes this
 * window (useWindows.js); a slot is the plugin's separate CHAIN copy.
 * Plugins in the chain may all be open beside this window, and none of them
 * has an Apply of its own: this window's Apply is the one.
 *
 * One row per slot, in processing order (top runs first): its lamp is the
 * plugin's own ON/BYPASS, EDIT reopens its faceplate, the arrows (or a drag)
 * move it, × takes it out of the chain. The header's ON/BYPASS takes the whole
 * chain out of circuit at once; Apply renders every live slot over the
 * selection in order and commits the result as one undo step. The header's
 * preset browser saves and loads whole chains — every slot with its settings
 * (useChainPresets.js).
 *
 * The rack is a view: the slots live in the EffectChain (see
 * usePluginChain.js), so a plugin's window and this one can never disagree.
 */
import { computed, ref } from 'vue'
import { useEditorState } from '../../../composables/useEditorState.js'
import { usePluginChain, chainApplying } from '../../../composables/usePluginChain.js'
import { useChainPresets } from '../../../composables/useChainPresets.js'
import { baseId } from '../../../composables/pluginCopies.js'
import FloatingWindow from '../FloatingWindow.vue'
import PluginPicker from '../../PluginPicker.vue'
import ModulaLedPill from '../../modula/ModulaLedPill.vue'
import { requestTogglePlayback } from '../../../ui/transportBus.js'
import { useShareListen } from '../../../composables/useShareListen.js'

defineProps({ z: { type: Number, default: 500 } })

const { state } = useEditorState()
const {
  slots, liveSlots, bypassed, add,
  setSlotActive, remove, clear, move, setBypassed, openEditor, applyBlocker, apply,
} = usePluginChain()

const ACCENT = '#e8a33d'

// Saved chains: the same preset browser every plugin has, over the whole rack.
const chainPresets = useChainPresets()

// Share a before / after of the selection (or the file) through this chain.
const share = useShareListen()

// Selection is FloatingWindow's to explain; everything else is ours.
const blocker = computed(() => (state.selection ? applyBlocker() : ''))
const applyLabel = computed(() => {
  const n = liveSlots.value.length
  return n > 1 ? `Apply ${n} effects to selection` : 'Apply chain to selection'
})

// ── Add picker ──────────────────────────────────────────────────────────────
const pickerOpen = ref(false)
// The picker lists plugins by their own (solo) ids; a slot is the chain's copy.
const memberWindowIds = computed(() => slots.value.map(s => baseId(s.windowId)))

function pick(id) {
  pickerOpen.value = false
  add(id)
}

// ── Drag to reorder ─────────────────────────────────────────────────────────
// Native drag and drop, row onto row: the dragged slot takes the target's
// place. The arrows do the same one step at a time for keyboard users.
const dragId = ref(null)
const overIndex = ref(-1)

function onDragStart(e, id) {
  dragId.value = id
  e.dataTransfer.effectAllowed = 'move'
  // Firefox will not start a drag without data.
  e.dataTransfer.setData('text/plain', id)
}
function onDragOver(e, index) {
  if (dragId.value === null) return
  e.preventDefault()
  overIndex.value = index
}
function onDrop(index) {
  if (dragId.value !== null) move(dragId.value, index)
  onDragEnd()
}
function onDragEnd() {
  dragId.value = null
  overIndex.value = -1
}
</script>

<template>
  <FloatingWindow
    window-id="plugin-chain"
    :z="z"
    :width="560"
    :accent="ACCENT"
    design="modula"
    brand-lead="EFFECT"
    brand-tail="CHAIN"
    :presets="chainPresets"
    :presets-disabled="chainApplying"
    presets-disabled-hint="The chain is being applied"
    :engaged="!bypassed"
    show-preview
    previewable
    :previewing="state.isPlaying"
    show-apply
    apply-feature="pluginChainApply"
    :apply-label="applyLabel"
    apply-label-short="Apply chain"
    :apply-disabled="!!blocker"
    :apply-disabled-hint="blocker"
    @toggle-engaged="setBypassed(!bypassed)"
    @toggle-preview="requestTogglePlayback"
    @apply="apply()"
  >
    <div class="pc-panel">
      <div class="pc-head">
        <span class="pc-caption">SIGNAL FLOW · TOP RUNS FIRST</span>
        <span class="pc-head-actions">
          <button
            v-if="slots.length"
            type="button" class="pc-text-btn"
            title="Take every plugin out of the chain"
            @click="clear()"
          >Clear</button>
        </span>
      </div>

      <ol v-if="slots.length" class="pc-list" :class="{ 'is-bypassed': bypassed }">
        <li
          v-for="(slot, i) in slots"
          :key="slot.id"
          class="pc-row"
          :class="{ 'is-off': !slot.active, 'is-dragging': dragId === slot.id, 'is-over': overIndex === i && dragId !== slot.id }"
          draggable="true"
          @dragstart="onDragStart($event, slot.id)"
          @dragover="onDragOver($event, i)"
          @drop.prevent="onDrop(i)"
          @dragend="onDragEnd"
        >
          <span class="pc-grip" aria-hidden="true" title="Drag to reorder">⋮⋮</span>
          <span class="pc-index">{{ i + 1 }}</span>
          <ModulaLedPill
            size="sm" on-label="ON" off-label="BYPASS" :color="ACCENT"
            :model-value="slot.active"
            :title="slot.active ? `Bypass ${slot.label}` : `Turn ${slot.label} on`"
            @update:model-value="setSlotActive(slot.id, $event)"
          />
          <span class="pc-name">{{ slot.label }}</span>
          <span class="pc-actions">
            <button
              type="button" class="pc-icon-btn" :disabled="i === 0"
              :aria-label="`Move ${slot.label} earlier`" title="Move earlier in the chain"
              @click="move(slot.id, i - 1)"
            >↑</button>
            <button
              type="button" class="pc-icon-btn" :disabled="i === slots.length - 1"
              :aria-label="`Move ${slot.label} later`" title="Move later in the chain"
              @click="move(slot.id, i + 1)"
            >↓</button>
            <button
              type="button" class="pc-text-btn" :disabled="!slot.windowId"
              :title="`Open ${slot.label}`"
              @click="openEditor(slot.id)"
            >Edit</button>
            <button
              type="button" class="pc-icon-btn"
              :aria-label="`Remove ${slot.label} from the chain`" title="Remove from the chain"
              @click="remove(slot.id)"
            >×</button>
          </span>
        </li>
      </ol>

      <p v-if="!slots.length" class="pc-empty">
        Stack effects and hear them together, then apply the whole chain to the
        selection in one step. Each effect joins the end of the chain and keeps
        playing when its window closes
      </p>

      <!-- The next slot: where an added effect lands, so the button sits there. -->
      <button
        type="button" class="pc-add-slot" data-help="add-effect"
        :class="{ 'is-empty': !slots.length }"
        aria-haspopup="dialog"
        aria-label="Add effect"
        title="Add an effect to the end of the chain"
        @click="pickerOpen = true"
      >
        <span class="pc-add-plus" aria-hidden="true">+</span>
        <span>{{ slots.length ? 'Add effect' : 'Add your first effect' }}</span>
      </button>

      <div v-if="slots.length" class="pc-foot">
        <p class="pc-note">
          <template v-if="bypassed">Chain bypassed — you are hearing the file as it is</template>
          <template v-else-if="liveSlots.length">
            {{ liveSlots.length }} of {{ slots.length }} live · Apply renders them in this order as one undo step
          </template>
          <template v-else>Every slot is bypassed</template>
        </p>
        <!-- Quiet on purpose (owner): a small icon at the bottom right, not a header button. -->
        <button
          v-if="share.available"
          type="button" class="pc-share"
          data-testid="chain-share"
          aria-label="Share a before / after"
          title="Share a before / after of the selection (or the whole file) through this chain"
          @click="share.open()"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7" />
          </svg>
        </button>
      </div>
    </div>
  </FloatingWindow>

  <!-- To the body: the window is a transformed, clipped box, and the picker is
       a full-screen dialog like the palette it mirrors. -->
  <Teleport to="body">
    <PluginPicker
      v-if="pickerOpen"
      :in-chain="memberWindowIds"
      @pick="pick"
      @close="pickerOpen = false"
    />
  </Teleport>
</template>

<style scoped>
.pc-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 14px 12px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.pc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 24px;
}
.pc-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.pc-add-slot {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 38px;
  border: 1px dashed color-mix(in srgb, var(--m-accent) 45%, transparent);
  border-radius: 12px;
  background: transparent;
  color: var(--m-accent);
  font: 700 10px/1 var(--m-font-mono);
  letter-spacing: .14em;
  text-transform: uppercase;
  cursor: pointer;
  transition: background-color .12s ease, border-color .12s ease;
}
.pc-add-slot:hover {
  background: color-mix(in srgb, var(--m-accent) 10%, transparent);
  border-color: var(--m-accent);
}
.pc-add-slot:focus-visible {
  outline: 2px solid var(--m-accent);
  outline-offset: 2px;
}
.pc-add-slot.is-empty { height: 46px; }
.pc-add-plus {
  font: 600 16px/1 var(--m-font-ui);
}
.pc-caption {
  font: 700 9px/1 var(--m-font-mono);
  letter-spacing: .16em;
  color: var(--m-ink-4);
}
.pc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pc-list.is-bypassed { opacity: .55; }
.pc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 12px;
  background: var(--m-well);
  box-shadow: var(--m-shadow-well);
  cursor: grab;
}
.pc-row.is-dragging { opacity: .4; }
.pc-row.is-over { box-shadow: var(--m-shadow-well), 0 -2px 0 0 var(--m-accent); }
.pc-grip {
  font: 700 10px/1 var(--m-font-mono);
  letter-spacing: -.2em;
  color: var(--m-ink-off);
}
.pc-index {
  width: 14px;
  text-align: right;
  font: 600 10px/1 var(--m-font-mono);
  color: var(--m-ink-4);
  font-variant-numeric: tabular-nums;
}
.pc-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 600 12px/1.2 var(--m-font-ui);
  color: var(--m-ink);
}
.pc-row.is-off .pc-name { color: var(--m-ink-4); }
.pc-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.pc-icon-btn,
.pc-text-btn {
  height: 26px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--m-ink-2);
  box-shadow: var(--m-shadow-raised);
  cursor: pointer;
}
.pc-icon-btn {
  width: 26px;
  font: 600 13px/1 var(--m-font-ui);
}
.pc-text-btn {
  padding: 0 10px;
  font: 700 9.5px/1 var(--m-font-mono);
  letter-spacing: .12em;
  text-transform: uppercase;
}
.pc-icon-btn:hover:not(:disabled),
.pc-text-btn:hover:not(:disabled) { filter: brightness(1.15); color: var(--m-ink); }
.pc-icon-btn:disabled,
.pc-text-btn:disabled { opacity: .35; cursor: default; }
.pc-empty,
.pc-note {
  margin: 0;
  font: 500 10.5px/1.5 var(--m-font-ui);
  color: var(--m-ink-4);
}
.pc-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pc-share {
  flex: none;
  width: 28px;
  height: 28px;
  margin-right: -4px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--m-ink-4);
  cursor: pointer;
}
.pc-share svg { width: 14px; height: 14px; }
.pc-share:hover { color: var(--m-ink); background: rgba(255, 255, 255, .06); }
.pc-share:focus-visible { outline: 2px solid var(--m-accent, #35d3e6); outline-offset: 1px; color: var(--m-ink); }
.pc-empty {
  padding: 18px 8px;
  text-align: center;
}
</style>
