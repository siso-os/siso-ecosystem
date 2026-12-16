// idempotency-ledger: the second machine (P18). The contract's IdempotencyLedger, which the pull-deploy path relies on
// to apply a release key once, and the RetryBudget token bucket every retry draws from, modelled together.
//   begin(k)   a client calls run(k): a fresh key starts running; a running key is a conflict; a done key replays.
//              The ledger holds MAX_KEYS keys (re-audit #3, V13): a fresh key on a full ledger evicts the OLDEST FINISHED key
//              (insertion order, as the code's Map iterates); when every held key is still running, the begin is "full"
//              and nothing is evicted. An in-flight key is never evicted, so a duplicate can never apply alongside it.
//   commit(k)  the running effect for k commits: the box version moves, k is applied once and its value is stored
//   crash(k)   the running effect for k throws before it commits: the key is freed, so the client may retry it
//   acquire(c) a retry spends c tokens (retry 5, timeout 10), or is denied without spending when the bucket is short
//   succeed(s) a success refunds what its retries spent, or SUCCESS_REFUND when it spent none, never above CAPACITY
// Invariants: no key is applied twice unless it was evicted after it finished (applied <= 1 + evictions), a stored value
// is the apply that produced it, the ledger never holds more than MAX_KEYS keys and `order` is exactly the held keys,
// and the bucket stays in [0, CAPACITY]. Every conjunct of `inv` is pinned (packages/teeth/enforcement-locks.ts), and so is
// the induction that proves inv at every depth (indInvOn, indInv, indInit; quint-verify-gate.ts --inductive).
// Bound to code: formal/ledger-trace-replay.ts replays every ITF trace on the real IdempotencyLedger and RetryBudget,
// result for result, and checks the code's size, applies and tokens against the spec's state after every step.
// Keep CAPACITY, RETRY_COST, TIMEOUT_COST and SUCCESS_REFUND equal to LEDGER_BUDGET, and MAX_KEYS to LEDGER_MAX_KEYS, in
// ledger-trace-replay.ts.
module idempotency_ledger {
  type Entry = { st: str, value: int }
  type Act = { kind: str, key: int, cost: int, result: str, value: int }

  pure val KEYS: Set[int] = Set(1, 2, 3)
  pure val CAPACITY = 20
  pure val RETRY_COST = 5
  pure val TIMEOUT_COST = 10
  pure val SUCCESS_REFUND = 1
  pure val MAX_KEYS = 2
  pure val NONE: Entry = { st: "none", value: 0 }

  var ledger: int -> Entry
  var applied: int -> int
  var version: int
  var tokens: int
  var lastAction: Act
  var order: List[int]
  var evicted: int -> int

  action init = all {
    ledger' = KEYS.mapBy(_ => NONE),
    applied' = KEYS.mapBy(_ => 0),
    version' = 0,
    tokens' = CAPACITY,
    lastAction' = { kind: "init", key: 0, cost: 0, result: "", value: 0 },
    order' = List(),
    evicted' = KEYS.mapBy(_ => 0),
  }

