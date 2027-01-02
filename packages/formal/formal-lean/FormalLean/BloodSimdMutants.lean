/-
  Kernel-checked Lean 4.16 universal equivalence proof for Blood's SIMD mutation kernel (deleted since; read it at commit e32d695):
    - Scalar reference: `packages/blood-next/simd-mutants/lexer.blood` (`cond`, `lex_step`)
    - SIMD bit-parallel step: `packages/blood-next/simd-mutants/kernel.blood:78-136` (`plan_of`, `gate`, `gate_or`, `step_bits`)

  Proof strategy: Pure kernel-checked bit-vector & Boolean proofs (NO `sorry`, NO `axiom`,
  NO `native_decide`, NO `bv_decide` reflection `Lean.ofReduceBool`). Every theorem depends
  only on standard Lean core axioms (`propext`, `Quot.sound`).

  Universally proves that for EVERY bit-vector width `n : Nat` (including `n = 8` per lane across
  all 64 lanes of `simd<u8, 64>` = 512 `(mutant, test)` pairs), EVERY mutant `(site, change)`,
  EVERY reachable lexer state, and EVERY input byte trace of arbitrary length, the bit-parallel
  `stepBits` kernel produces the EXACT same next state and output bits as the scalar `lexStep`.
-/

namespace FormalLean.BloodSimdMutants

/-- Construct a `BitVec n` from a bit-indicator function `Fin n → Bool`. -/
def bvOfFn : {n : Nat} → (Fin n → Bool) → BitVec n
  | 0, _     => 0#0
  | n + 1, f => BitVec.cons (f ⟨n, Nat.lt_succ_self n⟩)
      (bvOfFn (fun i : Fin n => f ⟨i.val, Nat.lt_succ_of_lt i.isLt⟩))

/-- Reading bit `j` of `bvOfFn f` returns `f ⟨j, hj⟩`. -/
theorem bvOfFn_getElem : ∀ {n : Nat} (f : Fin n → Bool) (j : Nat) (hj : j < n),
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

/-- Bit-extensionality helper using Lean 4.16 core `BitVec.eq_of_getLsbD_eq`. -/
theorem bvEqOfGetElem {n : Nat} {x y : BitVec n}
    (h : ∀ (j : Nat) (hj : j < n), x[j] = y[j]) : x = y := by
  apply BitVec.eq_of_getLsbD_eq
  intro j hj
  rw [BitVec.getLsbD_eq_getElem hj, BitVec.getLsbD_eq_getElem hj]
  exact h j hj

/-- Number of condition sites in `lexer.blood`. -/
def SITES : Nat := 19

def OPEN_SINGLE    : Nat := 0
def OPEN_DOUBLE    : Nat := 1
def SLASH          : Nat := 2
def SECOND_SLASH   : Nat := 3
def AFTER_SLASH    : Nat := 4
def OPEN_BLOCK     : Nat := 5
def SINGLE_ESCAPED : Nat := 6
def SINGLE_ESCAPE  : Nat := 7
def SINGLE_CLOSE   : Nat := 8
def SINGLE_NEWLINE : Nat := 9
def DOUBLE_ESCAPED : Nat := 10
def DOUBLE_ESCAPE  : Nat := 11
def DOUBLE_CLOSE   : Nat := 12
def DOUBLE_NEWLINE : Nat := 13
def LINE_END       : Nat := 14
def AFTER_STAR     : Nat := 15
def CLOSE_BLOCK    : Nat := 16
def STAR           : Nat := 17
def PLAIN          : Nat := 18

/-- Exact mutation operator from `lexer.blood:32`. -/
inductive Change where
  | never
  | always
  | negate
  | otherChar
  deriving DecidableEq, Repr

/-- Exact mutant descriptor from `lexer.blood:34`. -/
structure Mutant where
  site : Nat
  change : Change
  deriving DecidableEq, Repr

/-- Exact lexer mode from `lexer.blood:52`. -/
inductive Mode where
  | code
  | single
  | double
  | line
  | block
  deriving DecidableEq, Repr

