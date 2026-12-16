// live-promotion: the release machine with all 7 LIVE-safety invariants, a THREE-LEVEL kill switch, and the three
// preflight guards modelled as state: the generation fence (a swap plan for generation g is refused once g <= the
// applied generation), the drift cap (too many unshipped commits refuse the swap) and flag parity (DEV running a flag
// LIVE never sets refuses the swap). One liveness property: every release that went LIVE ends, confirmed or rolled back.
// A release targets one backend and one brand. The kill switch is { global, backends, brands }; it is ACTIVE for the
// release when global is on, or its target backend is in backends, or its target brand is in brands (a level naming
// ANOTHER backend or brand does not bite). An active switch refuses every FORWARD move (migrate, beginSwap,
// completeSwap, confirm) and never refuses a way back (WAYS_BACK: rollback, abortSwap). setKillSwitch (the release
// config changing) may happen in any state, mid-swap included; abortSwap is how a swap caught by it lets its calls go.
//   inv_killswitch_3level_never_blocks_rollback   each way back is enabled exactly as it is with every level off
//   inv_killswitch_3level_blocks_forward          no forward move was taken while active; none is enabled while active
// Bound to code: deploy/release-gate.ts. formal/release-trace-replay.ts replays the traces state for state, `en` for `en`, and
// in every state checks the code's kill-sensitive events under a dozen configs against enKilled / enClear.
// Keep HB_LIMIT, KINDS, FORWARD, WAYS_BACK and TARGET equal to the code's (a test compares them).
module live_promotion {
  type KillSwitch = { global: bool, backends: Set[str], brands: Set[str] }
  type Target = { backend: str, brand: str }
  type State = {
    dev: int, live: int, lastGood: int,
    passed: Set[int], walked: Set[int], backups: Set[int], migrated: Set[int], bad: Set[int],
    showOn: bool, frozen: bool, swapping: bool, held: bool, watching: bool, hbSeen: bool, hbAge: int,
    movedDuringShow: bool, movedWhileFrozen: bool, migratedWithoutBackup: bool, refusedDuringSwap: bool,
    target: Target, killSwitch: KillSwitch, forwardWhileKilled: bool,
    planGen: int, appliedGen: int, drift: int, flagDrift: bool, staleSwap: bool, driftSwap: bool, paritySwap: bool,
  }
  type Act = { kind: str, sha: int, ks: KillSwitch }

  pure val SHAS: Set[int] = Set(1, 2, 3, 4)
  pure val HB_LIMIT = 3
  // Unshipped commits the model allows before the swap is refused (the code's caps are larger; the shape is the same).
  pure val DRIFT_CAP = 2
  pure val KINDS: Set[str] = Set("shipDev", "checksPass", "staffWalk", "startShow", "endShow", "lift", "freeze", "backup", "migrate", "beginSwap", "callArrives", "completeSwap", "abortSwap", "heartbeat", "tick", "confirm", "rollback", "setKillSwitch", "plan", "replayPlan", "commit", "flagDiverge", "flagAlign")
  // The environment's preflight events: a plan recomputed or a stale one replayed, trunk moving ahead, a DEV flag.
  pure val PREFLIGHT: Set[str] = Set("plan", "replayPlan", "commit", "flagDiverge", "flagAlign")
  pure val FORWARD: Set[str] = Set("migrate", "beginSwap", "completeSwap", "confirm")
  pure val WAYS_BACK: Set[str] = Set("rollback", "abortSwap")
  pure val TARGET: Target = { backend: "api", brand: "acme" }
  pure val KILL_OFF: KillSwitch = { global: false, backends: Set(), brands: Set() }
  // The configs the environment may load: each level alone, a level naming ANOTHER backend or brand (which must not
  // bite this release), all off and all on. Half are active for TARGET, so promotions and kills both happen.
  pure val KILL_CONFIGS: Set[KillSwitch] = Set(
    KILL_OFF,
    { global: true, backends: Set(), brands: Set() },
    { global: false, backends: Set("api"), brands: Set() },
    { global: false, backends: Set("worker"), brands: Set() },
    { global: false, backends: Set(), brands: Set("acme") },
    { global: false, backends: Set(), brands: Set("globex") },
    { global: false, backends: Set("worker"), brands: Set("globex") },
    { global: true, backends: Set("api", "worker"), brands: Set("acme", "globex") },
  )

