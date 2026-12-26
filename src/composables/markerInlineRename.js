/**
 * Which marker is being renamed ON THE WAVEFORM, if any.
 *
 * Its own module because two things start a rename there and a third draws
 * it: a double click on a flag (WaveformArea), "Rename" in the flag's menu
 * (WaveformContextMenu), and the field itself (WaveformArea). The panel's
 * list has its own inline rename and does not use this.
 */
import { ref } from 'vue'

export const renamingMarkerId = ref(null)

export function beginMarkerRename(id) { renamingMarkerId.value = id ?? null }
export function endMarkerRename() { renamingMarkerId.value = null }