  action keepLedger = all { ledger' = ledger, applied' = applied, version' = version, order' = order, evicted' = evicted }

  /** The oldest held key that has finished, or 0 when every held key is still running. */
  def oldestDone(l: int -> Entry, o: List[int]): int = o.foldl(0, (acc, x) => if (acc == 0 and l.get(x).st == "done") x else acc)

  action begin(k: int): bool = {
    val e = ledger.get(k)
    val victim = oldestDone(ledger, order)
    if (e.st == "none" and order.length() < MAX_KEYS) all {
      ledger' = ledger.set(k, { st: "running", value: 0 }), applied' = applied, version' = version, tokens' = tokens,
      order' = order.append(k), evicted' = evicted,
      lastAction' = { kind: "begin", key: k, cost: 0, result: "started", value: 0 },
    } else if (e.st == "none" and victim != 0) all {
      ledger' = ledger.set(victim, NONE).set(k, { st: "running", value: 0 }), applied' = applied, version' = version, tokens' = tokens,
      order' = order.select(x => x != victim).append(k), evicted' = evicted.set(victim, evicted.get(victim) + 1),
      lastAction' = { kind: "begin", key: k, cost: 0, result: "started", value: 0 },
    } else if (e.st == "none") all {
      keepLedger, tokens' = tokens,
      lastAction' = { kind: "begin", key: k, cost: 0, result: "full", value: 0 },
    } else if (e.st == "running") all {
      keepLedger, tokens' = tokens,
      lastAction' = { kind: "begin", key: k, cost: 0, result: "conflict", value: 0 },
    } else all {
      keepLedger, tokens' = tokens,
      lastAction' = { kind: "begin", key: k, cost: 0, result: "replayed", value: e.value },
    }
  }

  action commit(k: int): bool = all {
    ledger.get(k).st == "running",
    version' = version + 1,
    applied' = applied.set(k, applied.get(k) + 1),
    ledger' = ledger.set(k, { st: "done", value: version + 1 }),
    tokens' = tokens, order' = order, evicted' = evicted,
    lastAction' = { kind: "commit", key: k, cost: 0, result: "applied", value: version + 1 },
  }

  action crash(k: int): bool = all {
    ledger.get(k).st == "running",
    ledger' = ledger.set(k, NONE), applied' = applied, version' = version, tokens' = tokens,
    order' = order.select(x => x != k), evicted' = evicted,
    lastAction' = { kind: "crash", key: k, cost: 0, result: "crashed", value: 0 },
  }

  action acquire(c: int): bool = all {
    keepLedger,
    if (c <= tokens) all { tokens' = tokens - c, lastAction' = { kind: "acquire", key: 0, cost: c, result: "granted", value: 0 } }
    else all { tokens' = tokens, lastAction' = { kind: "acquire", key: 0, cost: c, result: "denied", value: 0 } },
  }

  action succeed(spent: int): bool = {
    val refilled = tokens + (if (spent > 0) spent else SUCCESS_REFUND)
    all {
      keepLedger,
      tokens' = if (refilled > CAPACITY) CAPACITY else refilled,
      lastAction' = { kind: "succeed", key: 0, cost: spent, result: "refunded", value: 0 },
    }
  }

  action step = any {
    nondet k = KEYS.oneOf()
    any { begin(k), commit(k), crash(k) },
    nondet c = Set(RETRY_COST, TIMEOUT_COST).oneOf()
    acquire(c),
    nondet s = Set(0, RETRY_COST, TIMEOUT_COST).oneOf()
    succeed(s),
  }

  val noDoubleApply = KEYS.forall(k => applied.get(k) <= 1 + evicted.get(k))
  val storedIsApplied = KEYS.forall(k => ledger.get(k).st == "done" implies
    (applied.get(k) == 1 + evicted.get(k) and ledger.get(k).value >= 1 and ledger.get(k).value <= version))
  val boundedLedger = order.length() <= MAX_KEYS
  val orderIsHeld = KEYS.forall(k => (ledger.get(k).st != "none") iff order.indices().exists(i => order[i] == k))
  val orderDistinct = order.indices().forall(i => order.indices().forall(j => i != j implies order[i] != order[j]))
  val budgetBounded = tokens >= 0 and tokens <= CAPACITY
  val inv = noDoubleApply and storedIsApplied and boundedLedger and orderIsHeld and orderDistinct and budgetBounded

  // inv at every depth, not only within --max-steps (quint-verify-gate.ts --inductive=indInv,indInit): the initial state
  // satisfies indInv, and from any state indInv admits (indInit) inv holds and every step keeps indInv. indInv adds the
  // fact that makes inv inductive: a key is applied once per finished run since its last eviction (applied = evicted +
  // done). indInit builds every such state: maps over KEYS and lists of at most MAX_KEYS keys, with any integers.
  pure val STATES = Set("none", "running", "done")
  pure val ORDERS: Set[List[int]] = Set(List()).union(KEYS.map(a => List(a))).union(
    tuples(KEYS, KEYS).filter(((a, b)) => a != b).map(((a, b)) => List(a, b)))
  pure def indInvOn(l: int -> Entry, a: int -> int, e: int -> int, v: int, t: int, o: List[int]): bool = all {
    l.keys() == KEYS, a.keys() == KEYS, e.keys() == KEYS, o.in(ORDERS), v >= 0, t >= 0, t <= CAPACITY,
    KEYS.forall(k => l.get(k).st.in(STATES)),
    KEYS.forall(k => a.get(k) == e.get(k) + (if (l.get(k).st == "done") 1 else 0)),
    KEYS.forall(k => l.get(k).st == "done" implies (l.get(k).value >= 1 and l.get(k).value <= v)),
    KEYS.forall(k => (l.get(k).st != "none") iff o.indices().exists(i => o[i] == k)),
  }
  val indInv = indInvOn(ledger, applied, evicted, version, tokens, order)
  action indInit = {
    nondet l: int -> Entry = apalache::generate(3)
    nondet a: int -> int = apalache::generate(3)
    nondet e: int -> int = apalache::generate(3)
    nondet v: int = apalache::generate(1)
    nondet t: int = apalache::generate(1)
    nondet o: List[int] = apalache::generate(2)
    nondet act: Act = apalache::generate(1)
    all {
      indInvOn(l, a, e, v, t, o),
      ledger' = l, applied' = a, evicted' = e, version' = v, tokens' = t, order' = o, lastAction' = act,
    }
  }

  // Witnesses: each is violated by a trace that reaches the situation (Quint prints that trace).
  val wConflict = not(lastAction.result == "conflict")
  val wReplayed = not(lastAction.result == "replayed")
  val wRetryAfterCrash = not(lastAction.kind == "commit" and version >= 2)
  val wDenied = not(lastAction.result == "denied")
  val wFull = not(lastAction.result == "full")
  val wEvicted = not(KEYS.exists(k => evicted.get(k) >= 1) and lastAction.kind == "commit")
}
