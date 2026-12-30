;; The halfband stage's two loops (dsp/oversample.js, HalfbandStage.up / .down)
;; in WebAssembly SIMD: every oversampled plugin spends its filter time here.
;;
;; ⚠ SAME ARITHMETIC AS THE JS LOOPS, IN THE SAME ORDER — change one, change
;; the other. The folded tap sum runs as TWO running sums, taps 0, 2, 4 … and
;; taps 1, 3, 5 …, added at the end (an odd count's last tap joins the first
;; sum), so a two-lane vector and the JS loop round identically.
;; test/dsp/oversample.test.js compares their bits and the committed bytes.
;;
;; Build: npm run wasm:halfband  (scripts/build-halfband-wasm.mjs → halfbandWasm.js)
;;
;; A stage is a record in memory (i32 unless noted):
;;    0 H        folded tap count      4 halfM     8 M
;;   12 upLen   16 upPos              20 evenLen  24 evenPos
;;   28 oddLen  32 oddPos             36 q (ptr)  40 upBuf  44 evenBuf  48 oddBuf
;;   56 mid (f64): the middle tap of an odd M, else 0
;; Each history is stored twice back to back (RingHistory): buf[pos + k] is
;; the sample k pushes ago.
(module
  (memory (export "mem") 1)

  ;; Σ q[j] · (a[j] + b[−j]), j < h, as two running sums.
  (func $dot (param $q i32) (param $a i32) (param $b i32) (param $h i32) (result f64)
    (local $acc v128) (local $j i32) (local $pairs i32) (local $w v128) (local $s0 f64) (local $o i32)
    (local.set $pairs (i32.and (local.get $h) (i32.const -2)))
    (block $done
      (br_if $done (i32.eqz (local.get $pairs)))
      (loop $next
        (local.set $o (i32.shl (local.get $j) (i32.const 3)))
        (local.set $w (v128.load align=8 (i32.sub (i32.sub (local.get $b) (local.get $o)) (i32.const 8))))
        (local.set $acc
          (f64x2.add (local.get $acc)
            (f64x2.mul
              (v128.load align=8 (i32.add (local.get $q) (local.get $o)))
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $a) (local.get $o)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $w) (local.get $w))))))
        (local.set $j (i32.add (local.get $j) (i32.const 2)))
        (br_if $next (i32.lt_u (local.get $j) (local.get $pairs)))))
    (local.set $s0 (f64x2.extract_lane 0 (local.get $acc)))
    (if (i32.lt_u (local.get $pairs) (local.get $h))
      (then
        (local.set $o (i32.shl (local.get $pairs) (i32.const 3)))
        (local.set $s0
          (f64.add (local.get $s0)
            (f64.mul
              (f64.load (i32.add (local.get $q) (local.get $o)))
              (f64.add
                (f64.load (i32.add (local.get $a) (local.get $o)))
                (f64.load (i32.sub (local.get $b) (local.get $o)))))))))
    (f64.add (local.get $s0) (f64x2.extract_lane 1 (local.get $acc))))

  ;; n samples at $in (f64) → 2n at $out.
  (func (export "up") (param $st i32) (param $in i32) (param $out i32) (param $n i32)
    (local $h i32) (local $halfM i32) (local $len i32) (local $pos i32) (local $q i32) (local $buf i32)
    (local $mid f64) (local $i i32) (local $x f64) (local $p i32) (local $sum f64) (local $lastOff i32)
    (local.set $h (i32.load (local.get $st)))
    (local.set $halfM (i32.load offset=4 (local.get $st)))
    (local.set $lastOff (i32.shl (i32.sub (i32.load offset=8 (local.get $st)) (i32.const 1)) (i32.const 3)))
    (local.set $len (i32.load offset=12 (local.get $st)))
    (local.set $pos (i32.load offset=16 (local.get $st)))
    (local.set $q (i32.load offset=36 (local.get $st)))
    (local.set $buf (i32.load offset=40 (local.get $st)))
    (local.set $mid (f64.load offset=56 (local.get $st)))
    (block $done
      (br_if $done (i32.eqz (local.get $n)))
      (loop $next
        (local.set $x (f64.load (local.get $in)))
        (local.set $pos
          (select (i32.sub (local.get $len) (i32.const 1)) (i32.sub (local.get $pos) (i32.const 1)) (i32.eqz (local.get $pos))))
        (local.set $p (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 3))))
        (f64.store (local.get $p) (local.get $x))
        (f64.store (i32.add (local.get $p) (i32.shl (local.get $len) (i32.const 3))) (local.get $x))
        (f64.store (local.get $out) (f64.load (i32.add (local.get $p) (i32.shl (local.get $halfM) (i32.const 3)))))
        (local.set $sum (call $dot (local.get $q) (local.get $p) (i32.add (local.get $p) (local.get $lastOff)) (local.get $h)))
        (if (f64.ne (local.get $mid) (f64.const 0))
          (then
            (local.set $sum
              (f64.add (local.get $sum)
                (f64.mul (local.get $mid) (f64.load (i32.add (local.get $p) (i32.shl (local.get $h) (i32.const 3)))))))))
        (f64.store offset=8 (local.get $out) (f64.mul (f64.const 2) (local.get $sum)))
        (local.set $in (i32.add (local.get $in) (i32.const 8)))
        (local.set $out (i32.add (local.get $out) (i32.const 16)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $next (i32.lt_u (local.get $i) (local.get $n)))))
    (i32.store offset=16 (local.get $st) (local.get $pos)))

  ;; 2n samples at $in → n at $out.
  (func (export "down") (param $st i32) (param $in i32) (param $out i32) (param $n i32)
    (local $h i32) (local $halfM i32) (local $q i32) (local $mid f64) (local $i i32) (local $lastOff i32)
    (local $eLen i32) (local $ePos i32) (local $eBuf i32) (local $oLen i32) (local $oPos i32) (local $oBuf i32)
    (local $x f64) (local $p i32) (local $ob i32) (local $acc f64)
    (local.set $h (i32.load (local.get $st)))
    (local.set $halfM (i32.load offset=4 (local.get $st)))
    (local.set $lastOff (i32.shl (i32.sub (i32.load offset=8 (local.get $st)) (i32.const 1)) (i32.const 3)))
    (local.set $eLen (i32.load offset=20 (local.get $st)))
    (local.set $ePos (i32.load offset=24 (local.get $st)))
    (local.set $oLen (i32.load offset=28 (local.get $st)))
    (local.set $oPos (i32.load offset=32 (local.get $st)))
    (local.set $q (i32.load offset=36 (local.get $st)))
    (local.set $eBuf (i32.load offset=44 (local.get $st)))
    (local.set $oBuf (i32.load offset=48 (local.get $st)))
    (local.set $mid (f64.load offset=56 (local.get $st)))
    (block $done
      (br_if $done (i32.eqz (local.get $n)))
      (loop $next
        (local.set $x (f64.load (local.get $in)))
        (local.set $ePos
          (select (i32.sub (local.get $eLen) (i32.const 1)) (i32.sub (local.get $ePos) (i32.const 1)) (i32.eqz (local.get $ePos))))
        (local.set $p (i32.add (local.get $eBuf) (i32.shl (local.get $ePos) (i32.const 3))))
        (f64.store (local.get $p) (local.get $x))
        (f64.store (i32.add (local.get $p) (i32.shl (local.get $eLen) (i32.const 3))) (local.get $x))
        (local.set $acc (f64.mul (f64.const 0.5) (f64.load (i32.add (local.get $p) (i32.shl (local.get $halfM) (i32.const 3))))))
        (local.set $x (f64.load offset=8 (local.get $in)))
        (local.set $oPos
          (select (i32.sub (local.get $oLen) (i32.const 1)) (i32.sub (local.get $oPos) (i32.const 1)) (i32.eqz (local.get $oPos))))
        (local.set $p (i32.add (local.get $oBuf) (i32.shl (local.get $oPos) (i32.const 3))))
        (f64.store (local.get $p) (local.get $x))
        (f64.store (i32.add (local.get $p) (i32.shl (local.get $oLen) (i32.const 3))) (local.get $x))
        ;; The odd taps read one push further back.
        (local.set $ob (i32.add (local.get $p) (i32.const 8)))
        (if (f64.ne (local.get $mid) (f64.const 0))
          (then
            (local.set $acc
              (f64.add (local.get $acc)
                (f64.mul (local.get $mid) (f64.load (i32.add (local.get $ob) (i32.shl (local.get $h) (i32.const 3)))))))))
        (f64.store (local.get $out)
          (f64.add (local.get $acc)
            (call $dot (local.get $q) (local.get $ob) (i32.add (local.get $ob) (local.get $lastOff)) (local.get $h))))
        (local.set $in (i32.add (local.get $in) (i32.const 16)))
        (local.set $out (i32.add (local.get $out) (i32.const 8)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $next (i32.lt_u (local.get $i) (local.get $n)))))
    (i32.store offset=24 (local.get $st) (local.get $ePos))
    (i32.store offset=32 (local.get $st) (local.get $oPos)))
)
