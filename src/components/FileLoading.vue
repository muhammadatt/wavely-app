<script setup>
/**
 * Shown in place of the empty state while NO file is active because the next
 * one's audio is still loading from disk (the active tab was closed and the
 * tab beside it had been moved out of memory — useEditorState's
 * setActiveDocument). Usually well under two seconds.
 */
defineProps({ name: { type: String, required: true } })
</script>

<template>
  <div class="flex items-center justify-center" role="status" aria-live="polite">
    <span class="text-[13px] text-white/60">Loading {{ name }}…</span>
  </div>
</template>
