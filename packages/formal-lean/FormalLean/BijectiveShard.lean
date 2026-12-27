/-
  Kernel-checked Lean 4.16 formal proof of reversible modular-permutation bijective sharding:
    `shardPerm N a b i = (a * i + b) % N`
  with exact modular inverse `shardUnperm` when `Nat.gcd a N = 1`.

  Universally proves for ALL `N > 0`, ALL offsets `b`, and ALL coprime multipliers `a`:
    1. Exact left inverse:  `shardUnperm N a b (shardPerm N a b i) = i` for all `i < N`
    2. Exact right inverse: `shardPerm N a b (shardUnperm N a b j) = j` for all `j < N`
    3. Zero duplicates (injectivity):  `shardPerm N a b i₁ = shardPerm N a b i₂ → i₁ = i₂`
    4. Zero dropped shards (surjectivity): `∀ j < N, ∃ i < N, shardPerm N a b i = j`
    5. Balanced shard partition soundness: assigning test `i` to shard `shardPerm N a b i % S`
       partitions `[0, N)` into `S` pairwise-disjoint shards covering every test exactly once,
       and `shardUnperm N a b (s + k * S)` enumerates shard `s` in O(1) memory.
    6. Necessity of coprimality: if `Nat.gcd a N > 1`, two distinct indices `< N` collide.

  Directly backs `packages/ci/bijective-shard.ts`.
  Pure kernel-checked proofs: ZERO `sorry`, ZERO `axiom`, ZERO `Lean.ofReduceBool`.
-/

namespace FormalLean.BijectiveShard

/-- Extended Euclidean algorithm returning `(x, y)` with `(a : Int) * x + (b : Int) * y = Nat.gcd a b`. -/
def extGcd (a : Nat) : Nat → Int × Int
  | 0 => (1, 0)
  | b + 1 =>
    let (x1, y1) := extGcd (b + 1) (a % (b + 1))
    (y1, x1 - ((a / (b + 1) : Nat) : Int) * y1)
termination_by b => b
decreasing_by
  exact Nat.mod_lt a (Nat.succ_pos b)

/-- Bézout's identity for `extGcd`. -/
theorem extGcd_bezout (a : Nat) : ∀ (b : Nat),
    (a : Int) * (extGcd a b).1 + (b : Int) * (extGcd a b).2 = (Nat.gcd a b : Int)
  | 0 => by
    unfold extGcd
    simp [Nat.gcd_zero_right]
  | b + 1 => by
    unfold extGcd
    have ih := extGcd_bezout (b + 1) (a % (b + 1))
    have hgcd : Nat.gcd a (b + 1) = Nat.gcd (b + 1) (a % (b + 1)) := by
      rw [Nat.gcd_comm, Nat.gcd_rec, Nat.gcd_comm]
    rw [hgcd]
    dsimp only
    have hdiv : (a : Int) = ((b + 1 : Nat) : Int) * ((a / (b + 1) : Nat) : Int) + ((a % (b + 1) : Nat) : Int) := by
      have := Nat.div_add_mod a (b + 1)
      omega
    have hlin : (a : Int) * (extGcd (b + 1) (a % (b + 1))).2 +
        ((b + 1 : Nat) : Int) * ((extGcd (b + 1) (a % (b + 1))).1 -
          ((a / (b + 1) : Nat) : Int) * (extGcd (b + 1) (a % (b + 1))).2) =
        ((b + 1 : Nat) : Int) * (extGcd (b + 1) (a % (b + 1))).1 +
        ((a % (b + 1) : Nat) : Int) * (extGcd (b + 1) (a % (b + 1))).2 := by
      rw [hdiv]
      simp only [Int.add_mul, Int.mul_sub, Int.mul_assoc]
      omega
    rw [hlin, ih]
termination_by b => b
decreasing_by
  exact Nat.mod_lt a (Nat.succ_pos b)

/-- Canonical modular inverse of `a` modulo `N` in `[0, N)`. -/
def modInv (a N : Nat) : Nat :=
  ((extGcd a N).1 % (N : Int)).toNat

/-- `modInv a N` is strictly less than `N` whenever `N > 0`. -/
theorem modInv_lt (a N : Nat) (hN : 0 < N) : modInv a N < N := by
  unfold modInv
  have hpos : (0 : Int) < (N : Int) := by omega
  have h1 := Int.emod_nonneg (extGcd a N).1 (by omega : (N : Int) ≠ 0)
  have h2 := Int.emod_lt_of_pos (extGcd a N).1 hpos
  omega

