# God Questions doctrine

God Questions are the most important questions in software. They are never closed, only answered better, because each
better answer shows the next one. Start from the ideal: what would the answer be if nothing stood in the way?
[What Bedrock is](../GOALS/BEDROCK.md) lists the big ones and says how they connect to everything else.

The questions themselves should be as big as they can be. The five rules below are for the next step down: an
**experiment** that tries to move one of them. They keep the work honest. They do not limit what may be asked.

An experiment that breaks a rule is deleted, not reworded. The registry is `GOD-QUESTIONS/registry/<id>.json`, one file
per experiment, and the only source of truth; the index is built on demand and never committed.

1. **No unmeasured multipliers.** A bare `10x` or `100x` with no metric, baseline and machine is fake precision. Write
   `x on <metric>, measured on <machine>` and tag it `[MEASURED: <receipt>]`; `siso-unsourced-numbers` fails the
   rest.
2. **Apply, then re-measure.** A question is answered only when a lever was pulled and the number moved. Four months
   of questions with no lever applied is a reading list, so every question names the one lever and the metric it
   moves.
3. **GQ-023 is the running cost meter.** Cost per accepted change (merged, not reverted within 14 days, reached DEV). It
   shows whether the work is paying off. If more agents or tokens do not lower it, stop adding them. It is not the
   purpose of Bedrock, and a question does not have to feed it.
4. **No meta navel-gazing.** No question about the question registry, the observatory, or the doctrine itself. A
   generator and an ID lint replace them (`siso-gq-project`, `gq-id-conflict`).
5. **Decision gate.** Every experiment states the decision it changes (build, delete, adopt, reject) and one falsifier
   that exits `0` survives, `1` falsified, `2` unmeasurable. An experiment that cannot change a decision, or
   whose falsifier cannot run, is not ready.

Judges are instruments: a model judge counts only after `siso-judge-calibrate` accepts it (at least 73 human-labelled
pairs and kappa 0.90 or better, bound to the judge model id and prompt hash). Prose earns its tokens only through
`siso-skill-ablate`: a richer arm must beat the minimal arm, or it is deleted.

## Two layers for living questions

The `god-questions` spell gives workers `gq_lookup` and `gq_echo`. Look up the decision before a major change
and append only measured evidence to the local inbox. Moonshot candidates stay separate from the registry.

Each question has a dormant steward. Review three new evidence records together, at most daily, or act on a new
scar immediately. Reproduce the result, then sharpen, split or retire the question through a reviewed registry
change. Preserve its metric, decision and three exit outcomes. All five rules still apply.