  pure val INIT: State = {
    dev: 0, live: 0, lastGood: 0,
    passed: Set(0), walked: Set(0), backups: Set(0), migrated: Set(0), bad: Set(),
    showOn: false, frozen: true, swapping: false, held: false, watching: false, hbSeen: false, hbAge: 0,
    movedDuringShow: false, movedWhileFrozen: false, migratedWithoutBackup: false, refusedDuringSwap: false,
    target: TARGET, killSwitch: KILL_OFF, forwardWhileKilled: false,
    planGen: 1, appliedGen: 0, drift: 0, flagDrift: false, staleSwap: false, driftSwap: false, paritySwap: false,
  }

  pure def killed(s: State): bool =
    s.killSwitch.global or s.killSwitch.backends.contains(s.target.backend) or s.killSwitch.brands.contains(s.target.brand)
  pure def quiet(s: State): bool = not(s.frozen) and not(s.showOn) and not(s.swapping)
  pure def proven(s: State): bool = s.passed.contains(s.dev) and s.walked.contains(s.dev)
  pure def fenceOk(s: State): bool = s.planGen > s.appliedGen
  pure def driftOk(s: State): bool = s.drift <= DRIFT_CAP
  pure def parityOk(s: State): bool = not(s.flagDrift)

  pure def guard(k: str, s: State): bool =
    if (k == "shipDev") not(s.swapping)
    else if (k == "checksPass") true
    else if (k == "staffWalk") s.passed.contains(s.dev)
    else if (k == "startShow") not(s.showOn) and not(s.swapping)
    else if (k == "endShow") s.showOn
    else if (k == "lift") s.frozen
    else if (k == "freeze") not(s.frozen) and not(s.swapping)
    else if (k == "backup") quiet(s) and s.dev != s.live and proven(s) and not(s.backups.contains(s.dev))
    else if (k == "migrate") not(killed(s)) and quiet(s) and s.dev != s.live and not(s.migrated.contains(s.dev)) and s.backups.contains(s.dev)
    else if (k == "beginSwap") not(killed(s)) and quiet(s) and fenceOk(s) and not(s.watching) and s.dev != s.live and proven(s) and not(s.bad.contains(s.dev)) and s.migrated.contains(s.dev) and driftOk(s) and parityOk(s)
    else if (k == "callArrives") true
    else if (k == "completeSwap") not(killed(s)) and s.swapping
    else if (k == "abortSwap") s.swapping
    else if (k == "heartbeat") s.watching
    else if (k == "tick") s.watching and s.hbAge < HB_LIMIT
    else if (k == "confirm") not(killed(s)) and s.watching and s.hbSeen and not(s.swapping)
    else if (k == "rollback") not(s.swapping) and s.live != s.lastGood and (not(s.showOn) or (s.watching and s.hbAge >= HB_LIMIT))
    else if (k == "setKillSwitch") true
    else if (k == "plan") not(s.swapping)
    else if (k == "replayPlan") true
    else if (k == "commit") s.drift <= DRIFT_CAP
    else if (k == "flagDiverge") not(s.flagDrift)
    else if (k == "flagAlign") s.flagDrift
    else false

  // History: a forward move taken while the switch was active (the guards make it impossible; a broken gate does not).
  pure def fwd(k: str, s: State): bool = s.forwardWhileKilled or (FORWARD.contains(k) and killed(s))