/-- Key congruence: `(a * modInv a N) % N = 1 % N` whenever `N > 0` and `gcd(a, N) = 1`. -/
theorem mul_modInv_eq_one (a N : Nat) (hN : 0 < N) (hcop : Nat.gcd a N = 1) :
    (a * modInv a N) % N = 1 % N := by
  have hbez := extGcd_bezout a N
  rw [hcop] at hbez
  have hne : (N : Int) ≠ 0 := by omega
  have hmod_nn : 0 ≤ (extGcd a N).1 % (N : Int) := Int.emod_nonneg (extGcd a N).1 hne
  have hcast : ((modInv a N : Nat) : Int) = (extGcd a N).1 % (N : Int) := by
    unfold modInv
    omega
  have hdiv : (extGcd a N).1 = (N : Int) * ((extGcd a N).1 / (N : Int)) + (extGcd a N).1 % (N : Int) := by
    have := Int.ediv_add_emod (extGcd a N).1 (N : Int)
    omega
  have h1 : (a : Int) * (extGcd a N).1 =
      (a : Int) * ((N : Int) * ((extGcd a N).1 / (N : Int))) + (a : Int) * ((extGcd a N).1 % (N : Int)) := by
    conv => lhs; rw [hdiv]
    rw [Int.mul_add]
  have h2 : (a : Int) * ((N : Int) * ((extGcd a N).1 / (N : Int))) =
      (N : Int) * ((a : Int) * ((extGcd a N).1 / (N : Int))) := by
    rw [← Int.mul_assoc, Int.mul_comm (a : Int) (N : Int), Int.mul_assoc]
  have h3 : (N : Int) * (-(extGcd a N).2 - (a : Int) * ((extGcd a N).1 / (N : Int))) =
      -((N : Int) * (extGcd a N).2) - (N : Int) * ((a : Int) * ((extGcd a N).1 / (N : Int))) := by
    rw [Int.mul_sub, Int.mul_neg]
  have hprod : ((a * modInv a N : Nat) : Int) =
      1 + (N : Int) * (-(extGcd a N).2 - (a : Int) * ((extGcd a N).1 / (N : Int))) := by
    rw [Int.ofNat_mul, hcast]
    omega
  have hmod_int : (((a * modInv a N : Nat) : Int) % (N : Int)) = ((1 : Int) % (N : Int)) := by
    rw [hprod]
    exact Int.add_mul_emod_self_left (1 : Int) (N : Int) (-(extGcd a N).2 - (a : Int) * ((extGcd a N).1 / (N : Int)))
  have hcast_lhs : (((a * modInv a N) % N : Nat) : Int) = ((a * modInv a N : Nat) : Int) % (N : Int) := rfl
  have hcast_rhs : ((1 % N : Nat) : Int) = (1 : Int) % (N : Int) := rfl
  omega

/-- Forward O(1) modular permutation: `rank = (a * i + b) % N`. -/
def shardPerm (N a b i : Nat) : Nat :=
  (a * i + b) % N

/-- Inverse O(1) modular permutation: `i = (a⁻¹ * (j + N - b % N)) % N`. -/
def shardUnperm (N a b j : Nat) : Nat :=
  (modInv a N * (j + (N - b % N))) % N

theorem shardPerm_lt (N a b i : Nat) (hN : 0 < N) : shardPerm N a b i < N :=
  Nat.mod_lt _ hN

theorem shardUnperm_lt (N a b j : Nat) (hN : 0 < N) : shardUnperm N a b j < N :=
  Nat.mod_lt _ hN

/-- Exact left inverse: `shardUnperm N a b (shardPerm N a b i) = i` for all `i < N`. -/
theorem shardUnperm_shardPerm (N a b i : Nat) (hN : 0 < N) (hcop : Nat.gcd a N = 1) (hi : i < N) :
    shardUnperm N a b (shardPerm N a b i) = i := by
  unfold shardUnperm shardPerm
  have hb_lt : b % N < N := Nat.mod_lt b hN
  have hsub : ((a * i + b) % N + (N - b % N)) % N = (a * i) % N := by
    have h1 : ((a * i + b) % N + (N - b % N)) % N = (a * i + b + (N - b % N)) % N := by
      rw [Nat.add_mod, Nat.mod_mod, ← Nat.add_mod]
    rw [h1]
    have h2 : a * i + b + (N - b % N) = a * i + (b / N + 1) * N := by
      have hdiv := Nat.div_add_mod b N
      have hmul : (b / N + 1) * N = N * (b / N) + N := by
        rw [Nat.add_mul, Nat.one_mul, Nat.mul_comm]
      omega
    rw [h2, Nat.add_mul_mod_self_right]
  rw [Nat.mul_mod, hsub, ← Nat.mul_mod]
  have hassoc : modInv a N * (a * i) = (a * modInv a N) * i := by
    rw [← Nat.mul_assoc, Nat.mul_comm (modInv a N) a]
  rw [hassoc, Nat.mul_mod, mul_modInv_eq_one a N hN hcop, ← Nat.mul_mod, Nat.one_mul,
      Nat.mod_eq_of_lt hi]

