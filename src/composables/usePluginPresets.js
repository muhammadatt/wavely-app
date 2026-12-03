/**
 * One plugin's preset menu, as reactive state.
 *
 * The plugin supplies two functions and nothing else: `read()` returns its
 * current params, `write(params)` puts a set into effect. Everything about
 * which presets exist, what is stored and what "modified" means lives here and
 * in the store, so adding a menu to a fourth plugin is those two functions
 * plus a component tag.
 *
 * ⚠ NOT A SINGLETON, unlike the plugin composables around it. Those hold the
 * plugin's live state and must be shared between the sidebar trigger and the
 * panel; this holds a menu's open/closed state and a name being typed, which
 * are per-panel. What IS shared is the store underneath, and it notifies.
 */

import { computed, onUnmounted, ref } from 'vue'
import {
  listPresets, presetParams, matchPreset, saveUserPreset, deleteUserPreset,
  isFactoryPreset, onPresetsChanged, canSaveUserPresets, pickParams,
  PLUGIN_CHAIN_PRESET_PLUGIN,
} from '../audio/pluginPresets/index.js'
import { encodeShare, shareUrl } from '../audio/shareLink.js'
import { useEntitlements } from './useEntitlements.js'
import { useEditorState } from './useEditorState.js'

export function usePluginPresets(pluginId, { read, write }) {
  /**
   * Bumped whenever the user's collection changes, so the computed list
   * re-runs. The store is deliberately plain — it is imported by tests that
   * have no Vue — so reactivity is bolted on here rather than baked in.
   */
  const revision = ref(0)
  const stopListening = onPresetsChanged(() => { revision.value++ })
  onUnmounted(stopListening)

  /**
   * The preset last SELECTED, or null.
   *
   * Held separately from `matchPreset` because the two answer different
   * questions and the menu needs both: this one is "which name did the user
   * press", `matchPreset` is "do the knobs still say that". Without the first,
   * two presets with identical settings would be indistinguishable in the
   * menu; without the second, a knob move would leave a stale name lit.
   */
  const selectedId = ref(null)

  const presets = computed(() => {
    revision.value // eslint-disable-line no-unused-expressions
    return listPresets(pluginId)
  })

  /**
   * The preset the current settings ARE, or null.
   *
   * `read()` dereferences the plugin's own refs, so this computed tracks them
   * and re-measures on any knob move with no watcher and no change
   * notification from the panel. That matters most where the plugin moves a
   * knob by itself: auto makeup writes into the Gain ref asynchronously, and a
   * panel-driven invalidation would miss it.
   */
  const matchedId = computed(() => {
    revision.value // re-measure when the user's collection changes
    return matchPreset(pluginId, read())
  })

  /**
   * The preset the menu is lit on: the one selected, or failing that the one
   * the settings happen to match.
   *
   * ⚠ IT IS RECONCILED AGAINST THE LIST, NOT TRUSTED. A `selectedId` naming a
   * preset that is no longer there resolves to null, which is what makes every
   * readout below safe by construction rather than by each one remembering to
   * check. `remove()` clears the id eagerly too — that is the better answer
   * where it applies, because falling back to `matchedId` names the factory
   * preset the settings still match instead of going blank — but a rule
   * applied per gesture is a rule with a gesture missing from it, which is the
   * lesson the focus solo's own id reconcile already records.
   */
  const activePreset = computed(() => {
    const id = selectedId.value ?? matchedId.value
    return presets.value.find(p => p.id === id) ?? null
  })

  /**
   * True when a preset is lit and the knobs have since moved off it.
   *
   * With nothing lit there is nothing to be dirty against, so the menu reads
   * "Presets" rather than "Modified" — a file opened and never given a preset
   * has not been modified, it has never been set. A vanished preset takes the
   * same path: measured against `activePreset` rather than against the raw id,
   * so it cannot leave the trigger lit as modified while naming nothing and
   * offering a "Revert to " with an empty name after it.
   */
  const dirty = computed(() =>
    !!activePreset.value && activePreset.value.id !== matchedId.value
  )

  const label = computed(() => {
    if (!activePreset.value) return 'Presets'
    return dirty.value ? `${activePreset.value.name} *` : activePreset.value.name
  })

  /** Put a preset into effect. Returns false if it has gone (a deleted id in a stale menu). */
  function select(presetId) {
    const params = presetParams(pluginId, presetId)
    if (!params) return false
    write(params)
    selectedId.value = presetId
    return true
  }

  /**
   * Save the current settings under a name.
   *
   * The saved preset becomes the selected one — otherwise the menu would go on
   * reading "Modified" immediately after a save, which says the opposite of
   * what just happened.
   */
  function save(name) {
    const saved = saveUserPreset(pluginId, name, read())
    selectedId.value = saved.id
    return saved
  }

  function remove(presetId) {
    if (isFactoryPreset(pluginId, presetId)) return false
    const removed = deleteUserPreset(pluginId, presetId)
    // The knobs stay exactly where they are: deleting a name is not an edit to
    // the sound, and reverting the audio underneath someone who tidied their
    // menu would be a surprise with no undo.
    if (removed && selectedId.value === presetId) selectedId.value = null
    return removed
  }

  /** Reload the selected preset, discarding changes made since. */
  function revert() {
    if (!selectedId.value) return false
    return select(selectedId.value)
  }

  /**
   * Can this user save presets at all? Saving needs an account once accounts
   * exist; signed out, the menus offer "Sign in to save" instead of a name
   * field. (With accounts off, presets save to this browser as they always have.)
   */
  const entitlements = useEntitlements()
  const saveAllowed = computed(() => {
    revision.value // the store emits when its backend switches
    return entitlements.can('savePresets') && canSaveUserPresets()
  })

  /** Ask to save: true if saving is possible, else opens sign-up and returns false. */
  function requestSave() {
    if (saveAllowed.value) return true
    entitlements.request('savePresets')
    return false
  }

  function canSaveAs(name) {
    const trimmed = String(name ?? '').trim()
    if (!trimmed) return false
    return !presets.value.some(
      p => p.source === 'factory' && p.name.toLowerCase() === trimmed.toLowerCase()
    )
  }

  /**
   * Copy a link to the current settings (audio/shareLink.js): the whole rack
   * for the chain's menu, the knobs for a plugin's. The settings go through
   * the same whitelist a saved preset does, so nothing measured travels. The
   * link is named after the lit preset unless the knobs have moved off it.
   * Resolves to the link, or null.
   */
  async function copyLink() {
    const { showToast } = useEditorState()
    const isChain = pluginId === PLUGIN_CHAIN_PRESET_PLUGIN
    const current = read()
    const params = isChain ? current : pickParams(pluginId, current)
    if (isChain && !params?.slots?.length) {
      showToast('Add a plugin to the chain first')
      return null
    }
    const name = activePreset.value && !dirty.value ? activePreset.value.name : undefined
    const payload = isChain
      ? { v: 1, kind: 'chain', name, params }
      : { v: 1, kind: 'preset', preset: pluginId, name, params }
    // Started now; the compression is async.
    const urlPromise = encodeShare(payload).then(code => shareUrl(code, window.location.origin))
    urlPromise.catch(() => {}) // reported below, once
    const copied = isChain ? 'Link to this chain copied' : 'Link to these settings copied'

    // ⚠ THE CLIPBOARD WRITE MUST START INSIDE THE CLICK. Safari refuses a write
    // made after an unrelated await (the compression above), so the link goes to
    // the clipboard as a PROMISE in a ClipboardItem, handed over synchronously;
    // writeText after the await is the fallback where ClipboardItem is missing.
    let written = null
    if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
      try {
        written = navigator.clipboard.write([new ClipboardItem({
          'text/plain': urlPromise.then(url => new Blob([url], { type: 'text/plain' })),
        })])
      } catch {
        written = null
      }
    }

    let url
    try {
      url = await urlPromise
    } catch (err) {
      showToast(err?.message ?? 'Could not make a link for these settings', 5000)
      return null
    }
    try {
      if (written) await written
      else await navigator.clipboard.writeText(url)
      showToast(copied)
    } catch {
      // No clipboard (an insecure origin, or the permission refused): show it.
      window.prompt('Copy this link:', url)
    }
    return url
  }

  return {
    presets,
    selectedId,
    copyLink,
    activePreset,
    matchedId,
    dirty,
    label,
    select,
    save,
    remove,
    revert,
    canSaveAs,
    saveAllowed,
    requestSave,
    isFactory: (id) => isFactoryPreset(pluginId, id),
  }
}