/-- Exact scalar lexer state from `lexer.blood:56`. -/
structure Lexer where
  mode : Mode
  flag : Bool
  deriving DecidableEq, Repr

def newLexer : Lexer := { mode := .code, flag := false }

/-- Exact scalar condition evaluator from `lexer.blood:61-69`. -/
def cond (m : Mutant) (site : Nat) (v w : Bool) : Bool :=
  if m.site != site then v
  else match m.change with
    | .never     => false
    | .always    => true
    | .negate    => !v
    | .otherChar => w

/-- ASCII byte constants used by `lexer.blood` and `kernel.blood:47-56`. -/
def BYTE_QUOTE1  : BitVec 8 := 0x27#8  -- '\''
def BYTE_QUOTE2  : BitVec 8 := 0x22#8  -- '"'
def BYTE_BACK    : BitVec 8 := 0x5C#8  -- '\\'
def BYTE_SLASH   : BitVec 8 := 0x2F#8  -- '/'
def BYTE_STAR    : BitVec 8 := 0x2A#8  -- '*'
def BYTE_NEWLINE : BitVec 8 := 0x0A#8  -- '\n'

/-- Exact scalar step from `lexer.blood:73-122`, returning `(nextState, plainOutput)`. -/
def lexStep (s : Lexer) (b : BitVec 8) (m : Mutant) : Lexer × Bool :=
  let (nextMode, nextFlag) : Mode × Bool :=
    match s.mode with
    | .code =>
      if cond m OPEN_SINGLE (b == BYTE_QUOTE1) (b == BYTE_QUOTE2) then
        (Mode.single, false)
      else if cond m OPEN_DOUBLE (b == BYTE_QUOTE2) (b == BYTE_QUOTE1) then
        (Mode.double, false)
      else if cond m SLASH (b == BYTE_SLASH) (b == BYTE_BACK) then
        if cond m SECOND_SLASH s.flag false then (Mode.line, false) else (Mode.code, true)
      else if cond m AFTER_SLASH s.flag false && cond m OPEN_BLOCK (b == BYTE_STAR) (b == BYTE_SLASH) then
        (Mode.block, false)
      else
        (Mode.code, false)
    | .single =>
      if cond m SINGLE_ESCAPED s.flag false then
        (Mode.single, false)
      else if cond m SINGLE_ESCAPE (b == BYTE_BACK) (b == BYTE_SLASH) then
        (Mode.single, true)
      else if cond m SINGLE_CLOSE (b == BYTE_QUOTE1) (b == BYTE_QUOTE2)
              || cond m SINGLE_NEWLINE (b == BYTE_NEWLINE) false then
        (Mode.code, false)
      else
        (Mode.single, false)
    | .double =>
      if cond m DOUBLE_ESCAPED s.flag false then
        (Mode.double, false)
      else if cond m DOUBLE_ESCAPE (b == BYTE_BACK) false then
        (Mode.double, true)
      else if cond m DOUBLE_CLOSE (b == BYTE_QUOTE2) false
              || cond m DOUBLE_NEWLINE (b == BYTE_NEWLINE) false then
        (Mode.code, false)
      else
        (Mode.double, false)
    | .line =>
      if cond m LINE_END (b == BYTE_NEWLINE) false then
        (Mode.code, false)
      else
        (Mode.line, false)
    | .block =>
      if cond m AFTER_STAR s.flag false && cond m CLOSE_BLOCK (b == BYTE_SLASH) (b == BYTE_STAR) then
        (Mode.code, false)
      else
        (Mode.block, cond m STAR (b == BYTE_STAR) false)
  ({ mode := nextMode, flag := nextFlag }, cond m PLAIN (nextMode == Mode.code) false)

/-- Bit-parallel lane state from `kernel.blood:10-17`, generalized to arbitrary bit width `n`. -/
structure Bits (n : Nat) where
  code   : BitVec n
  single : BitVec n
  double : BitVec n
  line   : BitVec n
  block  : BitVec n
  flag   : BitVec n
  deriving DecidableEq

