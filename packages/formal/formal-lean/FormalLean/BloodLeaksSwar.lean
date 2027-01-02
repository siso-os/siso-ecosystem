/-
  Kernel-checked Lean 4.16 formal soundness proofs for Blood's SWAR & nibble-sieve leak scanner:
    `packages/blood-next/leaks-simd/scan.blood:27-68, 141-216` (deleted since; read it at commit e32d695)

  Universally proves (for ALL 8-bit bytes, ALL 32-bit masks, and ALL 64-bit masks):
    1. Exact SWAR `lowest_full` (`(x - 0x01010101) & ~x & 0x80808080` where `x = ~m`) soundness
       and completeness for BOTH 32-bit (`scan.blood:195`) AND 64-bit masks (`lowestFull64`):
         - `lowestFull m = 0 ↔` no byte of `m` is `0xFF`
         - If byte `k` is the least all-ones byte of `m`, all bytes `< k` of `lowestFull m` are `0x00`
           and byte `k` of `lowestFull m` is `0x80` (bit `8*k + 7` is the lowest set bit!).
    2. Pigeonhole soundness of `next_encoded` (`scan.blood:206-211`):
       ANY contiguous 16-bit run of set bits in a 32-bit OR 64-bit mask covers at least one aligned
       `0xFF` byte, so `lowestFull ≠ 0` — zero missed base64 runs!
    3. Case-insensitive ASCII nibble-sieve soundness (`low`, `sieve_with`, `table_of`, 6-table AND
       in `words_in`, `scan.blood:27, 45-68, 141-167`):
       ANY input triple `(d0, d1, d2)` whose lowercased bytes match a registered 3-byte gram
       `(c0, c1, c2)` in bucket `b < 8` has bit `b` set in the 6-table AND — zero missed matches!
    4. Candidate-mask extraction soundness (`mask &= mask - 1` for ALL 64-bit masks `m : BitVec 64`):
       Clearing the lowest set bit clears ONLY the least set bit and preserves every other bit —
       zero skipped candidates!

  Pure kernel-checked proofs: ZERO `sorry`, ZERO `axiom`, ZERO `Lean.ofReduceBool`.
-/

namespace FormalLean.BloodLeaksSwar

/-! ### Bit-vector helpers (pure Lean 4.16 core) -/

private def bvOfFn : {n : Nat} → (Fin n → Bool) → BitVec n
  | 0, _     => 0#0
  | n + 1, f => BitVec.cons (f ⟨n, Nat.lt_succ_self n⟩)
      (bvOfFn (fun i : Fin n => f ⟨i.val, Nat.lt_succ_of_lt i.isLt⟩))

private theorem bvOfFn_getElem : ∀ {n : Nat} (f : Fin n → Bool) (j : Nat) (hj : j < n),
    (bvOfFn f)[j] = f ⟨j, hj⟩
  | 0, _, _, hj => absurd hj (Nat.not_lt_zero _)
  | n + 1, f, j, hj => by
    unfold bvOfFn
    rw [BitVec.getElem_cons]
    by_cases hjn : j = n
    · subst hjn; simp
    · have hjlt : j < n := by omega
      simp only [hjn, ↓reduceIte, BitVec.getLsbD_eq_getElem hjlt]
      exact bvOfFn_getElem (fun i : Fin n => f ⟨i.val, Nat.lt_succ_of_lt i.isLt⟩) j hjlt

private theorem bvEqOfGetElem {n : Nat} {x y : BitVec n}
    (h : ∀ (j : Nat) (hj : j < n), x[j] = y[j]) : x = y := by
  apply BitVec.eq_of_getLsbD_eq
  intro j hj
  rw [BitVec.getLsbD_eq_getElem hj, BitVec.getLsbD_eq_getElem hj]
  exact h j hj

private theorem nat_and_pow_sub_one (x k : Nat) : x &&& (2 ^ k - 1) = x % 2 ^ k := by
  apply Nat.eq_of_testBit_eq
  intro i
  rw [Nat.testBit_and, Nat.testBit_mod_two_pow]
  have hmask : (2 ^ k - 1).testBit i = decide (i < k) := by
    exact Nat.testBit_two_pow_sub_one k i
  rw [hmask, Bool.and_comm]

private theorem testBit_eq_div_mod (n k : Nat) :
    n.testBit k = decide ((n / 2 ^ k) % 2 = 1) := by
  unfold Nat.testBit
  rw [Nat.shiftRight_eq_div_pow, Nat.and_comm]
  have h1 : (n / 2 ^ k) &&& 1 = (n / 2 ^ k) % 2 := by
    have hpow := nat_and_pow_sub_one (n / 2 ^ k) 1
    simpa only [Nat.pow_one] using hpow
  rw [h1]
  have hlt : (n / 2 ^ k) % 2 < 2 := Nat.mod_lt _ (by decide)
  cases hmod : (n / 2 ^ k) % 2 with
  | zero => simp
  | succ m =>
    have hm : m = 0 := by omega
    subst hm
    simp

/-! ### Part 1: SWAR `lowest_full` over arbitrary `k` bytes, instantiated to 32-bit and 64-bit -/

/-- Byte-repeated `0x01` constant of `k` bytes: `k = 4 ↦ 0x01010101`, `k = 8 ↦ 0x0101010101010101`. -/
def onesConst : Nat → Nat
  | 0     => 0
  | k + 1 => 1 + 256 * onesConst k

/-- Byte-repeated `0x80` constant of `k` bytes: `k = 4 ↦ 0x80808080`, `k = 8 ↦ 0x8080808080808080`. -/
def hiConst : Nat → Nat
  | 0     => 0
  | k + 1 => 0x80 + 256 * hiConst k