/-- Exact right inverse: `shardPerm N a b (shardUnperm N a b j) = j` for all `j < N`. -/
theorem shardPerm_shardUnperm (N a b j : Nat) (hN : 0 < N) (hcop : Nat.gcd a N = 1) (hj : j < N) :
    shardPerm N a b (shardUnperm N a b j) = j := by
  unfold shardPerm shardUnperm
  have hb_lt : b % N < N := Nat.mod_lt b hN
  rw [Nat.add_mod, Nat.mul_mod, Nat.mod_mod, ← Nat.mul_mod]
  have hassoc : a * (modInv a N * (j + (N - b % N))) = (a * modInv a N) * (j + (N - b % N)) := by
    rw [Nat.mul_assoc]
  rw [hassoc, Nat.mul_mod, mul_modInv_eq_one a N hN hcop, ← Nat.mul_mod, Nat.one_mul]
  have hcollapse : ((j + (N - b % N)) % N + b % N) % N = (j + (N - b % N) + b % N) % N := by
    rw [Nat.add_mod (j + (N - b % N)) (b % N), Nat.mod_mod]
  have hsum : j + (N - b % N) + b % N = j + N := by omega
  rw [hcollapse, hsum, Nat.add_mod_right, Nat.mod_eq_of_lt hj]

/-- Zero duplicates (injectivity on `[0, N)`): distinct inputs never map to the same rank. -/
theorem shardPerm_injective (N a b i₁ i₂ : Nat) (hN : 0 < N) (hcop : Nat.gcd a N = 1)
    (h1 : i₁ < N) (h2 : i₂ < N) (heq : shardPerm N a b i₁ = shardPerm N a b i₂) :
    i₁ = i₂ := by
  have h := congrArg (shardUnperm N a b) heq
  rw [shardUnperm_shardPerm N a b i₁ hN hcop h1,
      shardUnperm_shardPerm N a b i₂ hN hcop h2] at h
  exact h

/-- Zero dropped tests (surjectivity onto `[0, N)`): every rank is hit by a valid index `< N`. -/
theorem shardPerm_surjective (N a b j : Nat) (hN : 0 < N) (hcop : Nat.gcd a N = 1) (hj : j < N) :
    ∃ i : Nat, i < N ∧ shardPerm N a b i = j :=
  ⟨shardUnperm N a b j, shardUnperm_lt N a b j hN, shardPerm_shardUnperm N a b j hN hcop hj⟩

/-- O(1) shard bucket assignment: test `i` belongs to shard `shardPerm N a b i % S`. -/
def shardBucket (N S a b i : Nat) : Nat :=
  shardPerm N a b i % S

/-- O(1) enumerator for shard `s`'s `k`-th test index without materializing any shuffle table. -/
def shardItemAt (N S a b s k : Nat) : Nat :=
  shardUnperm N a b (s + k * S)

/--
  Zero-table shard partition completeness & exact membership:
  1. Every test `i < N` is assigned to a unique valid shard `s = shardBucket N S a b i < S`
     and appears at exact position `k = shardPerm N a b i / S` of `shardItemAt N S a b s k`.
  2. Every enumerated item `shardItemAt N S a b s k` (with `s < S` and `s + k * S < N`) is `< N`
     and belongs to shard `s`.
  3. Two distinct positions `(s₁, k₁) ≠ (s₂, k₂)` with `s_i < S` and `s_i + k_i * S < N`
     NEVER yield the same test index (zero cross-shard or intra-shard duplication).
