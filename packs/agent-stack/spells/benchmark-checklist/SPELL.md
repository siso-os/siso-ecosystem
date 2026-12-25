---
name: benchmark-checklist
school: divination
tier: T1-ritual
description: Audit a performance claim with seven falsifiable checks: limiter, tuning, physical bounds, errors, repeatability, end-to-end share and work done.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# benchmark-checklist

Never report a speedup, regression, or library choice from an unvetted timing number. Prove each claim against seven empirical checks before shipping.

## 1. Pre-flight setup

1. State the exact target claim with units and workload before measuring.
2. Inspect the harness script to verify what it times, counts, and discards.
3. Check host contention (`uptime`, `nproc`); stop noisy jobs or interleave A/B runs so both sides experience identical noise.

```sh
uptime && nproc
# Interleave >= 5 alternating trials per side: A, B, A, B, ...
for i in 1 2 3 4 5; do ./bench-a.sh; ./bench-b.sh; done
```

## 2. Seven mandatory audit questions

1. **Limiter:** profile in a separate unreported run (`node --cpu-prof`, `py-spy`, `perf`, `strace -c`) to name the exact bottleneck, including checking whether the load generator saturated first.
2. **Tuning:** verify both sides use release builds, production flags, pools, batching, and realistic cache warmth. Comparing tuned code against untuned defaults is invalid.
3. **Physical bounds:** check throughput against disk/network bandwidth and Amdahl's law. Removing a 10 percent component cannot speed up the whole by more than 11 percent; beating physical limits implies a no-op, cache hit, or bug.
4. **Errors:** count non-2xx/failed operations and validate output correctness; fast rejections fake high throughput.
5. **Repeatability:** run at least 5 alternating A/B trials and report median plus min-max range. Differences inside run-to-run variance are not measurable.
6. **End-to-end relevance:** place any micro-benchmark next to the full user-facing path and state its share of total latency.
7. **Work confirmation:** verify mutations committed, bytes transferred, and return values consumed so dead-code elimination or unawaited promises cannot fake zero cost.

## 3. Verdict contract

Lead with `faster`, `slower`, `no measurable difference`, or `inconclusive`, followed by median, unit, run count, range, and named limiter. Mark `inconclusive` whenever the limiter is unknown, a side ran untuned, or checks 4 or 7 were skipped.
