;; Online WPE — the recursive least-squares update of ONE bin (dsp/wpeOnline.js),
;; two doubles (one complex number) per SIMD lane pair.
;;
;; THE SAME ARITHMETIC AS THE JS LOOP in wpeOnline.js (`updateBin`), operation for
;; operation and in the same order, so the two give the same bits: f64x2 add and
;; mul are IEEE, there is no fused multiply-add in either. test/dsp/wpe.test.js
;; runs both on the same frames and compares them exactly; it also assembles
;; this file and compares it with the bytes in wpeUpdateWasm.js.
;;
;; Build: npm run wasm:wpe   (scripts/build-wpe-wasm.mjs → wpeUpdateWasm.js)
;;
;; Pointers into the imported memory, all complex values interleaved [re, im]:
;;   w   K values   the regressor
;;   ws  K values   the regressor "turned": [-im, re]
;;   pw  K values   scratch, P·w on exit
;;   p   K(K+1)/2   the bin's P, upper triangle packed row by row
;;   g   K values   the bin's filter
;; Returns 1 when a diagonal of P is no longer positive (the caller resets the bin).
(module
  (import "env" "mem" (memory 1))
  ;; update(K, w, ws, pw, p, g, zRe, zIm, alpha, floor, pmaxK, inv) -> i32 bad
  (func (export "update") (param $K i32) (param $w i32) (param $ws i32) (param $pw i32) (param $p i32) (param $g i32)
        (param $zr f64) (param $zi f64) (param $alpha f64) (param $floor f64) (param $pmaxK f64) (param $inv f64) (result i32)
    (local $i i32) (local $j i32) (local $o i32) (local $K16 i32)
    (local $acc v128) (local $a v128) (local $wi v128) (local $wis v128) (local $t v128)
    (local $diag f64) (local $d f64) (local $den f64) (local $lam f64) (local $s f64) (local $scale f64)
    (local $k v128) (local $kc v128) (local $sv v128) (local $bad i32) (local $vd f64) (local $b v128) (local $z v128) (local $zs v128)
    (local.set $K16 (i32.shl (local.get $K) (i32.const 4)))
    ;; pw = 0
    (local.set $i (i32.const 0))
    (loop $z0
      (v128.store (i32.add (local.get $pw) (local.get $i)) (v128.const f64x2 0 0))
      (br_if $z0 (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $K16))))
    (local.set $o (local.get $p))
    (local.set $i (i32.const 0))
    (loop $rows
      (local.set $wi (v128.load (i32.add (local.get $w) (local.get $i))))
      (local.set $wis (v128.load (i32.add (local.get $ws) (local.get $i))))
      (local.set $d (f64.load (local.get $o)))
      (local.set $diag (f64.add (local.get $diag) (local.get $d)))
      (local.set $acc (f64x2.add (v128.load (i32.add (local.get $pw) (local.get $i))) (f64x2.mul (f64x2.splat (local.get $d)) (local.get $wi))))
      (local.set $o (i32.add (local.get $o) (i32.const 16)))
      (local.set $j (i32.add (local.get $i) (i32.const 16)))
      (block $done
        (br_if $done (i32.ge_u (local.get $j) (local.get $K16)))
        (loop $cols
          (local.set $a (v128.load (local.get $o)))
          ;; acc += ar*[wjr,wji] + ai*[-wji,wjr]
          (local.set $acc (f64x2.add (local.get $acc)
            (f64x2.add (f64x2.mul (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $a) (local.get $a)) (v128.load (i32.add (local.get $w) (local.get $j))))
                       (f64x2.mul (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $a) (local.get $a)) (v128.load (i32.add (local.get $ws) (local.get $j)))))))
          ;; pw_j += ar*[wir,wii] - ai*[-wii,wir]   (= conj(a)*w_i)
          (v128.store (i32.add (local.get $pw) (local.get $j))
            (f64x2.add (v128.load (i32.add (local.get $pw) (local.get $j)))
              (f64x2.sub (f64x2.mul (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $a) (local.get $a)) (local.get $wi))
                         (f64x2.mul (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $a) (local.get $a)) (local.get $wis)))))
          (local.set $o (i32.add (local.get $o) (i32.const 16)))
          (br_if $cols (i32.lt_u (local.tee $j (i32.add (local.get $j) (i32.const 16))) (local.get $K16)))))
      (v128.store (i32.add (local.get $pw) (local.get $i)) (local.get $acc))
      (br_if $rows (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $K16))))
    ;; den = sum Re(conj(w_i) pw_i)
    (local.set $i (i32.const 0))
    (loop $dn
      (local.set $t (f64x2.mul (v128.load (i32.add (local.get $w) (local.get $i))) (v128.load (i32.add (local.get $pw) (local.get $i)))))
      (local.set $den (f64.add (local.get $den) (f64.add (f64x2.extract_lane 0 (local.get $t)) (f64x2.extract_lane 1 (local.get $t)))))
      (br_if $dn (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $K16))))
    (local.set $lam (f64.max (f64.add (f64.mul (local.get $zr) (local.get $zr)) (f64.mul (local.get $zi) (local.get $zi))) (local.get $floor)))
    (local.set $den (f64.add (local.get $den) (f64.mul (local.get $alpha) (local.get $lam))))
    (local.set $s (f64.div (f64.const 1) (local.get $den)))
    (local.set $scale (select (f64.const 1) (local.get $inv) (f64.gt (local.get $diag) (local.get $pmaxK))))
    (local.set $sv (f64x2.splat (local.get $scale)))
    (local.set $z (f64x2.replace_lane 1 (f64x2.splat (local.get $zr)) (f64.neg (local.get $zi))))   ;; [zr, -zi]
    (local.set $zs (f64x2.replace_lane 1 (f64x2.splat (local.get $zi)) (local.get $zr)))            ;; [zi, zr]
    (local.set $o (local.get $p))
    (local.set $i (i32.const 0))
    (loop $urows
      (local.set $k (f64x2.mul (v128.load (i32.add (local.get $pw) (local.get $i))) (f64x2.splat (local.get $s))))  ;; [kr, ki]
      (local.set $t (f64x2.mul (local.get $k) (v128.load (i32.add (local.get $pw) (local.get $i)))))
      (local.set $vd (f64.mul (f64.sub (f64.load (local.get $o)) (f64.add (f64x2.extract_lane 0 (local.get $t)) (f64x2.extract_lane 1 (local.get $t)))) (local.get $scale)))
      (f64.store (local.get $o) (local.get $vd))
      (f64.store (i32.add (local.get $o) (i32.const 8)) (f64.const 0))
      (if (i32.eqz (f64.gt (local.get $vd) (f64.const 0))) (then (local.set $bad (i32.const 1))))
      (local.set $o (i32.add (local.get $o) (i32.const 16)))
      ;; kc = [ki, -kr]
      (local.set $kc (f64x2.replace_lane 1 (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $k) (local.get $k)) (f64.neg (f64x2.extract_lane 0 (local.get $k)))))
      (local.set $j (i32.add (local.get $i) (i32.const 16)))
      (block $udone
        (br_if $udone (i32.ge_u (local.get $j) (local.get $K16)))
        (loop $ucols
          (local.set $b (v128.load (i32.add (local.get $pw) (local.get $j))))
          ;; re: kr*br + ki*bi ; im: ki*br - kr*bi   = br*[kr,ki] + bi*[ki,-kr]
          (v128.store (local.get $o)
            (f64x2.mul (f64x2.sub (v128.load (local.get $o))
              (f64x2.add (f64x2.mul (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $b) (local.get $b)) (local.get $k))
                         (f64x2.mul (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $b) (local.get $b)) (local.get $kc))))
              (local.get $sv)))
          (local.set $o (i32.add (local.get $o) (i32.const 16)))
          (br_if $ucols (i32.lt_u (local.tee $j (i32.add (local.get $j) (i32.const 16))) (local.get $K16)))))
      ;; g_i += [kr*zr + ki*zi, ki*zr - kr*zi] = kr*[zr,-zi] + ki*[zi,zr]
      (v128.store (i32.add (local.get $g) (local.get $i))
        (f64x2.add (v128.load (i32.add (local.get $g) (local.get $i)))
          (f64x2.add (f64x2.mul (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $k) (local.get $k)) (local.get $z))
                     (f64x2.mul (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $k) (local.get $k)) (local.get $zs)))))
      (br_if $urows (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $K16))))
    (local.get $bad)))
