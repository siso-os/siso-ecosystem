/-
  Axiom audit gate for all formal proofs in `packages/formal/formal-lean/`.
  When built by `lake build` (or checked by `verify.ts`), Lean prints the exact axiom
  dependencies of every main theorem. `verify.ts` fails closed if ANY theorem uses
  `sorryAx`, `Lean.ofReduceBool`, `Lean.trustCompiler`, or any non-standard/custom axiom.
-/
import FormalLean.BloodSimdMutants
import FormalLean.BloodLeaksSwar
import FormalLean.BijectiveShard

#print axioms FormalLean.BloodSimdMutants.gate_getElem_equiv
#print axioms FormalLean.BloodSimdMutants.gateOr_getElem_equiv
#print axioms FormalLean.BloodSimdMutants.stepBits_equiv_scalar
#print axioms FormalLean.BloodSimdMutants.startBits_eq_encodeBits
#print axioms FormalLean.BloodSimdMutants.runSimdTrace_equiv_scalar
#print axioms FormalLean.BloodSimdMutants.simd64x8_zero_diff

#print axioms FormalLean.BloodLeaksSwar.lowestFullN_spec
#print axioms FormalLean.BloodLeaksSwar.lowestFull32_eq_zero_iff
#print axioms FormalLean.BloodLeaksSwar.lowestFull32_least_full_byte
#print axioms FormalLean.BloodLeaksSwar.lowestFull64_eq_zero_iff
#print axioms FormalLean.BloodLeaksSwar.lowestFull64_least_full_byte
#print axioms FormalLean.BloodLeaksSwar.run16_implies_lowestFull32_ne_zero
#print axioms FormalLean.BloodLeaksSwar.run16_implies_lowestFull64_ne_zero
#print axioms FormalLean.BloodLeaksSwar.sieveWith_monotone
#print axioms FormalLean.BloodLeaksSwar.sieveWith_sound
#print axioms FormalLean.BloodLeaksSwar.gram6Mask_sound
#print axioms FormalLean.BloodLeaksSwar.clearLowestBit64_sound

#print axioms FormalLean.BijectiveShard.extGcd_bezout
#print axioms FormalLean.BijectiveShard.modInv_lt
#print axioms FormalLean.BijectiveShard.mul_modInv_eq_one
#print axioms FormalLean.BijectiveShard.shardUnperm_shardPerm
#print axioms FormalLean.BijectiveShard.shardPerm_shardUnperm
#print axioms FormalLean.BijectiveShard.shardPerm_injective
#print axioms FormalLean.BijectiveShard.shardPerm_surjective
#print axioms FormalLean.BijectiveShard.shardPartition_sound
#print axioms FormalLean.BijectiveShard.non_coprime_collides
