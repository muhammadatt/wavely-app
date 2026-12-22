/**
 * Shared listens in Supabase (supabase/migrations/20261125000000_shares.sql).
 * Takes the client so it can be driven by a fake under `node --test`.
 *
 *   create   row (not ready) → upload both takes → mark ready
 *   get      one ready share by id (the `get_share` RPC: anyone with the link)
 *   listOwn  the signed-in user's shares, newest first
 *   remove   both takes, then the row
 *
 * The takes are served by exact public path with a ONE-HOUR cache, so a deleted
 * share stops playing within the hour wherever it was cached.
 */
import { SHARE_BUCKET, newShareId, normalizeShareRow, sharePaths } from '../audio/shareRecord.js'

/** Supabase's error, as an Error whose message the share dialog can show. */
export function shareError(error, fallback) {
  const message = error?.message || fallback
  const code = error?.code
  // The limit trigger raises a check_violation with its own message: say it as is.
  if (/Share limit/i.test(message)) return new Error(message)
  // Only a row-level-security refusal is the paid-plan policy (or the owner check).
  if (code === '42501' || /row-level security/i.test(message)) {
    return new Error('Sharing needs Pro — your plan may have changed. Reload and try again.')
  }
  if (code === '23514' || /violates check constraint/i.test(message)) {
    return new Error('The share couldn’t be saved: the title, note or name may be too long, or the recording longer than 10 minutes.')
  }
  if (code === '23505' || /duplicate key/i.test(message)) return new Error('The share couldn’t be saved. Please try again.')
  return new Error(message)
}
const fail = shareError

/** PostgREST's "column not found" (PGRST204) or Postgres's 42703 for `column`. */
export function isMissingColumn(error, column) {
  return (error?.code === 'PGRST204' || error?.code === '42703') && new RegExp(`\\b${column}\\b`).test(error?.message ?? '')
}

export function createShareApi(client, { newId = newShareId } = {}) {
  const bucket = () => client.storage.from(SHARE_BUCKET)

  function publicUrl(path) {
    return bucket().getPublicUrl(path).data.publicUrl
  }

  function audioUrls(id) {
    const p = sharePaths(id)
    return { off: publicUrl(p.off), on: publicUrl(p.on) }
  }

  /**
   * @param {{ title, note, sharerName?, chain, seconds, levelDb: { off, on }, peaks?, off: Blob, on: Blob }} share
   * @param {{ onStage?: (stage: 'record'|'upload'|'finish') => void }} [opts]
   * @returns {Promise<string>} the new share's id
   */
  async function create(share, { onStage } = {}) {
    const id = newId()
    onStage?.('record')
    const row = {
      id,
      title: share.title,
      note: share.note,
      sharer_name: share.sharerName ?? '',
      chain: share.chain,
      seconds: share.seconds,
      level_off_db: Number.isFinite(share.levelDb?.off) ? share.levelDb.off : null,
      level_on_db: Number.isFinite(share.levelDb?.on) ? share.levelDb.on : null,
      ...(share.peaks ? { peaks: share.peaks } : {}),
    }
    let { error: insertError } = await client.from('shares').insert(row)
    // A database without the outline column yet (…_share_peaks.sql not
    // applied): share without it rather than fail.
    if (insertError && row.peaks && isMissingColumn(insertError, 'peaks')) {
      delete row.peaks
      ;({ error: insertError } = await client.from('shares').insert(row))
    }
    if (insertError) throw fail(insertError, 'Could not create the share')

    try {
      onStage?.('upload')
      const paths = sharePaths(id)
      for (const side of ['off', 'on']) {
        const { error } = await bucket().upload(paths[side], share[side], {
          contentType: 'audio/mpeg', cacheControl: '3600', upsert: false,
        })
        if (error) throw fail(error, 'Could not upload the audio')
      }
      onStage?.('finish')
      const { error: readyError } = await client.from('shares').update({ ready: true }).eq('id', id)
      if (readyError) throw fail(readyError, 'Could not finish the share')
      return id
    } catch (err) {
      // Leave nothing half-made behind: what was uploaded, then the row.
      await remove(id).catch(() => {})
      throw err
    }
  }

  /** A ready share by id, normalised, with its audio URLs — or null. */
  async function get(id) {
    const { data, error } = await client.rpc('get_share', { share_id: id })
    if (error) throw fail(error, 'Could not load the share')
    const row = normalizeShareRow(Array.isArray(data) ? data[0] : data)
    return row ? { ...row, audio: { ...audioUrls(row.id), peaks: row.peaks } } : null
  }

  /** The user's shares, ready or not: a half-made one still counts toward the limit, so it must be deletable. */
  async function listOwn() {
    const { data, error } = await client.from('shares')
      .select('id, title, seconds, ready, created_at')
      .order('created_at', { ascending: false })
    if (error) throw fail(error, 'Could not list your shares')
    return (data ?? []).map(r => ({ id: r.id, title: r.title, seconds: Number(r.seconds), ready: r.ready, createdAt: r.created_at }))
  }

  /**
   * Delete a share: both takes, then the row (the storage policies check the row).
   * `requireAudio`: the share was ready, so its takes exist and a remove that
   * deleted none of them failed silently (a missing storage permission returns
   * no error) — refuse rather than delete the row and leave the audio up.
   */
  async function remove(id, { requireAudio = false } = {}) {
    const p = sharePaths(id)
    const { data: removed, error: storageError } = await bucket().remove([p.off, p.on])
    if (storageError) throw fail(storageError, 'Could not delete the audio')
    if (requireAudio && Array.isArray(removed) && removed.length === 0) {
      throw new Error('The audio could not be deleted, so the share was kept. Please try again.')
    }
    const { error } = await client.from('shares').delete().eq('id', id)
    if (error) throw fail(error, 'Could not delete the share')
  }

  return { create, get, listOwn, remove, audioUrls }
}
