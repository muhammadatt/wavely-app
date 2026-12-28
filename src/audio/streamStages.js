/**
 * Building blocks for running an offline render's stages a window at a time
 * (a region too long to hold in memory; docs/disk-backed-audio-stage-2.md,
 * step 6). A stage is `{ push(channels) → channels, flush() → channels }`.
 */
const BLOCK = 128
export const emptyChannels = chans => Array.from({ length: chans }, () => new Float32Array(0))

/** A kernel with `process(inputs, outputs, n)`, fed whole 128-sample blocks from its first sample. */
export function blockStage(kernel, chans) {
  const pend = Array.from({ length: chans }, () => new Float32Array(BLOCK))
  let fill = 0
  const run = (ins, n) => {
    const outs = ins.map(() => new Float32Array(n))
    kernel.process(ins, outs, n)
    return outs
  }
  return {
    push(data) {
      const len = data[0].length
      const blocks = Math.floor((fill + len) / BLOCK)
      const out = Array.from({ length: chans }, () => new Float32Array(blocks * BLOCK))
      let at = 0
      let written = 0
      while (at < len) {
        const take = Math.min(BLOCK - fill, len - at)
        for (let c = 0; c < chans; c++) pend[c].set(data[c].subarray(at, at + take), fill)
        fill += take
        at += take
        if (fill === BLOCK) {
          const done = run(pend.map(p => p.slice()), BLOCK)
          for (let c = 0; c < chans; c++) out[c].set(done[c], written)
          written += BLOCK
          fill = 0
        }
      }
      return out
    },
    flush() {
      if (!fill) return emptyChannels(chans)
      const out = run(pend.map(p => p.slice(0, fill)), fill)
      fill = 0
      return out
    },
  }
}

/** One gain, through float32 as the offline copy's buffer is. */
export function gainStage(gainDb, chans) {
  const k = 10 ** (gainDb / 20)
  return {
    push: data => data.map((c) => {
      const q = new Float32Array(c.length)
      for (let i = 0; i < c.length; i++) q[i] = c[i] * k
      return q
    }),
    flush: () => emptyChannels(chans),
  }
}

/** `stage` with its `latency` dropped from the head and pushed out at the end, so output frame i answers input frame i. */
export function aligned(stage, latency, chans) {
  let drop = latency
  const trim = (out) => {
    if (!drop) return out
    const cut = Math.min(drop, out[0].length)
    drop -= cut
    return out.map(o => o.subarray(cut))
  }
  const join = (a, b) => a.map((x, c) => {
    const out = new Float32Array(x.length + b[c].length)
    out.set(x, 0)
    out.set(b[c], x.length)
    return out
  })
  return {
    push: data => trim(stage.push(data)),
    flush() {
      const zeros = Array.from({ length: chans }, () => new Float32Array(latency))
      return trim(join(latency ? stage.push(zeros) : emptyChannels(chans), stage.flush()))
    },
  }
}

