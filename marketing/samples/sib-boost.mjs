// sib-boost.mjs IN.f32 OUT.f32 BOOST_DB — mono float32 at 44.1 kHz.
// Lifts the band above ~4.5 kHz only while it dominates (S / SH), so vowels,
// breaths and the rest of the voice pass untouched: out = x + (g − 1)·mask·HF.
import fs from 'fs'
const [, , inp, outp, boostArg] = process.argv
const sr = 44100, boostDb = Number(boostArg ?? 8)
const b = fs.readFileSync(inp); const x = new Float32Array(b.buffer, b.byteOffset, b.length / 4)
function hp(sig, fc) { // 2nd-order Butterworth high-pass (RBJ)
  const w = 2 * Math.PI * fc / sr, c = Math.cos(w), al = Math.sin(w) / Math.SQRT2
  const a0 = 1 + al, b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = b0, a1 = -2 * c / a0, a2 = (1 - al) / a0
  const y = new Float32Array(sig.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < sig.length; i++) { const v = b0 * sig[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = sig[i]; y2 = y1; y1 = v; y[i] = v }
  return y
}
const hf = hp(hp(x, 4500), 4500)
// Energy followers (5 ms), then the share of energy above 4.5 kHz.
const k = Math.exp(-1 / (0.005 * sr)); let eh = 0, ea = 0
const ratio = new Float32Array(x.length)
for (let i = 0; i < x.length; i++) { eh = k * eh + (1 - k) * hf[i] * hf[i]; ea = k * ea + (1 - k) * x[i] * x[i]; ratio[i] = ea > 1e-9 ? eh / ea : 0 }
// Mask: 0 below a 0.3 share, 1 above 0.55; 2 ms attack, 40 ms release.
const at = Math.exp(-1 / (0.002 * sr)), rl = Math.exp(-1 / (0.04 * sr)); let m = 0, active = 0
const g = Math.pow(10, boostDb / 20) - 1, y = new Float32Array(x.length)
for (let i = 0; i < x.length; i++) {
  const t = Math.min(1, Math.max(0, (ratio[i] - 0.3) / 0.25))
  m = t > m ? at * m + (1 - at) * t : rl * m + (1 - rl) * t
  if (m > 0.5) active++
  y[i] = x[i] + g * m * hf[i]
}
fs.writeFileSync(outp, Buffer.from(y.buffer))
console.log(`boost ${boostDb} dB, active ${(100 * active / x.length).toFixed(1)} % of the clip`)
