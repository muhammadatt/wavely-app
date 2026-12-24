<script setup>
import { computed } from 'vue'
import { useEditorState } from '../composables/useEditorState.js'
import { useOperationDispatch } from '../composables/useOperationDispatch.js'
import { getCategory, getOperation } from '../ui/registry.js'
import OperationList from './ui/OperationList.vue'
import PanelHeader from './ui/PanelHeader.vue'
import Icon from './ui/Icon.vue'

/**
 * The right-hand rail.
 *
 * Two levels: a category list, and the detail view for one operation. Which one
 * shows is decided entirely by the registry — there is no per-category branch
 * here any more, and no v-if chain to keep in sync with the toolbar.
 *
 * Categories carrying a bespoke `panel` (Master) render it directly and
 * skip the list level; they aren't lists of operations.
 */
const { state, closeRail, setRailOperation } = useEditorState()
const { dispatch, isDisabled } = useOperationDispatch()

const category = computed(() => getCategory(state.activeTool))
const operation = computed(() => (state.railOperation ? getOperation(state.railOperation) : null))
</script>

<template>
  <!-- On a phone held upright (max-sm) a 280 px column would leave the
       waveform ~100 px, so the rail becomes a bottom sheet over the lower half
       of the editor instead; the waveform above it stays visible and usable. -->
  <div
    class="ctx-panel w-[280px] shrink-0 relative border-l border-border-1 overflow-y-auto
           max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-[60] max-sm:w-auto max-sm:max-h-[55%]
           max-sm:border-l-0 max-sm:border-t max-sm:rounded-t-[16px]"
    style="background:linear-gradient(180deg,#141922,#0e1116)"
  >
    <button
      class="panel-close absolute top-[14px] right-[14px] z-10 w-6 h-6 rounded-[7px] flex items-center justify-center cursor-pointer"
      title="Close panel (Esc)"
      aria-label="Close panel"
      @click="closeRail"
    >
      <Icon name="close" :size="12" :stroke-width="2.5" />
    </button>

    <template v-if="category">
      <!-- Bespoke panel: owns its own header and body -->
      <component v-if="category.panel" :is="category.panel" />

      <!-- Detail level -->
      <template v-else-if="operation">
        <PanelHeader
          :title="operation.label"
          :desc="operation.desc"
          back
          :back-label="category.label"
          @back="setRailOperation(null)"
        />
        <!-- data-rail-panel is a test hook: scripts/panel-smoke.mjs asserts
             that the panel it asked for is the one that rendered. Without it
             the smoke run sees only floating windows, and a rail panel can
             throw at module scope exactly as a window can. -->
        <div :data-rail-panel="operation.id">
          <component :is="operation.component" />
        </div>
      </template>

      <!-- List level: the list draws its own one-line header (title + search),
           so the whole menu fits the rail without scrolling. -->
      <OperationList
        v-else
        :category-id="category.id"
        :title="category.label"
        :desc="category.desc"
        :is-disabled="isDisabled"
        @select="dispatch"
      />
    </template>
  </div>
</template>

<style scoped>
@media (max-width: 639.98px) {
  .ctx-panel {
    box-shadow: 0 -12px 32px rgba(0, 0, 0, 0.55);
  }
}
.panel-close {
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.09);
  color: rgba(255, 255, 255, 0.55);
  transition: background-color 0.15s ease, color 0.15s ease;
}
.panel-close:hover {
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.85);
}
.panel-close:focus-visible {
  outline: 2px solid #7fe9f6;
  outline-offset: 2px;
}
</style>
