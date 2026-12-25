// CI guard: every shipped Spell must stay sealed, bounded, truthful in lineage and executable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = (rel: string): string => readFileSync(new URL("../" + rel, import.meta.url), "utf8");
type Spell = {
  schema: string; id: string; spellSha256: string; godQuestionIds: string[]; compilesToCantrip: boolean;
  evolution: { aftercastSubSpell: string; autoEvolve: boolean; maxLinesHardCap: number; promotionPolicy: string; recursionDepthLimit: number };
  reagents: { paths: string[] };
  lineage: { peopleGraphIds: string[]; upstreamRepo: string | null; upstreamCommit: string | null; license: string };
} & Record<string, unknown>;

const SPELL_CASES: readonly {
  id: string;
  maxLinesHardCap: number;
  godQuestionIds: string[];
  requiredCommands: string[];
}[] = [
  {
    id: "ui-sorcery",
    maxLinesHardCap: 90,
    godQuestionIds: ["GQ-023", "GQ-B09-001", "GQ-B09-061"],
    requiredCommands: ["bin/ui-dna-extract.ts", "bin/siso-ui-gate.ts", "bin/run-crucible.ts", "bin/ui-tournament.ts", "npm run genome"],
  },
  {
    id: "verifiable-frontend",
    maxLinesHardCap: 65,
    godQuestionIds: ["GQ-001", "GQ-B06-001"],
    requiredCommands: ["bin/siso-ui-gate.ts", "npm run crucible:examples"],
  },
];

for (const spec of SPELL_CASES) {
  const spell = JSON.parse(read(`spells/${spec.id}/spell.json`)) as Spell;
  const text = read(`spells/${spec.id}/SPELL.md`);

  test(`${spec.id} spell.json carries the required schema, truthful lineage and evolution contract`, () => {
    assert.equal(spell.schema, "siso.spell/1");
    assert.equal(spell.id, spec.id);
    assert.deepEqual(spell.evolution, {
      aftercastSubSpell: "spell-evolve",
      autoEvolve: true,
      maxLinesHardCap: spec.maxLinesHardCap,
      promotionPolicy: "ablation-gated",
      recursionDepthLimit: 0,
    });
    assert.equal(spell.evolution.recursionDepthLimit, 0);
    assert.deepEqual(spell.godQuestionIds, spec.godQuestionIds);
    assert.equal(spell.compilesToCantrip, false);
    assert.equal(spell.lineage.upstreamRepo, null);
    assert.equal(spell.lineage.license, "MIT");
    for (const key of ["invocation", "mana", "reagents", "counterspell", "ablation", "lineage"]) {
      assert.equal(typeof spell[key], "object", key);
    }
  });

  test(`${spec.id} spellSha256 matches SPELL.md exactly`, () => {
    assert.equal(spell.spellSha256, createHash("sha256").update(text).digest("hex"));
  });

  test(`${spec.id} SPELL.md stays short, calm and executable`, () => {
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    assert.ok(lines <= 65, `${lines} lines`);
    assert.ok(lines <= spell.evolution.maxLinesHardCap, `${lines} lines exceed the hard cap`);
    assert.ok(!text.includes("!"), "no exclamation marks");
    const block = /```(?:sh|bash|node|ts)\n([\s\S]*?)```/.exec(text)?.[1] ?? "";
    for (const command of spec.requiredCommands) {
      assert.ok(block.includes(command), command);
    }
  });

  test(`${spec.id} reagent paths exist in this repository`, () => {
    for (const path of spell.reagents.paths) assert.ok(read(path).length > 0, path);
  });
}

test("the spellbook activates ui-sorcery and verifiable-frontend", () => {
  const book = JSON.parse(read("spells/spellbook.json")) as { schema: string; spells: string[] };
  assert.equal(book.schema, "siso.spellbook/1");
  assert.deepEqual(book.spells, ["ui-sorcery", "verifiable-frontend"]);
});