  pure def trans(k: str, sha: int, ks: KillSwitch, s: State): State =
    if (k == "shipDev") { ...s, dev: sha, drift: 0 }
    else if (k == "checksPass") { ...s, passed: s.passed.union(Set(s.dev)) }
    else if (k == "staffWalk") { ...s, walked: s.walked.union(Set(s.dev)) }
    else if (k == "startShow") { ...s, showOn: true }
    else if (k == "endShow") { ...s, showOn: false }
    else if (k == "lift") { ...s, frozen: false }
    else if (k == "freeze") { ...s, frozen: true }
    else if (k == "backup") { ...s, backups: s.backups.union(Set(s.dev)) }
    else if (k == "migrate") {
      ...s, migrated: s.migrated.union(Set(s.dev)), migratedWithoutBackup: s.migratedWithoutBackup or not(s.backups.contains(s.dev)),
      forwardWhileKilled: fwd(k, s),
    }
    else if (k == "beginSwap") {
      ...s, swapping: true, held: true, forwardWhileKilled: fwd(k, s),
      staleSwap: s.staleSwap or not(fenceOk(s)), driftSwap: s.driftSwap or not(driftOk(s)), paritySwap: s.paritySwap or not(parityOk(s)),
    }
    else if (k == "callArrives") { ...s, refusedDuringSwap: s.refusedDuringSwap or (s.swapping and not(s.held)) }
    else if (k == "completeSwap") {
      ...s, live: s.dev, lastGood: s.live, swapping: false, held: false, watching: true, hbSeen: false, hbAge: 0,
      movedDuringShow: s.movedDuringShow or s.showOn, movedWhileFrozen: s.movedWhileFrozen or s.frozen,
      forwardWhileKilled: fwd(k, s), appliedGen: s.planGen, planGen: s.planGen + 1, drift: 0,
    }
    else if (k == "abortSwap") { ...s, swapping: false, held: false }
    else if (k == "heartbeat") { ...s, hbSeen: true, hbAge: 0 }
    else if (k == "tick") { ...s, hbAge: s.hbAge + 1 }
    else if (k == "confirm") { ...s, lastGood: s.live, watching: false, hbSeen: false, hbAge: 0, forwardWhileKilled: fwd(k, s) }
    else if (k == "rollback") { ...s, live: s.lastGood, watching: false, hbSeen: false, hbAge: 0, bad: s.bad.union(Set(s.live)) }
    else if (k == "setKillSwitch") { ...s, killSwitch: ks }
    else if (k == "plan") { ...s, planGen: s.appliedGen + 1 }
    else if (k == "replayPlan") { ...s, planGen: s.appliedGen }
    else if (k == "commit") { ...s, drift: s.drift + 1 }
    else if (k == "flagDiverge") { ...s, flagDrift: true }
    else if (k == "flagAlign") { ...s, flagDrift: false }
    else s

  pure def enabledKinds(s: State): Set[str] = KINDS.filter(k => guard(k, s))
  // Counterfactual enabledness, recorded in every state: the kill-sensitive events enabled with the switch ACTIVE for
  // the target (enKilled) and with it clear (enClear). `guard` reads the switch only through `killed` (a binding test
  // holds it to that), so these two sets say what the spec enables under EVERY config; the replay asks the code under
  // a dozen configs in every state, not only under the ones the trace happened to load.
  pure val KILL_SENSITIVE: Set[str] = FORWARD.union(WAYS_BACK)
  pure val KILL_ANY: KillSwitch = { global: true, backends: Set(), brands: Set() }
  pure def sensitiveUnder(s: State, ks: KillSwitch): Set[str] = KILL_SENSITIVE.filter(k => guard(k, { ...s, killSwitch: ks }))

  var st: State
  var lastAction: Act
  var en: Set[str]
  var enKilled: Set[str]
  var enClear: Set[str]

  action init = all {
    st' = INIT,
    lastAction' = { kind: "init", sha: 0, ks: KILL_OFF },
    en' = enabledKinds(INIT),
    enKilled' = sensitiveUnder(INIT, KILL_ANY),
    enClear' = sensitiveUnder(INIT, KILL_OFF),
  }

