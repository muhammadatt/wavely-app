/**
 * Where a streamed import reads its bytes from: `{ size, read(offset, length) }`,
 * `read` resolving a Uint8Array of at most `length` bytes (fewer at the end of
 * the file). A File is read slice by slice, so only the slice is in memory.
 */

/** @param {Blob} file */
export function fileReader(file) {
  return {
    size: file.size,
    async read(offset, length) {
      const from = Math.max(0, Math.min(file.size, offset))
      const to = Math.max(from, Math.min(file.size, offset + length))
      if (to === from) return new Uint8Array(0)
      return new Uint8Array(await file.slice(from, to).arrayBuffer())
    },
  }
}

/** The same over bytes already in memory (tests). */
export function bytesReader(bytes) {
  const all = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return {
    size: all.length,
    async read(offset, length) {
      const from = Math.max(0, Math.min(all.length, offset))
      return all.subarray(from, Math.max(from, Math.min(all.length, offset + length)))
    },
  }
}

export function fourCC(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3])
}

/** A file this code cannot stream: the caller falls back to decodeAudioData. */
export class UnsupportedStreamError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnsupportedStreamError'
  }
}
