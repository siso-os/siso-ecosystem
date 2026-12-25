# Human A/B calibration

Collect one blinded human preference per unique randomized pair before exposing either judge. Record the same A/B orientation for siso-ui-gate and Crucible v3. Exclude unresolved ties and document exclusions separately. Keep decks private. Use opaque unique IDs.

Fixture-only example

    {"source":"fixture","pairs":[{"id":"p1","human":"A","gate":"B","crucible":"A"}]}

Use source "human" only for independently labelled real decks. Provenance is operator-attested. Never mix fixtures into them. Below 20 human verdicts results are diagnostic only. Meeting the minimum does not establish quality. A is positive for precision and recall. Undefined ratios and Cohen’s kappa return null.

From repository root

    node --input-type=module -e 'import {score} from "./evals/human-calibration/score.ts"; import {readFileSync} from "node:fs"; console.log(JSON.stringify(score(readFileSync(0,"utf8"))))' < deck.json
    node --test evals/human-calibration/score.test.ts