  // One transition; the environment may load any config in `configs`.
  action stepWith(configs: Set[KillSwitch], kinds: Set[str]): bool = {
    nondet k = kinds.oneOf()
    nondet sha = SHAS.oneOf()
    nondet ks = configs.oneOf()
    val nx = trans(k, sha, ks, st)
    all {
      guard(k, st),
      st' = nx,
      lastAction' = { kind: k, sha: sha, ks: ks },
      en' = enabledKinds(nx),
      enKilled' = sensitiveUnder(nx, KILL_ANY),
      enClear' = sensitiveUnder(nx, KILL_OFF),
    }
  }
  action step = stepWith(KILL_CONFIGS, KINDS)
  // Witness search without the preflight noise (a subset of step's transitions, so every trace is a trace of step).
  action stepCore = stepWith(KILL_CONFIGS, KINDS.exclude(PREFLIGHT))
  action stepReplay = stepWith(KILL_CONFIGS, KINDS.exclude(PREFLIGHT).union(Set("replayPlan")))
  action stepCommit = stepWith(KILL_CONFIGS, KINDS.exclude(PREFLIGHT).union(Set("commit")))
  action stepFlag = stepWith(KILL_CONFIGS, KINDS.exclude(PREFLIGHT).union(Set("flagDiverge")))
  // Directed search, for witness generation only (`quint run --step=...`): the same transitions as `step` with the
  // environment's choice of config narrowed to all-off or one level alone. Every trace they produce is a trace of
  // `step`, so the replay binds it to the code exactly as it binds the random ones.
  action stepGlobalOnly = stepWith(Set(KILL_OFF, { global: true, backends: Set(), brands: Set() }), KINDS.exclude(PREFLIGHT))
  action stepBackendOnly = stepWith(Set(KILL_OFF, { global: false, backends: Set("api"), brands: Set() }), KINDS.exclude(PREFLIGHT))
  action stepBrandOnly = stepWith(Set(KILL_OFF, { global: false, backends: Set(), brands: Set("acme") }), KINDS.exclude(PREFLIGHT))

  // The 7 v1 invariants, unchanged.
  val liveIsProven = st.passed.contains(st.live) and st.walked.contains(st.live)
  val lastGoodIsProven = st.passed.contains(st.lastGood) and st.walked.contains(st.lastGood)
  val neverDuringShow = not(st.movedDuringShow)
  val neverWhileFrozen = not(st.movedWhileFrozen)
  val backupBeforeMigrate = not(st.migratedWithoutBackup)
  val noRefusedCallDuringSwap = not(st.refusedDuringSwap)
  val creatorHeartbeat60sOrRollback = not(st.watching) or st.hbAge <= HB_LIMIT
  // The two kill-switch invariants.
  val inv_killswitch_3level_never_blocks_rollback = WAYS_BACK.forall(k => guard(k, st) == guard(k, { ...st, killSwitch: KILL_OFF }))
  val inv_killswitch_3level_blocks_forward = not(st.forwardWhileKilled) and (not(killed(st)) or FORWARD.forall(k => not(guard(k, st))))
  // The three preflight guards, inside the model: no swap ever began on a stale plan, over the drift cap or with DEV
  // running a flag LIVE never sets.
  val generationFence = not(st.staleSwap)
  val driftCap = not(st.driftSwap)
  val flagParity = not(st.paritySwap)
  // Liveness, as a state property simulation can check: a swap can always be aborted, and a watched release always has
  // its way back open once no show is on or the creator has been silent for the whole window, whatever the kill
  // switch or the fence say. This is the enabling condition the temporal property below rests on.
  val releaseCanEnd = (not(st.swapping) or guard("abortSwap", st)) and (not(st.watching) or (st.showOn and st.hbAge < HB_LIMIT) or guard("rollback", st))
  val inv = liveIsProven and lastGoodIsProven and neverDuringShow and neverWhileFrozen and backupBeforeMigrate and noRefusedCallDuringSwap and creatorHeartbeat60sOrRollback and inv_killswitch_3level_never_blocks_rollback and inv_killswitch_3level_blocks_forward and generationFence and driftCap and flagParity and releaseCanEnd

