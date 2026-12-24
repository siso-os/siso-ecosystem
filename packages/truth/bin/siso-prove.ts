#!/usr/bin/env node
// siso-prove: writes .siso/receipts/features/<id>.json (feature-map.schema.json $defs/receipt) for each feature. The ONE prover.
//   siso-prove.ts [--repo .] [--only ID] [--shard i/n] [--jobs N] [--check | --verify-live]
// A receipt records two verifier runs (exit + node:test harness verdict; the second is the mutation run's own clean run of that command when
// it ran on the same tree with the same node, else another run), the inputs hash of the feature's paths, and
// which planted mutants (feature.planted, ids in mutants.json whose test must equal the verifier) were KILLED by
// siso-ach-mutate --only. `proven` is never written: featureProven derives it. No receipt is committed: every
// pull request and merge proves every feature live, and a release carries its receipts.
// --check runs no verifier and writes nothing: it only compares the receipts on disk with the tree, and exits 1 when any
// feature is unproven (no receipt, stale hash, red run, or a planted mutant alive). --verify-live proves, then (every run
// done) checks each receipt against the tree once more, so a verifier that rewrote another feature's inputs leaves that
// feature red. --jobs N proves N features at once; --shard i/n proves one share (workflow/proof-shard keeps a matrix
// whole). Exit 2 = usage.
import { prove } from '../lib/prove.ts';

process.exit(await prove(process.argv.slice(2), { say: (l) => { console.log(l); }, warn: (l) => { console.error(l); } }));