-/
theorem shardPartition_sound (N S a b : Nat) (hN : 0 < N) (hS : 0 < S) (hcop : Nat.gcd a N = 1) :
    (∀ i, i < N →
      let s := shardBucket N S a b i
      let k := shardPerm N a b i / S
      s < S ∧ s + k * S < N ∧ shardItemAt N S a b s k = i) ∧
    (∀ s k, s < S → s + k * S < N →
      shardItemAt N S a b s k < N ∧ shardBucket N S a b (shardItemAt N S a b s k) = s) ∧
    (∀ s₁ k₁ s₂ k₂, s₁ < S → s₂ < S → s₁ + k₁ * S < N → s₂ + k₂ * S < N →
      shardItemAt N S a b s₁ k₁ = shardItemAt N S a b s₂ k₂ → s₁ = s₂ ∧ k₁ = k₂) := by
  refine ⟨?_, ?_, ?_⟩
  · intro i hi
    refine ⟨Nat.mod_lt _ hS, ?_, ?_⟩
    · have hdiv := Nat.div_add_mod (shardPerm N a b i) S
      have hlt := shardPerm_lt N a b i hN
      have hmul : shardPerm N a b i / S * S = S * (shardPerm N a b i / S) := Nat.mul_comm _ _
      dsimp only [shardBucket]
      omega
    · have hdiv := Nat.div_add_mod (shardPerm N a b i) S
      have hmul : shardPerm N a b i / S * S = S * (shardPerm N a b i / S) := Nat.mul_comm _ _
      have heq : shardBucket N S a b i + shardPerm N a b i / S * S = shardPerm N a b i := by
        dsimp only [shardBucket]; omega
      dsimp only [shardItemAt]
      rw [heq, shardUnperm_shardPerm N a b i hN hcop hi]
  · intro s k hs hlt
    refine ⟨shardUnperm_lt N a b (s + k * S) hN, ?_⟩
    unfold shardBucket shardItemAt
    rw [shardPerm_shardUnperm N a b (s + k * S) hN hcop hlt]
    rw [Nat.add_mul_mod_self_right, Nat.mod_eq_of_lt hs]
  · intro s₁ k₁ s₂ k₂ hs₁ hs₂ hlt₁ hlt₂ heq
    have hp := congrArg (shardPerm N a b) heq
    unfold shardItemAt at hp
    rw [shardPerm_shardUnperm N a b (s₁ + k₁ * S) hN hcop hlt₁,
        shardPerm_shardUnperm N a b (s₂ + k₂ * S) hN hcop hlt₂] at hp
    have hmod : (s₁ + k₁ * S) % S = (s₂ + k₂ * S) % S := congrArg (· % S) hp
    rw [Nat.add_mul_mod_self_right, Nat.add_mul_mod_self_right,
        Nat.mod_eq_of_lt hs₁, Nat.mod_eq_of_lt hs₂] at hmod
    subst hmod
    have hmul : k₁ * S = k₂ * S := by omega
    exact ⟨rfl, Nat.eq_of_mul_eq_mul_right hS hmul⟩

/-- Necessity of coprimality: if `Nat.gcd a N > 1`, `0` and `N / gcd(a, N)` strictly collide. -/
theorem non_coprime_collides (N a b : Nat) (hN : 0 < N) (hbad : 1 < Nat.gcd a N) :
    let d := Nat.gcd a N
    0 < N ∧ N / d < N ∧ (0 : Nat) ≠ N / d ∧ shardPerm N a b 0 = shardPerm N a b (N / d) := by
  dsimp only
  have hd_dvd_a : Nat.gcd a N ∣ a := Nat.gcd_dvd_left a N
  have hd_dvd_N : Nat.gcd a N ∣ N := Nat.gcd_dvd_right a N
  generalize hd_eq : Nat.gcd a N = d at hbad hd_dvd_a hd_dvd_N ⊢
  have hd_pos : 0 < d := by omega
  have hq_lt : N / d < N := Nat.div_lt_self hN hbad
  obtain ⟨ka, hka⟩ := hd_dvd_a
  obtain ⟨kN, hkN⟩ := hd_dvd_N
  have hdivN : N / d = kN := by
    rw [hkN, Nat.mul_div_cancel_left kN hd_pos]
  have hkN_pos : 0 < kN := by
    cases kN with
    | zero => rw [Nat.mul_zero] at hkN; omega
    | succ _ => exact Nat.succ_pos _
  refine ⟨hN, hq_lt, by omega, ?_⟩
  unfold shardPerm
  rw [hdivN, hka]
  have hmul : d * ka * kN = ka * N := by
    rw [hkN]
    calc d * ka * kN = ka * d * kN := by rw [Nat.mul_comm d ka]
    _ = ka * (d * kN) := by rw [Nat.mul_assoc]
  rw [hmul, Nat.mul_zero, Nat.zero_add, Nat.add_comm (ka * N) b, Nat.add_mul_mod_self_right]

end FormalLean.BijectiveShard