  // inv at every depth, not only within --max-steps (quint-verify-gate.ts --inductive=indInv,indInit): INIT satisfies
  // indInv, and from any state indInv admits (indInit) inv holds and every step keeps indInv. indInv is inv over any
  // state plus what the guards keep true across a swap (DEV proven, no show, not frozen, calls held, not watched, DEV
  // not LIVE) and a watch (no swap, LIVE not lastGood). A step reads each Set[int] only at dev, live, lastGood and sha,
  // so sets of at most 4 elements (generate(4)) stand for every state.
  pure def invOn(s: State): bool = all {
    proven({ ...s, dev: s.live }), proven({ ...s, dev: s.lastGood }),
    not(s.movedDuringShow), not(s.movedWhileFrozen), not(s.migratedWithoutBackup), not(s.refusedDuringSwap),
    not(s.watching) or s.hbAge <= HB_LIMIT,
    WAYS_BACK.forall(k => guard(k, s) == guard(k, { ...s, killSwitch: KILL_OFF })),
    not(s.forwardWhileKilled), not(killed(s)) or FORWARD.forall(k => not(guard(k, s))),
    not(s.staleSwap), not(s.driftSwap), not(s.paritySwap),
    not(s.swapping) or guard("abortSwap", s),
    not(s.watching) or (s.showOn and s.hbAge < HB_LIMIT) or guard("rollback", s),
  }
  pure def indInvOn(s: State): bool = all {
    invOn(s), s.target == TARGET, KILL_CONFIGS.contains(s.killSwitch),
    s.swapping implies all { proven(s), not(s.showOn), not(s.frozen), s.held, not(s.watching), s.dev != s.live },
    s.watching implies all { not(s.swapping), s.live != s.lastGood },
  }
  val indInv = indInvOn(st)
  action indInit = {
    nondet s: State = apalache::generate(4)
    nondet a: Act = apalache::generate(2)
    all {
      indInvOn(s), st' = s, lastAction' = a,
      en' = enabledKinds(s), enKilled' = sensitiveUnder(s, KILL_ANY), enClear' = sensitiveUnder(s, KILL_OFF),
    }
  }

  // Liveness proper (temporal; `quint verify --temporal releaseEnds` with Apalache, which needs a JDK: the heavy CI job
  // runs it). Assumptions: shows end (no show lasts forever) and the way out of a watched release is strongly fair.
  // Then every release that went LIVE is eventually confirmed or rolled back: nothing hangs in `watching`.
  action endRelease = {
    nondet k = Set("confirm", "rollback").oneOf()
    val nx = trans(k, 0, KILL_OFF, st)
    all { guard(k, st), st' = nx, lastAction' = { kind: k, sha: 0, ks: KILL_OFF }, en' = enabledKinds(nx), enKilled' = sensitiveUnder(nx, KILL_ANY), enClear' = sensitiveUnder(nx, KILL_OFF) }
  }
  temporal releaseEnds = (strongFair(endRelease, (st, lastAction, en, enKilled, enClear)) and always(eventually(not(st.showOn)))) implies always(st.watching implies eventually(not(st.watching)))

  // Witnesses: each is FALSE once its milestone is reached, so `quint run --invariant=<w>` prints a trace that reaches it.
  val wPromoted = st.live == 0
  val wConfirmed = st.lastGood == 0
  val wRolledBack = size(st.bad) == 0
  val wHeartbeatSilence = not(st.watching and st.hbAge == HB_LIMIT)
  // v2: the way back taken under each level ALONE, a swap aborted under the switch, and a swap completed while a level
  // named ANOTHER backend, or ANOTHER brand (the switch did not bite a release it does not name).
  val wRollbackUnderGlobal = not(lastAction.kind == "rollback" and st.killSwitch.global)
  val wRollbackUnderBackend = not(lastAction.kind == "rollback" and not(st.killSwitch.global) and st.killSwitch.backends.contains(st.target.backend) and not(st.killSwitch.brands.contains(st.target.brand)))
  val wRollbackUnderBrand = not(lastAction.kind == "rollback" and not(st.killSwitch.global) and not(st.killSwitch.backends.contains(st.target.backend)) and st.killSwitch.brands.contains(st.target.brand))
  val wAbortUnderKill = not(lastAction.kind == "abortSwap" and killed(st))
  val wOtherBackendDoesNotBite = not(lastAction.kind == "completeSwap" and st.killSwitch.backends.contains("worker"))
  val wOtherBrandDoesNotBite = not(lastAction.kind == "completeSwap" and st.killSwitch.brands.contains("globex"))
  // Each preflight guard is the ONLY thing holding a swap back: everything else would let beginSwap through.
  pure def readyBut(s: State): bool = not(killed(s)) and quiet(s) and not(s.watching) and s.dev != s.live and proven(s) and not(s.bad.contains(s.dev)) and s.migrated.contains(s.dev)
  val wStalePlanBlocks = not(readyBut(st) and not(fenceOk(st)) and driftOk(st) and parityOk(st))
  val wDriftBlocks = not(readyBut(st) and fenceOk(st) and not(driftOk(st)) and parityOk(st))
  val wFlagBlocks = not(readyBut(st) and fenceOk(st) and driftOk(st) and not(parityOk(st)))
}