/-- Exact `lowest_full` from `scan.blood:193-197` on 32-bit masks. -/
def lowestFull32 (m : BitVec 32) : BitVec 32 :=
  let x := ~~~m
  (x - 0x01010101#32) &&& ~~~x &&& 0x80808080#32

/-- 64-bit SWAR generalization of `lowest_full` for 64-bit candidate masks. -/
def lowestFull64 (m : BitVec 64) : BitVec 64 :=
  let x := ~~~m
  (x - 0x0101010101010101#64) &&& ~~~x &&& 0x8080808080808080#64

/-- Generic `k`-byte SWAR `lowest_full` over `BitVec (8 * k)`. -/
def lowestFullN (k : Nat) (m : BitVec (8 * k)) : BitVec (8 * k) :=
  let x := ~~~m
  (x - BitVec.ofNat (8 * k) (onesConst k)) &&& ~~~x &&& BitVec.ofNat (8 * k) (hiConst k)

/-- Extract byte `j` of a bit-vector as a `BitVec 8`. -/
def byteAt (w : Nat) (m : BitVec w) (j : Nat) : BitVec 8 :=
  BitVec.ofNat 8 ((m.toNat / 2 ^ (8 * j)) % 256)

theorem lowestFull32_eq_N (m : BitVec 32) : lowestFull32 m = lowestFullN 4 m := rfl

theorem lowestFull64_eq_N (m : BitVec 64) : lowestFull64 m = lowestFullN 8 m := rfl

private theorem onesConst_lt (k : Nat) : onesConst k < 2 ^ (8 * k) := by
  induction k with
  | zero => decide
  | succ k ih =>
    simp only [onesConst]
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    omega

private theorem hiConst_lt (k : Nat) : hiConst k < 2 ^ (8 * k) := by
  induction k with
  | zero => decide
  | succ k ih =>
    simp only [hiConst]
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    omega

/-- Bit 7 of a byte `v : BitVec 8` is `decide (128 ≤ v.toNat)`. -/
private theorem bit7_iff_ge_128 (v : BitVec 8) : v[7] = decide (128 ≤ v.toNat) := by
  rw [BitVec.getElem_eq_testBit_toNat, testBit_eq_div_mod]
  have hlt := v.isLt
  have hpow : (2 ^ 7 : Nat) = 128 := by decide
  rw [hpow]
  by_cases h : 128 ≤ v.toNat
  · have hdiv : v.toNat / 128 = 1 := by omega
    simp [h, hdiv]
  · have hdiv : v.toNat / 128 = 0 := by omega
    simp [h, hdiv]

/-- Masking any byte `v : BitVec 8` with `0x80#8` returns `0x80#8` if `v[7]` else `0#8`. -/
private theorem and_0x80_eq (v : BitVec 8) : v &&& 0x80#8 = if v[7] then 0x80#8 else 0#8 := by
  apply bvEqOfGetElem
  intro i hi
  rw [BitVec.getElem_and]
  have h80 : (0x80#8)[i] = decide (i = 7) := by
    have : ∀ k : Fin 8, (0x80#8)[k.val] = decide (k.val = 7) := by decide
    exact this ⟨i, hi⟩
  rw [h80]
  by_cases h7 : i = 7
  · subst h7
    cases hv : v[7] <;> simp [hv, h80, BitVec.getElem_zero]
  · have hfalse : decide (i = 7) = false := decide_eq_false h7
    rw [hfalse, Bool.and_false]
    cases hv : v[7]
    · simp [BitVec.getElem_zero]
    · simp [h80, hfalse]

/-- Single-byte SWAR identity: `((b - 1) &&& ~b &&& 0x80)` is `0x80` iff `b = 0`, else `0`. -/
private theorem single_byte_swar (b : BitVec 8) :
    ((b - 1#8) &&& ~~~b &&& 0x80#8) = if b == 0#8 then 0x80#8 else 0#8 := by
  rw [and_0x80_eq, BitVec.getElem_and, BitVec.getElem_not, bit7_iff_ge_128, bit7_iff_ge_128]
  have hlt := b.isLt
  have hsub : (b - 1#8).toNat = if b.toNat = 0 then 255 else b.toNat - 1 := by
    rw [BitVec.toNat_sub]
    simp only [BitVec.toNat_ofNat]
    split <;> omega
  by_cases h0 : b.toNat = 0
  · have hbeq : (b == 0#8) = true := by
      rw [beq_iff_eq]
      apply BitVec.eq_of_toNat_eq
      simpa using h0
    rw [hbeq, if_pos rfl, hsub, if_pos h0]
    simp [h0]
  · have hbeq : (b == 0#8) = false := by
      apply beq_false_of_ne
      intro heq
      have := congrArg BitVec.toNat heq
      simp at this
      exact h0 this
    rw [hsub, if_neg h0, hbeq]
    by_cases h128 : 128 ≤ b.toNat
    · simp [h128]
    · have hlt128 : ¬(128 ≤ b.toNat - 1) := by omega
      simp [h128, hlt128]

/-- Arithmetic helper: `(a &&& b)` in `Nat` splits cleanly at byte 0 (`% 256` and `/ 256`). -/
private theorem nat_land_mod_256 (a b : Nat) : (a &&& b) % 256 = (a % 256) &&& (b % 256) := by
  apply Nat.eq_of_testBit_eq
  intro i
  change ((a &&& b) % 2 ^ 8).testBit i = ((a % 2 ^ 8) &&& (b % 2 ^ 8)).testBit i
  rw [Nat.testBit_mod_two_pow, Nat.testBit_and, Nat.testBit_and,
      Nat.testBit_mod_two_pow, Nat.testBit_mod_two_pow]
  cases decide (i < 8) <;> simp

private theorem nat_land_div_256 (a b : Nat) : (a &&& b) / 256 = (a / 256) &&& (b / 256) := by
  apply Nat.eq_of_testBit_eq
  intro i
  have h256 : (256 : Nat) = 2 ^ 8 := by decide
  rw [h256, ← Nat.shiftRight_eq_div_pow, ← Nat.shiftRight_eq_div_pow, ← Nat.shiftRight_eq_div_pow]
  rw [Nat.testBit_shiftRight, Nat.testBit_and, Nat.testBit_and,
      Nat.testBit_shiftRight, Nat.testBit_shiftRight]

/-- Low byte and high `k` bytes of `~~~m` for `m : BitVec (8 * (k + 1))`. -/
private theorem not_split_mod (k : Nat) (m : BitVec (8 * (k + 1))) :
    (~~~m).toNat % 256 = 255 - m.toNat % 256 := by
  rw [BitVec.toNat_not]
  have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
    rw [Nat.mul_add, Nat.pow_add]; omega
  have hlt := m.isLt
  omega

private theorem not_split_div (k : Nat) (m : BitVec (8 * (k + 1))) :
    (~~~m).toNat / 256 = 2 ^ (8 * k) - 1 - m.toNat / 256 := by
  rw [BitVec.toNat_not]
  have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
    rw [Nat.mul_add, Nat.pow_add]; omega
  have hlt := m.isLt
  omega

/-- Helper: extracting byte 0 of `lowestFullN (k + 1) m`. -/
private theorem lowestFullN_byte0 (k : Nat) (m : BitVec (8 * (k + 1))) :
    byteAt (8 * (k + 1)) (lowestFullN (k + 1) m) 0 =
    if byteAt (8 * (k + 1)) m 0 == 0xFF#8 then 0x80#8 else 0#8 := by
  have hsub_mod : ((~~~m - BitVec.ofNat (8 * (k + 1)) (onesConst (k + 1))).toNat) % 256 =
      ((BitVec.ofNat 8 ((~~~m).toNat % 256)) - 1#8).toNat := by
    rw [BitVec.toNat_sub, BitVec.toNat_sub, BitVec.toNat_ofNat, BitVec.toNat_ofNat,
        Nat.mod_eq_of_lt (onesConst_lt (k + 1))]
    simp only [onesConst, BitVec.toNat_ofNat]
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    have hlt := (~~~m).isLt
    have hoc := onesConst_lt k
    have h256 : (2 ^ 8 : Nat) = 256 := by decide
    rw [h256]
    have h1 : (2 ^ (8 * (k + 1)) - (1 + 256 * onesConst k) + (~~~m).toNat) % 2 ^ (8 * (k + 1)) % 256 =
        (256 * 2 ^ (8 * k) - (1 + 256 * onesConst k) + (~~~m).toNat) % 256 := by
      rw [hpow]
      exact Nat.mod_mod_of_dvd _ (Nat.dvd_mul_right 256 _)
    rw [h1]
    omega
  have hnot_x : ~~~(~~~m) = m := BitVec.not_not
  have hbyte : byteAt (8 * (k + 1)) (lowestFullN (k + 1) m) 0 =
      ((BitVec.ofNat 8 ((~~~m).toNat % 256) - 1#8) &&& ~~~(BitVec.ofNat 8 ((~~~m).toNat % 256)) &&& 0x80#8) := by
    apply BitVec.eq_of_toNat_eq
    unfold byteAt lowestFullN
    simp only [Nat.mul_zero, Nat.pow_zero, Nat.div_one, hnot_x,
      BitVec.toNat_ofNat, BitVec.toNat_and, Nat.mod_eq_of_lt (hiConst_lt (k + 1))]
    have h256 : (2 ^ 8 : Nat) = 256 := by decide
    rw [h256, Nat.mod_mod, nat_land_mod_256, nat_land_mod_256, hsub_mod]
    have hhi : hiConst (k + 1) % 256 = 0x80 := by
      simp only [hiConst]; omega
    have hnotb : (~~~(BitVec.ofNat 8 ((~~~m).toNat % 256))).toNat = m.toNat % 256 := by
      rw [BitVec.toNat_not, BitVec.toNat_ofNat]
      have hxm := not_split_mod k m
      have : (2 ^ 8 : Nat) = 256 := by decide
      omega
    rw [hhi, hnotb]
  rw [hbyte, single_byte_swar]
  have hcond : (BitVec.ofNat 8 ((~~~m).toNat % 256) == 0#8) = (byteAt (8 * (k + 1)) m 0 == 0xFF#8) := by
    have hxm := not_split_mod k m
    apply Bool.eq_iff_iff.mpr
    unfold byteAt
    simp only [Nat.mul_zero, Nat.pow_zero, Nat.div_one, beq_iff_eq]
    constructor <;> intro h
    · have h1 := congrArg BitVec.toNat h
      simp only [BitVec.toNat_ofNat] at h1
      apply BitVec.eq_of_toNat_eq
      simp only [BitVec.toNat_ofNat]
      omega
    · have h1 := congrArg BitVec.toNat h
      simp only [BitVec.toNat_ofNat] at h1
      apply BitVec.eq_of_toNat_eq
      simp only [BitVec.toNat_ofNat]
      omega
  rw [hcond]

/-- Helper: when byte 0 of `m` is NOT `0xFF`, subtracting `onesConst (k+1)` from `~~~m` has NO borrow
    out of byte 0, so the upper `k` bytes of `lowestFullN (k+1) m` equal `lowestFullN k (m >>> 8)`. -/
private theorem lowestFullN_div256_of_byte0_ne_ff (k : Nat) (m : BitVec (8 * (k + 1)))
    (h0 : byteAt (8 * (k + 1)) m 0 ≠ 0xFF#8) :
    (lowestFullN (k + 1) m).toNat / 256 =
    (lowestFullN k (BitVec.ofNat (8 * k) (m.toNat / 256))).toNat := by
  have hm0_lt : m.toNat % 256 < 255 := by
    cases Nat.lt_or_ge (m.toNat % 256) 255 with
    | inl hlt => exact hlt
    | inr hge =>
      exfalso
      apply h0
      apply BitVec.eq_of_toNat_eq
      unfold byteAt
      simp only [Nat.mul_zero, Nat.pow_zero, Nat.div_one, BitVec.toNat_ofNat]
      have : m.toNat % 256 < 256 := Nat.mod_lt _ (by decide)
      omega
  have hx0_pos : 0 < (~~~m).toNat % 256 := by
    have hxm := not_split_mod k m
    omega
  let mHi : BitVec (8 * k) := BitVec.ofNat (8 * k) (m.toNat / 256)
  have hmHi_toNat : mHi.toNat = m.toNat / 256 := by
    simp only [mHi, BitVec.toNat_ofNat]
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    have hlt := m.isLt
    exact Nat.mod_eq_of_lt (by omega)
  have hxHi_toNat : (~~~mHi).toNat = (~~~m).toNat / 256 := by
    rw [BitVec.toNat_not, hmHi_toNat, not_split_div k m]
  have hsub_div : (~~~m - BitVec.ofNat (8 * (k + 1)) (onesConst (k + 1))).toNat / 256 =
      (~~~mHi - BitVec.ofNat (8 * k) (onesConst k)).toNat := by
    rw [BitVec.toNat_sub, BitVec.toNat_sub, BitVec.toNat_ofNat, BitVec.toNat_ofNat,
        Nat.mod_eq_of_lt (onesConst_lt (k + 1)), Nat.mod_eq_of_lt (onesConst_lt k), hxHi_toNat]
    simp only [onesConst]
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    have hlt := (~~~m).isLt
    have hoc := onesConst_lt k
    by_cases hcmp : onesConst k ≤ (~~~m).toNat / 256
    · have h2 : (2 ^ (8 * (k + 1)) - (1 + 256 * onesConst k) + (~~~m).toNat) % 2 ^ (8 * (k + 1)) =
          (~~~m).toNat - (1 + 256 * onesConst k) := by
        have heq : 2 ^ (8 * (k + 1)) - (1 + 256 * onesConst k) + (~~~m).toNat =
            2 ^ (8 * (k + 1)) + ((~~~m).toNat - (1 + 256 * onesConst k)) := by
          rw [hpow] at hlt ⊢; omega
        rw [heq, Nat.add_mod_left]
        exact Nat.mod_eq_of_lt (by rw [hpow] at hlt ⊢; omega)
      have h3 : (2 ^ (8 * k) - onesConst k + (~~~m).toNat / 256) % 2 ^ (8 * k) =
          (~~~m).toNat / 256 - onesConst k := by
        have heq : 2 ^ (8 * k) - onesConst k + (~~~m).toNat / 256 =
            2 ^ (8 * k) + ((~~~m).toNat / 256 - onesConst k) := by omega
        rw [heq, Nat.add_mod_left]
        exact Nat.mod_eq_of_lt (by rw [hpow] at hlt; omega)
      rw [h2, h3]
      omega
    · have h2 : (2 ^ (8 * (k + 1)) - (1 + 256 * onesConst k) + (~~~m).toNat) % 2 ^ (8 * (k + 1)) =
          2 ^ (8 * (k + 1)) - (1 + 256 * onesConst k) + (~~~m).toNat := by
        exact Nat.mod_eq_of_lt (by rw [hpow] at hlt ⊢; omega)
      have h3 : (2 ^ (8 * k) - onesConst k + (~~~m).toNat / 256) % 2 ^ (8 * k) =
          2 ^ (8 * k) - onesConst k + (~~~m).toNat / 256 := by
        exact Nat.mod_eq_of_lt (by rw [hpow] at hlt; omega)
      rw [h2, h3, hpow]
      omega
  unfold lowestFullN
  have hnn1 : ~~~(~~~m) = m := BitVec.not_not
  have hnn2 : ~~~(~~~mHi) = mHi := BitVec.not_not
  dsimp only [mHi] at hnn2 hmHi_toNat hsub_div
  simp only [hnn1, hnn2, BitVec.toNat_and, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt (hiConst_lt (k + 1)), Nat.mod_eq_of_lt (hiConst_lt k)]
  rw [nat_land_div_256, nat_land_div_256]
  have hhi_div : hiConst (k + 1) / 256 = hiConst k := by
    simp only [hiConst]; omega
  rw [hhi_div]
  have hdiv_lt : m.toNat / 256 < 2 ^ (8 * k) := by
    have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
      rw [Nat.mul_add, Nat.pow_add]; omega
    have hlt := m.isLt
    omega
  rw [Nat.mod_eq_of_lt hdiv_lt]
  exact congrArg (fun t => (t &&& (m.toNat / 256)) &&& hiConst k) hsub_div

/-- Byte indexing shift helper: byte `j + 1` of `v` equals byte `j` of `v / 256`. -/
private theorem byteAt_succ_eq (k : Nat) (m : BitVec (8 * (k + 1))) (j : Nat) :
    byteAt (8 * (k + 1)) m (j + 1) = byteAt (8 * k) (BitVec.ofNat (8 * k) (m.toNat / 256)) j := by
  unfold byteAt
  have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
    rw [Nat.mul_add, Nat.pow_add]; omega
  have hlt := m.isLt
  have hmod : (BitVec.ofNat (8 * k) (m.toNat / 256)).toNat = m.toNat / 256 := by
    simp only [BitVec.toNat_ofNat]
    exact Nat.mod_eq_of_lt (by omega)
  rw [hmod, Nat.div_div_eq_div_mul]
  have hp : 2 ^ (8 * (j + 1)) = 256 * 2 ^ (8 * j) := by
    rw [Nat.mul_add, Nat.pow_add]; omega
  rw [hp]

/--
  Master inductive SWAR theorem for ANY `k`-byte word (`k = 4` is 32-bit, `k = 8` is 64-bit):
  1. `lowestFullN k m = 0 ↔ ∀ j < k, byteAt (8 * k) m j ≠ 0xFF#8`
  2. If `j < k` is the LEAST byte with `byteAt (8 * k) m j = 0xFF#8`, then:
       - `∀ i < j, byteAt (8 * k) (lowestFullN k m) i = 0#8`
       - `byteAt (8 * k) (lowestFullN k m) j = 0x80#8`
-/
theorem lowestFullN_spec (k : Nat) (m : BitVec (8 * k)) :
    (lowestFullN k m = 0#(8 * k) ↔ ∀ j, j < k → byteAt (8 * k) m j ≠ 0xFF#8) ∧
    (∀ j, j < k → byteAt (8 * k) m j = 0xFF#8 →
      (∀ i, i < j → byteAt (8 * k) m i ≠ 0xFF#8) →
      (∀ i, i < j → byteAt (8 * k) (lowestFullN k m) i = 0#8) ∧
      byteAt (8 * k) (lowestFullN k m) j = 0x80#8) := by
  induction k with
  | zero =>
    constructor
    · constructor
      · intro _ j hj; omega
      · intro _; apply BitVec.eq_of_toNat_eq; simp [lowestFullN, onesConst, hiConst]
    · intro j hj; omega
  | succ k ih =>
    let mHi : BitVec (8 * k) := BitVec.ofNat (8 * k) (m.toNat / 256)
    have hih := ih mHi
    have hbyte0 := lowestFullN_byte0 k m
    constructor
    · constructor
      · intro hzero j hj
        have hb0_zero : byteAt (8 * (k + 1)) (lowestFullN (k + 1) m) 0 = 0#8 := by
          rw [hzero]; unfold byteAt; simp
        have hm0_ne : byteAt (8 * (k + 1)) m 0 ≠ 0xFF#8 := by
          intro heq
          rw [heq] at hbyte0
          simp only [beq_self_eq_true, ↓reduceIte] at hbyte0
          rw [hb0_zero] at hbyte0
          exact absurd hbyte0 (by decide)
        cases j with
        | zero => exact hm0_ne
        | succ j' =>
          have hdiv := lowestFullN_div256_of_byte0_ne_ff k m hm0_ne
          rw [hzero] at hdiv
          have hhi_zero : lowestFullN k mHi = 0#(8 * k) := by
            apply BitVec.eq_of_toNat_eq
            have hdiv' : (0#(8 * (k + 1))).toNat / 256 = (lowestFullN k mHi).toNat := hdiv
            simp only [BitVec.toNat_ofNat, Nat.zero_mod, Nat.zero_div] at hdiv' ⊢
            omega
          rw [byteAt_succ_eq]
          exact hih.1.mp hhi_zero j' (by omega)
      · intro hall
        have hm0_ne : byteAt (8 * (k + 1)) m 0 ≠ 0xFF#8 := hall 0 (by omega)
        have hdiv := lowestFullN_div256_of_byte0_ne_ff k m hm0_ne
        have hhi_all : ∀ j', j' < k → byteAt (8 * k) mHi j' ≠ 0xFF#8 := by
          intro j' hj'
          rw [← byteAt_succ_eq]
          exact hall (j' + 1) (by omega)
        have hhi_zero : lowestFullN k mHi = 0#(8 * k) := hih.1.mpr hhi_all
        have hbmod : (lowestFullN (k + 1) m).toNat % 256 = 0 := by
          have hne_beq : (byteAt (8 * (k + 1)) m 0 == 0xFF#8) = false := beq_false_of_ne hm0_ne
          rw [hne_beq] at hbyte0
          simp only [Bool.false_eq_true, ↓reduceIte] at hbyte0
          have h1 := congrArg BitVec.toNat hbyte0
          unfold byteAt at h1
          simp only [Nat.mul_zero, Nat.pow_zero, Nat.div_one, BitVec.toNat_ofNat, Nat.zero_mod] at h1
          have : (lowestFullN (k + 1) m).toNat % 256 < 256 := Nat.mod_lt _ (by decide)
          omega
        have hbdiv : (lowestFullN (k + 1) m).toNat / 256 = 0 := by
          rw [hdiv, hhi_zero]; simp
        apply BitVec.eq_of_toNat_eq
        simp only [BitVec.toNat_ofNat, Nat.zero_mod]
        omega
    · intro j hj hff hleast
      cases j with
      | zero =>
        refine ⟨fun i hi => by omega, ?_⟩
        rw [hbyte0, hff]
        rfl
      | succ j' =>
        have hm0_ne : byteAt (8 * (k + 1)) m 0 ≠ 0xFF#8 := hleast 0 (by omega)
        have hdiv := lowestFullN_div256_of_byte0_ne_ff k m hm0_ne
        have hff' : byteAt (8 * k) mHi j' = 0xFF#8 := by
          rw [← byteAt_succ_eq]; exact hff
        have hleast' : ∀ i', i' < j' → byteAt (8 * k) mHi i' ≠ 0xFF#8 := by
          intro i' hi'
          rw [← byteAt_succ_eq]
          exact hleast (i' + 1) (by omega)
        have hrec := hih.2 j' (by omega) hff' hleast'
        have hshift : ∀ r, byteAt (8 * (k + 1)) (lowestFullN (k + 1) m) (r + 1) =
            byteAt (8 * k) (lowestFullN k mHi) r := by
          intro r
          rw [byteAt_succ_eq]
          unfold byteAt
          have hpow : 2 ^ (8 * (k + 1)) = 256 * 2 ^ (8 * k) := by
            rw [Nat.mul_add, Nat.pow_add]; omega
          have hlt := (lowestFullN (k + 1) m).isLt
          have hmod : (BitVec.ofNat (8 * k) ((lowestFullN (k + 1) m).toNat / 256)).toNat =
              (lowestFullN (k + 1) m).toNat / 256 := by
            simp only [BitVec.toNat_ofNat]
            exact Nat.mod_eq_of_lt (by omega)
          rw [hmod, hdiv]
        constructor
        · intro i hi
          cases i with
          | zero =>
            have hne_beq : (byteAt (8 * (k + 1)) m 0 == 0xFF#8) = false := beq_false_of_ne hm0_ne
            rw [hbyte0, hne_beq]; rfl
          | succ i' =>
            rw [hshift]
            exact hrec.1 i' (by omega)
        · rw [hshift]
          exact hrec.2

/-- Exact 32-bit `lowest_full` (`scan.blood:195`) zero-iff-no-full-byte theorem. -/
theorem lowestFull32_eq_zero_iff (m : BitVec 32) :
    lowestFull32 m = 0#32 ↔ ∀ j : Fin 4, byteAt 32 m j.val ≠ 0xFF#8 := by
  rw [lowestFull32_eq_N]
  have h := (lowestFullN_spec 4 m).1
  exact ⟨fun hz j => h.mp hz j.val j.isLt, fun hall => h.mpr (fun j hj => hall ⟨j, hj⟩)⟩

/-- Exact 32-bit `lowest_full` least-full-byte theorem: bit `8*j + 7` is the lowest set bit. -/
theorem lowestFull32_least_full_byte (m : BitVec 32) (j : Fin 4)
    (hff : byteAt 32 m j.val = 0xFF#8)
    (hleast : ∀ i : Fin 4, i.val < j.val → byteAt 32 m i.val ≠ 0xFF#8) :
    (∀ i : Fin 4, i.val < j.val → byteAt 32 (lowestFull32 m) i.val = 0#8) ∧
    byteAt 32 (lowestFull32 m) j.val = 0x80#8 := by
  rw [lowestFull32_eq_N]
  have h := (lowestFullN_spec 4 m).2 j.val j.isLt hff (fun i hi => hleast ⟨i, by omega⟩ hi)
  exact ⟨fun i hi => h.1 i.val hi, h.2⟩

/-- Exact 64-bit `lowestFull64` zero-iff-no-full-byte theorem (universally over all 2^64 masks). -/
theorem lowestFull64_eq_zero_iff (m : BitVec 64) :
    lowestFull64 m = 0#64 ↔ ∀ j : Fin 8, byteAt 64 m j.val ≠ 0xFF#8 := by
  rw [lowestFull64_eq_N]
  have h := (lowestFullN_spec 8 m).1
  exact ⟨fun hz j => h.mp hz j.val j.isLt, fun hall => h.mpr (fun j hj => hall ⟨j, hj⟩)⟩

/-- Exact 64-bit `lowestFull64` least-full-byte theorem (universally over all 2^64 masks). -/
theorem lowestFull64_least_full_byte (m : BitVec 64) (j : Fin 8)
    (hff : byteAt 64 m j.val = 0xFF#8)
    (hleast : ∀ i : Fin 8, i.val < j.val → byteAt 64 m i.val ≠ 0xFF#8) :
    (∀ i : Fin 8, i.val < j.val → byteAt 64 (lowestFull64 m) i.val = 0#8) ∧
    byteAt 64 (lowestFull64 m) j.val = 0x80#8 := by
  rw [lowestFull64_eq_N]
  have h := (lowestFullN_spec 8 m).2 j.val j.isLt hff (fun i hi => hleast ⟨i, by omega⟩ hi)
  exact ⟨fun i hi => h.1 i.val hi, h.2⟩

/-! ### Part 2: Pigeonhole soundness of `next_encoded` (`scan.blood:206-211`) -/

/-- Byte `j` of `m` is `0xFF` iff all 8 bits `8*j .. 8*j + 7` of `m` are `true`. -/
private theorem byteAt_eq_ff_of_all_bits (w : Nat) (m : BitVec w) (j : Nat) (hj : 8 * j + 8 ≤ w)
    (hbits : ∀ (b : Nat) (hb : b < 8), m[8 * j + b]'(by omega) = true) :
    byteAt w m j = 0xFF#8 := by
  apply bvEqOfGetElem
  intro b hb
  unfold byteAt
  rw [BitVec.getElem_eq_testBit_toNat, BitVec.getElem_eq_testBit_toNat, BitVec.toNat_ofNat]
  have h256 : (2 ^ 8 : Nat) = 256 := by decide
  rw [h256, Nat.mod_mod]
  have htb : ((m.toNat / 2 ^ (8 * j)) % 256).testBit b = m.toNat.testBit (8 * j + b) := by
    have h1 : ((m.toNat / 2 ^ (8 * j)) % 2 ^ 8).testBit b = (m.toNat / 2 ^ (8 * j)).testBit b := by
      rw [Nat.testBit_mod_two_pow]
      simp [hb]
    have h2 : (m.toNat / 2 ^ (8 * j)).testBit b = m.toNat.testBit (8 * j + b) := by
      rw [← Nat.shiftRight_eq_div_pow, Nat.testBit_shiftRight]
    exact h1.trans h2
  have hff_bit : (0xFF#8).toNat.testBit b = true := by
    have : ∀ i : Fin 8, (0xFF#8).toNat.testBit i.val = true := by decide
    exact this ⟨b, hb⟩
  have hm_bit := hbits b hb
  rw [BitVec.getElem_eq_testBit_toNat] at hm_bit
  rw [htb, hm_bit, hff_bit]

/--
  Pigeonhole soundness for `next_encoded` (`scan.blood:206`):
  ANY 16-bit contiguous run of set bits in a 32-bit mask `runs` covers a complete aligned byte,
  so `lowestFull32 runs ≠ 0#32` (zero missed base64 runs!).
-/
theorem run16_implies_lowestFull32_ne_zero (runs : BitVec 32) (s : Nat) (hs : s + 16 ≤ 32)
    (hrun : ∀ (t : Nat) (ht : t < 16), runs[s + t]'(by omega) = true) :
    lowestFull32 runs ≠ 0#32 := by
  intro hz
  have hno := (lowestFull32_eq_zero_iff runs).mp hz
  let k : Nat := (s + 7) / 8
  have hk_lt : k < 4 := by omega
  have hff : byteAt 32 runs k = 0xFF#8 := by
    apply byteAt_eq_ff_of_all_bits 32 runs k (by omega)
    intro b hb
    have ht : 8 * k + b - s < 16 := by omega
    have heq : s + (8 * k + b - s) = 8 * k + b := by omega
    simpa [heq] using hrun (8 * k + b - s) ht
  exact hno ⟨k, hk_lt⟩ hff

/-- 64-bit pigeonhole soundness: ANY 16-bit contiguous run in a 64-bit mask forces `lowestFull64 ≠ 0`. -/
theorem run16_implies_lowestFull64_ne_zero (runs : BitVec 64) (s : Nat) (hs : s + 16 ≤ 64)
    (hrun : ∀ (t : Nat) (ht : t < 16), runs[s + t]'(by omega) = true) :
    lowestFull64 runs ≠ 0#64 := by
  intro hz
  have hno := (lowestFull64_eq_zero_iff runs).mp hz
  let k : Nat := (s + 7) / 8
  have hk_lt : k < 8 := by omega
  have hff : byteAt 64 runs k = 0xFF#8 := by
    apply byteAt_eq_ff_of_all_bits 64 runs k (by omega)
    intro b hb
    have ht : 8 * k + b - s < 16 := by omega
    have heq : s + (8 * k + b - s) = 8 * k + b := by omega
    simpa [heq] using hrun (8 * k + b - s) ht
  exact hno ⟨k, hk_lt⟩ hff

/-! ### Part 3: Nibble-sieve soundness (`scan.blood:27, 45-68, 141-167`) -/

/-- Exact ASCII lowercase function `low(c)` from `scan.blood:27`. -/
def asciiLow (c : BitVec 8) : BitVec 8 :=
  if 0x41#8 ≤ c && c ≤ 0x5A#8 then c + 32#8 else c

/-- Exact `Sieve` struct from `scan.blood:43`. -/
structure Sieve where
  lows  : BitVec 16
  highs : BitVec 16
  deriving DecidableEq

def lowNibble (c : BitVec 8) : Fin 16 := ⟨(c &&& 0x0F#8).toNat, by
  have : (c &&& 0x0F#8).toNat ≤ 0x0F := Nat.and_le_right
  omega⟩

def highNibble (c : BitVec 8) : Fin 16 := ⟨(c >>> 4).toNat, by
  simp only [BitVec.toNat_ushiftRight]
  have := c.isLt
  omega⟩

/-- Exact `sieve_with` from `scan.blood:45-50`. -/
def sieveWith (s : Sieve) (c : BitVec 8) : Sieve :=
  let h0 := s.highs ||| (1#16 <<< (highNibble c).val)
  let h1 := if 0x61#8 ≤ c && c ≤ 0x7A#8 then h0 ||| (1#16 <<< (highNibble (c - 32#8)).val) else h0
  { lows := s.lows ||| (1#16 <<< (lowNibble c).val), highs := h1 }

/-- A byte `d` passes sieve `s` iff both its low and high nibble bits are set. -/
def sievePasses (s : Sieve) (d : BitVec 8) : Bool :=
  s.lows[(lowNibble d).val] && s.highs[(highNibble d).val]

/-- Monotonicity: adding any byte to a sieve never removes previously passing bytes. -/
theorem sieveWith_monotone (s : Sieve) (c d : BitVec 8) (h : sievePasses s d = true) :
    sievePasses (sieveWith s c) d = true := by
  unfold sievePasses sieveWith at *
  simp only [Bool.and_eq_true] at h ⊢
  constructor
  · simp [BitVec.getElem_or, h.1]
  · split <;> simp [BitVec.getElem_or, h.2]

private theorem lowNibble_val (c : BitVec 8) : (lowNibble c).val = c.toNat % 16 := by
  unfold lowNibble
  simp only [BitVec.toNat_and, BitVec.toNat_ofNat]
  have := nat_and_pow_sub_one c.toNat 4
  simpa using this

/--
  Key byte-level soundness of `sieve_with`:
  For ALL input bytes `d : BitVec 8` and keyword bytes `c : BitVec 8`,
  if `asciiLow d = c`, then `d` ALWAYS passes `sieveWith s c` (both lowercase and uppercase ASCII)!
-/
theorem sieveWith_sound (s : Sieve) (c d : BitVec 8) (hmatch : asciiLow d = c) :
    sievePasses (sieveWith s c) d = true := by
  have hbit_self : ∀ i : Fin 16, (1#16 <<< i.val)[i.val] = true := by decide
  have hcase : (lowNibble d = lowNibble (asciiLow d)) ∧
      ((highNibble d = highNibble (asciiLow d)) ∨
        (0x61#8 ≤ asciiLow d ∧ asciiLow d ≤ 0x7A#8 ∧ highNibble d = highNibble (asciiLow d - 32#8))) := by
    unfold asciiLow
    by_cases hup : 0x41#8 ≤ d ∧ d ≤ 0x5A#8
    · have hcond : (0x41#8 ≤ d && d ≤ 0x5A#8) = true := by
        simp [Bool.and_eq_true, decide_eq_true hup.1, decide_eq_true hup.2]
      rw [if_pos hcond]
      have hge : 0x41 ≤ d.toNat := hup.1
      have hle : d.toNat ≤ 0x5A := hup.2
      have hadd : (d + 32#8).toNat = d.toNat + 32 := by
        rw [BitVec.toNat_add]; simp only [BitVec.toNat_ofNat]; omega
      constructor
      · apply Fin.ext
        rw [lowNibble_val, lowNibble_val, hadd]
        omega
      · right
        have hsub : d + 32#8 - 32#8 = d := by
          apply BitVec.eq_of_toNat_eq
          rw [BitVec.toNat_sub, hadd]
          simp only [BitVec.toNat_ofNat]
          omega
        refine ⟨?_, ?_, ?_⟩
        · change 0x61 ≤ (d + 32#8).toNat; omega
        · change (d + 32#8).toNat ≤ 0x7A; omega
        · rw [hsub]
    · have hcond : (0x41#8 ≤ d && d ≤ 0x5A#8) = false := by
        by_cases h1 : 0x41#8 ≤ d
        · have h2 : ¬(d ≤ 0x5A#8) := fun h2 => hup ⟨h1, h2⟩
          simp [h1, h2]
        · simp [h1]
      rw [if_neg (by simp [hcond])]
      exact ⟨rfl, Or.inl rfl⟩
  have ⟨hlo, hhi⟩ := hcase
  rw [hmatch] at hlo hhi
  unfold sievePasses sieveWith
  simp only [Bool.and_eq_true]
  constructor
  · simp only [hlo, BitVec.getElem_or, hbit_self (lowNibble c), Bool.or_true]
  · cases hhi with
    | inl heq =>
      simp only [heq]
      split <;> simp [BitVec.getElem_or, hbit_self (highNibble c)]
    | inr hup =>
      rcases hup with ⟨hge, hle, heq⟩
      simp [heq, hge, hle, BitVec.getElem_or, hbit_self (highNibble (c - 32#8))]

/--
  6-table 3-gram nibble-sieve soundness (`scan.blood:149-156`):
  Given 8 buckets `buckets : Fin 8 → (Sieve × Sieve × Sieve)` built into 6 nibble lookup tables
  `(t0Lo, t0Hi, t1Lo, t1Hi, t2Lo, t2Hi)`, if bucket `b` passes `(d0, d1, d2)`, then bit `b` of
  the 6-way AND is `1`, so the 6-way AND is GUARANTEED non-zero (zero false negatives!).
-/
def lookupNibble (buckets : Fin 8 → Sieve) (high : Bool) (nib : Fin 16) : BitVec 8 :=
  bvOfFn (fun b => if high then (buckets b).highs[nib.val] else (buckets b).lows[nib.val])

def gram6Mask (g0 g1 g2 : Fin 8 → Sieve) (d0 d1 d2 : BitVec 8) : BitVec 8 :=
  lookupNibble g0 false (lowNibble d0) &&& lookupNibble g0 true (highNibble d0) &&&
  lookupNibble g1 false (lowNibble d1) &&& lookupNibble g1 true (highNibble d1) &&&
  lookupNibble g2 false (lowNibble d2) &&& lookupNibble g2 true (highNibble d2)

theorem gram6Mask_sound (g0 g1 g2 : Fin 8 → Sieve) (b : Fin 8) (d0 d1 d2 : BitVec 8)
    (h0 : sievePasses (g0 b) d0 = true)
    (h1 : sievePasses (g1 b) d1 = true)
    (h2 : sievePasses (g2 b) d2 = true) :
    (gram6Mask g0 g1 g2 d0 d1 d2)[b.val] = true ∧ gram6Mask g0 g1 g2 d0 d1 d2 ≠ 0#8 := by
  unfold sievePasses at h0 h1 h2
  simp only [Bool.and_eq_true] at h0 h1 h2
  have hbit : (gram6Mask g0 g1 g2 d0 d1 d2)[b.val] = true := by
    unfold gram6Mask lookupNibble
    simp [BitVec.getElem_and, bvOfFn_getElem, h0.1, h0.2, h1.1, h1.2, h2.1, h2.2]
  refine ⟨hbit, ?_⟩
  intro hz
  rw [hz] at hbit
  simp at hbit

/-! ### Part 4: 64-bit candidate mask extraction (`mask &= mask - 1`, `scan.blood:158-167`) -/

/--
  For ALL 64-bit candidate masks `m : BitVec 64` and ANY least set bit index `k < 64`
  (i.e. `m[k] = true` and `∀ i < k, m[i] = false`), `m &&& (m - 1#64)`:
    1. Clears bit `k`: `(m &&& (m - 1#64))[k] = false`
    2. Preserves EVERY other bit `i ≠ k`: `(m &&& (m - 1#64))[i] = m[i]`
    3. Strictly decreases `m.toNat`: `(m &&& (m - 1#64)).toNat < m.toNat` (guaranteed termination!).
  Thus the bit-loop visits 100% of candidate positions in `m` with ZERO missed candidates.
-/
theorem clearLowestBit64_sound (m : BitVec 64) (k : Nat) (hk : k < 64)
    (hset : m[k] = true) (hlow : ∀ (i : Nat) (hi : i < k), m[i]'(by omega) = false) :
    (m &&& (m - 1#64))[k] = false ∧
    (∀ (i : Nat) (hi : i < 64), i ≠ k → (m &&& (m - 1#64))[i] = m[i]) ∧
    (m &&& (m - 1#64)).toNat < m.toNat := by
  have hmod_low : m.toNat % 2 ^ k = 0 := by
    apply Nat.eq_of_testBit_eq
    intro i
    rw [Nat.testBit_mod_two_pow, Nat.zero_testBit]
    by_cases hik : i < k
    · simp only [decide_eq_true hik, Bool.true_and]
      have h := hlow i hik
      rwa [BitVec.getElem_eq_testBit_toNat] at h
    · simp [hik]
  have hbit_k : m.toNat.testBit k = true := by
    rwa [← BitVec.getElem_eq_testBit_toNat]
  have hdiv_odd : (m.toNat / 2 ^ k) % 2 = 1 := by
    rw [testBit_eq_div_mod] at hbit_k
    exact of_decide_eq_true hbit_k
  have hge : 2 ^ k ≤ m.toNat := by
    have hdiv_pos : 0 < m.toNat / 2 ^ k := by
      apply Nat.pos_of_ne_zero
      intro hz
      rw [hz] at hdiv_odd
      contradiction
    have h1 := Nat.div_add_mod m.toNat (2 ^ k)
    have h2 : 2 ^ k ≤ 2 ^ k * (m.toNat / 2 ^ k) := by
      simpa only [Nat.mul_one] using Nat.mul_le_mul_left (2 ^ k) hdiv_pos
    omega
  have hm_pos : 0 < m.toNat := Nat.lt_of_lt_of_le (Nat.two_pow_pos k) hge
  have hsub_toNat : (m - 1#64).toNat = m.toNat - 1 := by
    rw [BitVec.toNat_sub]
    have hlt := m.isLt
    simp only [BitVec.toNat_ofNat]
    omega
  let q := m.toNat / 2 ^ (k + 1)
  have hm_decomp : m.toNat = 2 ^ (k + 1) * q + 2 ^ k := by
    have hdiv := Nat.div_add_mod m.toNat (2 ^ (k + 1))
    have hmod_hi : m.toNat % 2 ^ (k + 1) = 2 ^ k := by
      have h1 : m.toNat % 2 ^ (k + 1) = 2 ^ k * (m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k := by
        rw [Nat.pow_succ]
        have hstep := Nat.div_add_mod (m.toNat / 2 ^ k) 2
        have hm1 := Nat.div_add_mod m.toNat (2 ^ k)
        have hqeq : m.toNat / 2 ^ k / 2 = m.toNat / (2 ^ k * 2) := Nat.div_div_eq_div_mul _ _ _
        have hlt2 : 2 ^ k * (m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k < 2 ^ k * 2 := by
          have hml := Nat.mod_lt m.toNat (Nat.two_pow_pos k)
          have hmd := Nat.mod_lt (m.toNat / 2 ^ k) (by decide : 0 < 2)
          have hle : 2 ^ k * (m.toNat / 2 ^ k % 2) ≤ 2 ^ k * 1 := Nat.mul_le_mul_left _ (by omega)
          omega
        have htot : m.toNat = 2 ^ k * 2 * (m.toNat / (2 ^ k * 2)) +
            (2 ^ k * (m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k) := by
          calc m.toNat = 2 ^ k * (m.toNat / 2 ^ k) + m.toNat % 2 ^ k := hm1.symm
          _ = 2 ^ k * (2 * (m.toNat / 2 ^ k / 2) + m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k := by rw [hstep]
          _ = 2 ^ k * (2 * (m.toNat / 2 ^ k / 2)) + 2 ^ k * (m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k := by rw [Nat.mul_add]
          _ = 2 ^ k * 2 * (m.toNat / (2 ^ k * 2)) + (2 ^ k * (m.toNat / 2 ^ k % 2) + m.toNat % 2 ^ k) := by
                rw [← Nat.mul_assoc, hqeq, Nat.add_assoc]
        conv => lhs; rw [htot]
        rw [Nat.mul_add_mod, Nat.mod_eq_of_lt hlt2]
      rw [h1, hdiv_odd, hmod_low, Nat.mul_one, Nat.add_zero]
    dsimp only [q]
    omega
  have hsub_decomp : (m - 1#64).toNat = 2 ^ (k + 1) * q + (2 ^ k - 1) := by
    rw [hsub_toNat, hm_decomp]
    have hpow_pos : 0 < 2 ^ k := Nat.two_pow_pos k
    omega
  have hsub_bit_k : (m - 1#64)[k] = false := by
    rw [BitVec.getElem_eq_testBit_toNat, hsub_decomp, testBit_eq_div_mod]
    have hpow_pos : 0 < 2 ^ k := Nat.two_pow_pos k
    have hdiv : (2 ^ (k + 1) * q + (2 ^ k - 1)) / 2 ^ k = 2 * q := by
      have h2 : 2 ^ (k + 1) * q = 2 ^ k * (2 * q) := by
        rw [Nat.pow_succ, Nat.mul_assoc]
      have h1 : 2 ^ k * (2 * q) + (2 ^ k - 1) = (2 ^ k - 1) + 2 ^ k * (2 * q) := Nat.add_comm _ _
      rw [h2, h1, Nat.add_mul_div_left _ _ hpow_pos, Nat.div_eq_of_lt (by omega), Nat.zero_add]
    rw [hdiv]
    simp
  have hsub_bit_gt : ∀ (i : Nat) (hi : i < 64), k < i → (m - 1#64)[i] = m[i] := by
    intro i hi hki
    rw [BitVec.getElem_eq_testBit_toNat, BitVec.getElem_eq_testBit_toNat, hsub_decomp, hm_decomp]
    have h2i : 2 ^ (k + 1) ∣ 2 ^ i := Nat.pow_dvd_pow 2 (by omega)
    obtain ⟨r, hr⟩ := h2i
    have hpow_pos : 0 < 2 ^ (k + 1) := Nat.two_pow_pos (k + 1)
    have hlt1 : 2 ^ k < 2 ^ (k + 1) := by rw [Nat.pow_succ]; have := Nat.two_pow_pos k; omega
    have hlt2 : 2 ^ k - 1 < 2 ^ (k + 1) := by omega
    have hdiv1 : (2 ^ (k + 1) * q + 2 ^ k) / 2 ^ i = q / r := by
      rw [hr, ← Nat.div_div_eq_div_mul, Nat.mul_add_div hpow_pos, Nat.div_eq_of_lt hlt1, Nat.add_zero]
    have hdiv2 : (2 ^ (k + 1) * q + (2 ^ k - 1)) / 2 ^ i = q / r := by
      rw [hr, ← Nat.div_div_eq_div_mul, Nat.mul_add_div hpow_pos, Nat.div_eq_of_lt hlt2, Nat.add_zero]
    rw [testBit_eq_div_mod, testBit_eq_div_mod, hdiv1, hdiv2]
  refine ⟨?_, ?_, ?_⟩
  · simp [BitVec.getElem_and, hsub_bit_k]
  · intro i hi hne
    by_cases hlt : i < k
    · simp [BitVec.getElem_and, hlow i hlt]
    · have hgt : k < i := by omega
      simp [BitVec.getElem_and, hsub_bit_gt i hi hgt]
  · rw [BitVec.toNat_and]
    have hle : (m.toNat &&& (m - 1#64).toNat) ≤ (m - 1#64).toNat := Nat.and_le_right
    omega

end FormalLean.BloodLeaksSwar