/-- Per-lane mask triple `(keep, flip, swap)` from `kernel.blood:7, 26-36`. -/
structure LanePlan (n : Nat) where
  keep : Nat → BitVec n
  flip : Nat → BitVec n
  swap : Nat → BitVec n

/-- Exact mask synthesis from `kernel.blood:26-36` for one mutant lane of width `n`. -/
def planOfMutant (n : Nat) (m : Mutant) : LanePlan n :=
  { keep := fun site =>
      if m.site < SITES && m.site == site && m.change != .negate then 0#n else ~~~(0#n)
    flip := fun site =>
      if m.site < SITES && m.site == site && (m.change == .always || m.change == .negate)
      then ~~~(0#n) else 0#n
    swap := fun site =>
      if m.site < SITES && m.site == site && m.change == .otherChar then ~~~(0#n) else 0#n }

/-- Exact `gate` from `kernel.blood:39`. -/
def gate (p : LanePlan n) (site : Nat) (v : BitVec n) : BitVec n :=
  (v &&& p.keep site) ^^^ p.flip site

/-- Exact `gate_or` from `kernel.blood:42-44`. -/
def gateOr (p : LanePlan n) (site : Nat) (v w : BitVec n) : BitVec n :=
  (v &&& p.keep site) ^^^ (w &&& p.swap site) ^^^ p.flip site

/-- Bit-plane extraction from `kernel.blood:47-74`: bit `j` is `1` iff `bytes j == target`. -/
def planeOf (n : Nat) (bytes : Fin n → BitVec 8) (target : BitVec 8) : BitVec n :=
  bvOfFn (fun j => bytes j == target)

/-- Exact `start_bits` from `kernel.blood:77-80`. -/
def startBits (n : Nat) : Bits n :=
  { code := ~~~(0#n), single := 0#n, double := 0#n, line := 0#n, block := 0#n, flag := 0#n }

/-- Exact `step_bits` from `kernel.blood:83-135`, returning `(nextBits, plainMask)`. -/
def stepBits (p : LanePlan n) (s : Bits n)
    (q1 q2 back slash star newline : BitVec n) : Bits n × BitVec n :=
  let open1 := gateOr p OPEN_SINGLE q1 q2
  let toSingle := s.code &&& open1
  let left1 := s.code &&& ~~~open1
  let open2 := gateOr p OPEN_DOUBLE q2 q1
  let toDouble := left1 &&& open2
  let left2 := left1 &&& ~~~open2
  let sl := gateOr p SLASH slash back
  let atSlash := left2 &&& sl
  let left3 := left2 &&& ~~~sl
  let second := gate p SECOND_SLASH s.flag
  let toLine := atSlash &&& second
  let toBlock := left3 &&& gate p AFTER_SLASH s.flag &&& gateOr p OPEN_BLOCK star slash
  let codeFlag := atSlash &&& ~~~second
  let codeStays := s.code &&& ~~~(toSingle ||| toDouble ||| toLine ||| toBlock)

  let openS := s.single &&& ~~~gate p SINGLE_ESCAPED s.flag
  let esc1 := gateOr p SINGLE_ESCAPE back slash
  let singleFlag := openS &&& esc1
  let singleEnds := openS &&& ~~~esc1 &&& (gateOr p SINGLE_CLOSE q1 q2 ||| gate p SINGLE_NEWLINE newline)

  let openD := s.double &&& ~~~gate p DOUBLE_ESCAPED s.flag
  let esc2 := gate p DOUBLE_ESCAPE back
  let doubleFlag := openD &&& esc2
  let doubleEnds := openD &&& ~~~esc2 &&& (gate p DOUBLE_CLOSE q2 ||| gate p DOUBLE_NEWLINE newline)

  let lineEnds := s.line &&& gate p LINE_END newline

  let blockEnds := s.block &&& gate p AFTER_STAR s.flag &&& gateOr p CLOSE_BLOCK slash star
  let blockFlag := s.block &&& ~~~blockEnds &&& gate p STAR star

  let nextCode := codeStays ||| singleEnds ||| doubleEnds ||| lineEnds ||| blockEnds
  let nextBits : Bits n :=
    { code   := nextCode
      single := (s.single &&& ~~~singleEnds) ||| toSingle
      double := (s.double &&& ~~~doubleEnds) ||| toDouble
      line   := (s.line &&& ~~~lineEnds) ||| toLine
      block  := (s.block &&& ~~~blockEnds) ||| toBlock
      flag   := codeFlag ||| singleFlag ||| doubleFlag ||| blockFlag }
  (nextBits, gate p PLAIN nextCode)

/-- Convenience wrapper taking raw input bytes via `planeOf`. -/
def stepBitsBytes (n : Nat) (m : Mutant) (s : Bits n) (bytes : Fin n → BitVec 8) : Bits n × BitVec n :=
  stepBits (planOfMutant n m) s
    (planeOf n bytes BYTE_QUOTE1)
    (planeOf n bytes BYTE_QUOTE2)
    (planeOf n bytes BYTE_BACK)
    (planeOf n bytes BYTE_SLASH)
    (planeOf n bytes BYTE_STAR)
    (planeOf n bytes BYTE_NEWLINE)

/-- One-hot bit-parallel encoding of `n` independent scalar `Lexer` states. -/
def encodeBits (lex : Fin n → Lexer) : Bits n :=
  { code   := bvOfFn (fun j => (lex j).mode == .code)
    single := bvOfFn (fun j => (lex j).mode == .single)
    double := bvOfFn (fun j => (lex j).mode == .double)
    line   := bvOfFn (fun j => (lex j).mode == .line)
    block  := bvOfFn (fun j => (lex j).mode == .block)
    flag   := bvOfFn (fun j => (lex j).flag) }

/-- Every bit of `gate` matches `cond m site v[j] false` for any site `< SITES`. -/
theorem gate_getElem_equiv (n : Nat) (m : Mutant) (site : Nat) (hsite : site < SITES)
    (v : BitVec n) (j : Nat) (hj : j < n) :
    (gate (planOfMutant n m) site v)[j] = cond m site v[j] false := by
  cases m with
  | mk msite mchange =>
    simp only [gate, planOfMutant, cond, BitVec.getElem_xor, BitVec.getElem_and]
    by_cases hms : msite = site
    · subst hms
      cases mchange <;>
        simp [hsite, BitVec.getElem_not, BitVec.getElem_zero]
    · have hne : (msite == site) = false := beq_false_of_ne hms
      have hne' : (msite != site) = true := by simp [bne, hne]
      simp [hne, hne', BitVec.getElem_not, BitVec.getElem_zero]

/-- Every bit of `gateOr` matches `cond m site v[j] w[j]` for any site `< SITES`. -/
theorem gateOr_getElem_equiv (n : Nat) (m : Mutant) (site : Nat) (hsite : site < SITES)
    (v w : BitVec n) (j : Nat) (hj : j < n) :
    (gateOr (planOfMutant n m) site v w)[j] = cond m site v[j] w[j] := by
  cases m with
  | mk msite mchange =>
    simp only [gateOr, planOfMutant, cond, BitVec.getElem_xor, BitVec.getElem_and]
    by_cases hms : msite = site
    · subst hms
      cases mchange <;>
        simp [hsite, BitVec.getElem_not, BitVec.getElem_zero]
    · have hne : (msite == site) = false := beq_false_of_ne hms
      have hne' : (msite != site) = true := by simp [bne, hne]
      simp [hne, hne', BitVec.getElem_not, BitVec.getElem_zero]

private theorem bit_step_code_equiv (c0 c1 c2 c3 c4 c5 : Bool) :
    let toS := c0
    let l1 := !c0
    let toD := l1 && c1
    let l2 := l1 && !c1
    let atSl := l2 && c2
    let l3 := l2 && !c2
    let toL := atSl && c3
    let toB := l3 && c4 && c5
    let cf := atSl && !c3
    let stays := !(toS || toD || toL || toB)
    let sc : Lexer :=
      match
        (if c0 then (Mode.single, false)
         else if c1 then (Mode.double, false)
         else if c2 then (if c3 then (Mode.line, false) else (Mode.code, true))
         else if c4 && c5 then (Mode.block, false)
         else (Mode.code, false)) with
      | (nextMode, nextFlag) => { mode := nextMode, flag := nextFlag }
    stays = (sc.mode == .code) ∧
    toS = (sc.mode == .single) ∧
    toD = (sc.mode == .double) ∧
    toL = (sc.mode == .line) ∧
    toB = (sc.mode == .block) ∧
    cf = sc.flag := by
  cases c0 <;> cases c1 <;> cases c2 <;> cases c3 <;> cases c4 <;> cases c5 <;> decide

private theorem bit_step_single_equiv (c6 c7 c8 c9 : Bool) :
    let openS := !c6
    let sf := openS && c7
    let se := openS && !c7 && (c8 || c9)
    let sc : Lexer :=
      match
        (if c6 then (Mode.single, false)
         else if c7 then (Mode.single, true)
         else if c8 || c9 then (Mode.code, false)
         else (Mode.single, false)) with
      | (nextMode, nextFlag) => { mode := nextMode, flag := nextFlag }
    se = (sc.mode == .code) ∧
    (!se) = (sc.mode == .single) ∧
    false = (sc.mode == .double) ∧
    false = (sc.mode == .line) ∧
    false = (sc.mode == .block) ∧
    sf = sc.flag := by
  cases c6 <;> cases c7 <;> cases c8 <;> cases c9 <;> decide

private theorem bit_step_double_equiv (c10 c11 c12 c13 : Bool) :
    let openD := !c10
    let df := openD && c11
    let de := openD && !c11 && (c12 || c13)
    let sc : Lexer :=
      match
        (if c10 then (Mode.double, false)
         else if c11 then (Mode.double, true)
         else if c12 || c13 then (Mode.code, false)
         else (Mode.double, false)) with
      | (nextMode, nextFlag) => { mode := nextMode, flag := nextFlag }
    de = (sc.mode == .code) ∧
    false = (sc.mode == .single) ∧
    (!de) = (sc.mode == .double) ∧
    false = (sc.mode == .line) ∧
    false = (sc.mode == .block) ∧
    df = sc.flag := by
  cases c10 <;> cases c11 <;> cases c12 <;> cases c13 <;> decide

private theorem bit_step_line_equiv (c14 : Bool) :
    let sc : Lexer :=
      match (if c14 then (Mode.code, false) else (Mode.line, false)) with
      | (nextMode, nextFlag) => { mode := nextMode, flag := nextFlag }
    c14 = (sc.mode == .code) ∧
    false = (sc.mode == .single) ∧
    false = (sc.mode == .double) ∧
    (!c14) = (sc.mode == .line) ∧
    false = (sc.mode == .block) ∧
    false = sc.flag := by
  cases c14 <;> decide

private theorem bit_step_block_equiv (c15 c16 c17 : Bool) :
    let be := c15 && c16
    let bf := !be && c17
    let sc : Lexer :=
      match (if c15 && c16 then (Mode.code, false) else (Mode.block, c17)) with
      | (nextMode, nextFlag) => { mode := nextMode, flag := nextFlag }
    be = (sc.mode == .code) ∧
    false = (sc.mode == .single) ∧
    false = (sc.mode == .double) ∧
    false = (sc.mode == .line) ∧
    (!be) = (sc.mode == .block) ∧
    bf = sc.flag := by
  cases c15 <;> cases c16 <;> cases c17 <;> decide

private theorem planeOf_getElem (n : Nat) (bytes : Fin n → BitVec 8) (target : BitVec 8)
    (j : Nat) (hj : j < n) :
    (planeOf n bytes target)[j] = (bytes ⟨j, hj⟩ == target) := by
  unfold planeOf
  exact bvOfFn_getElem _ j hj

/--
  Universal single-step equivalence theorem:
  For ALL bit widths `n`, ALL mutants `m`, ALL lexer vectors `lex`, and ALL input byte vectors `bytes`,
  Blood's SIMD `stepBits` produces the exact same next state encoding AND exact same output bit-vector
  as the scalar `lexStep`.
-/
theorem stepBits_equiv_scalar (n : Nat) (m : Mutant) (lex : Fin n → Lexer)
    (bytes : Fin n → BitVec 8) :
    let res := stepBitsBytes n m (encodeBits lex) bytes
    res.1 = encodeBits (fun j => (lexStep (lex j) (bytes j) m).1) ∧
    res.2 = bvOfFn (fun j => (lexStep (lex j) (bytes j) m).2) := by
  have hbits : ∀ (j : Nat) (hj : j < n),
      let res := stepBitsBytes n m (encodeBits lex) bytes
      let sc := (lexStep (lex ⟨j, hj⟩) (bytes ⟨j, hj⟩) m).1
      res.1.code[j]   = (sc.mode == .code) ∧
      res.1.single[j] = (sc.mode == .single) ∧
      res.1.double[j] = (sc.mode == .double) ∧
      res.1.line[j]   = (sc.mode == .line) ∧
      res.1.block[j]  = (sc.mode == .block) ∧
      res.1.flag[j]   = sc.flag := by
    intro j hj
    dsimp only [stepBitsBytes, stepBits, encodeBits, lexStep]
    simp only [BitVec.getElem_or, BitVec.getElem_and, BitVec.getElem_not,
      bvOfFn_getElem,
      gate_getElem_equiv n m SECOND_SLASH (by decide),
      gate_getElem_equiv n m AFTER_SLASH (by decide),
      gate_getElem_equiv n m SINGLE_ESCAPED (by decide),
      gate_getElem_equiv n m SINGLE_NEWLINE (by decide),
      gate_getElem_equiv n m DOUBLE_ESCAPED (by decide),
      gate_getElem_equiv n m DOUBLE_ESCAPE (by decide),
      gate_getElem_equiv n m DOUBLE_CLOSE (by decide),
      gate_getElem_equiv n m DOUBLE_NEWLINE (by decide),
      gate_getElem_equiv n m LINE_END (by decide),
      gate_getElem_equiv n m AFTER_STAR (by decide),
      gate_getElem_equiv n m STAR (by decide),
      gateOr_getElem_equiv n m OPEN_SINGLE (by decide),
      gateOr_getElem_equiv n m OPEN_DOUBLE (by decide),
      gateOr_getElem_equiv n m SLASH (by decide),
      gateOr_getElem_equiv n m OPEN_BLOCK (by decide),
      gateOr_getElem_equiv n m SINGLE_ESCAPE (by decide),
      gateOr_getElem_equiv n m SINGLE_CLOSE (by decide),
      gateOr_getElem_equiv n m CLOSE_BLOCK (by decide),
      planeOf_getElem]
    cases hmode : (lex ⟨j, hj⟩).mode
    · simp only [beq_self_eq_true, reduceCtorEq, Bool.false_and, Bool.and_false,
        Bool.or_false, Bool.false_or, Bool.true_and, beq_false_of_ne (by decide : Mode.code ≠ Mode.single),
        beq_false_of_ne (by decide : Mode.code ≠ Mode.double),
        beq_false_of_ne (by decide : Mode.code ≠ Mode.line),
        beq_false_of_ne (by decide : Mode.code ≠ Mode.block)]
      exact bit_step_code_equiv
        (cond m OPEN_SINGLE (bytes ⟨j, hj⟩ == BYTE_QUOTE1) (bytes ⟨j, hj⟩ == BYTE_QUOTE2))
        (cond m OPEN_DOUBLE (bytes ⟨j, hj⟩ == BYTE_QUOTE2) (bytes ⟨j, hj⟩ == BYTE_QUOTE1))
        (cond m SLASH (bytes ⟨j, hj⟩ == BYTE_SLASH) (bytes ⟨j, hj⟩ == BYTE_BACK))
        (cond m SECOND_SLASH (lex ⟨j, hj⟩).flag false)
        (cond m AFTER_SLASH (lex ⟨j, hj⟩).flag false)
        (cond m OPEN_BLOCK (bytes ⟨j, hj⟩ == BYTE_STAR) (bytes ⟨j, hj⟩ == BYTE_SLASH))
    · simp only [beq_self_eq_true, reduceCtorEq, Bool.false_and, Bool.and_false,
        Bool.or_false, Bool.false_or, Bool.true_and, beq_false_of_ne (by decide : Mode.single ≠ Mode.code),
        beq_false_of_ne (by decide : Mode.single ≠ Mode.double),
        beq_false_of_ne (by decide : Mode.single ≠ Mode.line),
        beq_false_of_ne (by decide : Mode.single ≠ Mode.block)]
      exact bit_step_single_equiv
        (cond m SINGLE_ESCAPED (lex ⟨j, hj⟩).flag false)
        (cond m SINGLE_ESCAPE (bytes ⟨j, hj⟩ == BYTE_BACK) (bytes ⟨j, hj⟩ == BYTE_SLASH))
        (cond m SINGLE_CLOSE (bytes ⟨j, hj⟩ == BYTE_QUOTE1) (bytes ⟨j, hj⟩ == BYTE_QUOTE2))
        (cond m SINGLE_NEWLINE (bytes ⟨j, hj⟩ == BYTE_NEWLINE) false)
    · simp only [beq_self_eq_true, reduceCtorEq, Bool.false_and, Bool.and_false,
        Bool.or_false, Bool.false_or, Bool.true_and, beq_false_of_ne (by decide : Mode.double ≠ Mode.code),
        beq_false_of_ne (by decide : Mode.double ≠ Mode.single),
        beq_false_of_ne (by decide : Mode.double ≠ Mode.line),
        beq_false_of_ne (by decide : Mode.double ≠ Mode.block)]
      exact bit_step_double_equiv
        (cond m DOUBLE_ESCAPED (lex ⟨j, hj⟩).flag false)
        (cond m DOUBLE_ESCAPE (bytes ⟨j, hj⟩ == BYTE_BACK) false)
        (cond m DOUBLE_CLOSE (bytes ⟨j, hj⟩ == BYTE_QUOTE2) false)
        (cond m DOUBLE_NEWLINE (bytes ⟨j, hj⟩ == BYTE_NEWLINE) false)
    · simp only [beq_self_eq_true, reduceCtorEq, Bool.false_and, Bool.and_false,
        Bool.or_false, Bool.false_or, Bool.true_and, beq_false_of_ne (by decide : Mode.line ≠ Mode.code),
        beq_false_of_ne (by decide : Mode.line ≠ Mode.single),
        beq_false_of_ne (by decide : Mode.line ≠ Mode.double),
        beq_false_of_ne (by decide : Mode.line ≠ Mode.block)]
      exact bit_step_line_equiv (cond m LINE_END (bytes ⟨j, hj⟩ == BYTE_NEWLINE) false)
    · simp only [beq_self_eq_true, reduceCtorEq, Bool.false_and, Bool.and_false,
        Bool.or_false, Bool.false_or, Bool.true_and, beq_false_of_ne (by decide : Mode.block ≠ Mode.code),
        beq_false_of_ne (by decide : Mode.block ≠ Mode.single),
        beq_false_of_ne (by decide : Mode.block ≠ Mode.double),
        beq_false_of_ne (by decide : Mode.block ≠ Mode.line)]
      exact bit_step_block_equiv
        (cond m AFTER_STAR (lex ⟨j, hj⟩).flag false)
        (cond m CLOSE_BLOCK (bytes ⟨j, hj⟩ == BYTE_SLASH) (bytes ⟨j, hj⟩ == BYTE_STAR))
        (cond m STAR (bytes ⟨j, hj⟩ == BYTE_STAR) false)
  constructor
  · cases hres : stepBitsBytes n m (encodeBits lex) bytes with
    | mk nb out =>
      cases nb with
      | mk c si db li bl fl =>
        dsimp only [encodeBits]
        congr 1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).2.1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).2.2.1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).2.2.2.1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).2.2.2.2.1
        · apply bvEqOfGetElem; intro j hj; rw [bvOfFn_getElem]; simpa [hres] using (hbits j hj).2.2.2.2.2
  · apply bvEqOfGetElem
    intro j hj
    have hcode : (stepBitsBytes n m (encodeBits lex) bytes).1.code[j] =
        ((lexStep (lex ⟨j, hj⟩) (bytes ⟨j, hj⟩) m).1.mode == .code) := (hbits j hj).1
    dsimp only [stepBitsBytes, stepBits] at hcode ⊢
    rw [gate_getElem_equiv n m PLAIN (by decide) _ j hj, hcode, bvOfFn_getElem]
    rfl

/-- `startBits n` equals the one-hot encoding of `n` fresh `newLexer` instances. -/
theorem startBits_eq_encodeBits (n : Nat) :
    startBits n = encodeBits (fun _ : Fin n => newLexer) := by
  dsimp only [startBits, encodeBits, newLexer]
  congr 1 <;> (apply bvEqOfGetElem; intro j hj; simp [bvOfFn_getElem, BitVec.getElem_not, BitVec.getElem_zero])

/-- Multi-step SIMD execution over an arbitrary trace of input byte-vectors. -/
def runSimdTrace (n : Nat) (m : Mutant) (s : Bits n) :
    List (Fin n → BitVec 8) → Bits n × List (BitVec n)
  | [] => (s, [])
  | b :: rest =>
    let (s', out) := stepBitsBytes n m s b
    let (sFinal, outs) := runSimdTrace n m s' rest
    (sFinal, out :: outs)

/-- Multi-step scalar execution over an arbitrary trace of input byte-vectors. -/
def runScalarTrace (n : Nat) (m : Mutant) (lex : Fin n → Lexer) :
    List (Fin n → BitVec 8) → (Fin n → Lexer) × List (BitVec n)
  | [] => (lex, [])
  | b :: rest =>
    let lex' := fun j => (lexStep (lex j) (b j) m).1
    let out := bvOfFn (fun j => (lexStep (lex j) (b j) m).2)
    let (lexFinal, outs) := runScalarTrace n m lex' rest
    (lexFinal, out :: outs)

/-- Universal trace equivalence by induction on arbitrary trace length. -/
theorem runSimdTrace_equiv_scalar (n : Nat) (m : Mutant)
    (lex : Fin n → Lexer) (trace : List (Fin n → BitVec 8)) :
    let simd := runSimdTrace n m (encodeBits lex) trace
    let scal := runScalarTrace n m lex trace
    simd.1 = encodeBits scal.1 ∧ simd.2 = scal.2 := by
  induction trace generalizing lex with
  | nil => simp [runSimdTrace, runScalarTrace]
  | cons b rest ih =>
    have hstep := stepBits_equiv_scalar n m lex b
    simp only [runSimdTrace, runScalarTrace]
    rw [hstep.1, hstep.2]
    have hrest := ih (fun j => (lexStep (lex j) (b j) m).1)
    exact ⟨hrest.1, congrArg (bvOfFn (fun j => (lexStep (lex j) (b j) m).2) :: ·) hrest.2⟩

/--
  Full 64-lane × 8-test (`simd<u8, 64>` = 512 parallel pairs) corollary:
  Starting from `startBits 8` / `newLexer`, `lanes_that_differ` (`kernel.blood:168-183`) is
  universally `0` for EVERY 64-mutant schedule and EVERY test suite of arbitrary length.
-/
theorem simd64x8_zero_diff (mutants : Fin 64 → Mutant) (trace : List (Fin 8 → BitVec 8))
    (k : Fin 64) :
    (runSimdTrace 8 (mutants k) (startBits 8) trace).2 =
    (runScalarTrace 8 (mutants k) (fun _ => newLexer) trace).2 := by
  rw [startBits_eq_encodeBits 8]
  exact (runSimdTrace_equiv_scalar 8 (mutants k) (fun _ => newLexer) trace).2

end FormalLean.BloodSimdMutants
