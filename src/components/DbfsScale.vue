<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { edgeLevelDb } from '../audio/verticalZoom.js'
import { spectralTicks } from '../audio/spectralTicks.js'

// dBFS scale ticks, top and bottom mirrored around the zero line. Position is
// derived from linear amplitude (10^(db/20)) since peaks are drawn linearly,
// so ticks bunch up near the center the way a real meter's dB scale does.
// The levels are dB below the lane's EDGE, which is 0 dBFS at true height and
// lower once the waveform is zoomed vertically (audio/verticalZoom.js): the
// ticks stay where they are and their numbers change.
const DB_BELOW_EDGE = [-1, -3, -6, -12, -18]

const verticalZoom = ref(1)
// Set while the view is spectral: the scale then marks frequency, per lane.
const spectral = ref(null)
const onViewUpdate = (e) => {
  verticalZoom.value = e.detail?.verticalZoom ?? 1
  const next = e.detail?.spectral ?? null
  if (JSON.stringify(next) !== JSON.stringify(spectral.value)) spectral.value = next
}
onMounted(() => window.addEventListener('wavely:view-update', onViewUpdate))
onUnmounted(() => window.removeEventListener('wavely:view-update', onViewUpdate))

const dbTicks = computed(() => {
  const edgeDb = edgeLevelDb(verticalZoom.value)
  return DB_BELOW_EDGE.map(db => ({
    db: String(Math.round(db + edgeDb)),
    pos: `calc(${(50 - Math.pow(10, db / 20) * 50).toFixed(2)}%)`,
    edge: false,
  }))
})

const hzTicks = computed(() => {
  const v = spectral.value
  if (!v) return []
  const out = []
  for (let lane = 0; lane < v.lanes; lane++) {
    for (const t of spectralTicks(v.scale, v.sampleRate, v.lanes)) {
      const share = (lane + 1 - t.frac) / v.lanes
      out.push({
        key: `${lane}-${t.hz}`, label: t.label,
        top: `calc(${v.topGutter}px + (100% - ${v.topGutter}px) * ${share.toFixed(4)})`,
      })
    }
  }
  return out
})
</script>

<template>
  <div class="w-7 shrink-0 relative select-none font-['JetBrains_Mono'] text-[8px] font-semibold" style="color:rgba(255,255,255,.32)" >
    <template v-if="spectral">
      <span
        v-for="t in hzTicks" :key="t.key"
        class="absolute right-1 -translate-y-1/2" :style="{ top: t.top }"
      >{{ t.label }}</span>
    </template>
    <template v-else>
    <span
      v-for="t in dbTicks"
      :key="'t' + t.db"
      class="absolute right-1"
      :class="t.edge ? '' : '-translate-y-1/2'"
      :style="{ top: t.pos }"
      >{{ t.db }}</span
    >
    <span
      v-for="t in dbTicks"
      :key="'b' + t.db"
      class="absolute right-1"
      :class="t.edge ? '' : 'translate-y-1/2'"
      :style="{ bottom: t.pos }"
      >{{ t.db }}</span
    >
    </template>
  </div>
</template>
