<script setup>
/** "Go to": put the playhead on the moment a Statistics figure was found at. */
defineProps({ label: { type: String, required: true }, disabled: { type: Boolean, default: false } })
</script>

<template>
  <button type="button" class="st-goto" :disabled="disabled" :aria-label="label" title="Move the playhead there">Go to</button>
</template>

<style scoped>
.st-goto {
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: rgba(255, 255, 255, .07);
  font: 600 10px/1 var(--m-font-ui);
  color: var(--m-second);
  cursor: pointer;
}
.st-goto:hover:not(:disabled) { background: rgba(255, 255, 255, .13); }
.st-goto:focus-visible { outline: 2px solid var(--m-second); outline-offset: 1px; }
.st-goto:disabled { cursor: default; opacity: .5; }
</style>
