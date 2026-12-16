// retired-claims: a fact the owner corrected is a check, not a note. The claims file (Acme's ops/ci/retired-claims.json
// shape: { claims: [{ id, wrong, truth, allowed?: { file: count } }] }) is read once into the scan, so every text file is
// searched in the same pass that lexes the code. A file may say a claim only as many times as its `allowed` entry says;
// the engine's baseline then holds what is left and only lets it shrink.
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';
import type { Claim } from '../prepare.ts';

const ID = 'retired-claims';
const SEE = 'packages/gates/gates/retired-claims.ts';

export function retiredClaims(claims: readonly Claim[]): Gate {
  const byId = new Map(claims.map((c) => [c.id, c]));
  return {
    id: ID,
    see: SEE,
    run(ctx) {
      const find = finder(ID, SEE);
      const findings: Finding[] = [];
      let hits = 0;
      for (const f of ctx.scan.files) {
        if (!f.claimHits.length) continue;
        const per = new Map<string, number[]>();
        for (const h of f.claimHits) per.set(h.rule, [...(per.get(h.rule) ?? []), h.line]);
        for (const [id, lines] of per) {
          hits += lines.length;
          const claim = byId.get(id);
          if (lines.length <= (claim?.allowed[f.path] ?? 0)) continue;
          for (const line of lines) {
            findings.push(find({ rule: id, file: f.path, line, kind: 'safety', message: `says retired claim "${id}" again`,
              fix: `Say what is true instead: ${(claim?.truth ?? '').slice(0, 220)}` }));
          }
        }
      }
      return { findings, metrics: { claims: claims.length, hits } };
    },
  };
}
