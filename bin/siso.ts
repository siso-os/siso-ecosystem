#!/usr/bin/env node
// siso: Unified 1-Command DX Entry Point (crisp verbs, listed in USAGE, + escape hatch `x <tool>`).
// Exit: 0 green, 1 red, 2 usage/unmeasurable.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS: ReadonlySet<string> = new Set([
  'bench', 'audit', 'disk', 'grade', 'vault', 'promote-gate', 'sync-meta', 'frontdoor-counts',
  'bedrock-mcp', 'canary-trial', 'arena', 'organism-check', 'autoupdate',
]);
const USAGE = 'usage: siso <new|check|map|ask|query|ui-provenance|sql-compat|ctx|route|store|cockpit|agent-kit|adopt|reality|'
  + 'drills|pay-drill|repeat-drill|sign-in-drill|door-tester|verify-routes|hydrate-native|'
  + 'bench-matrix|edg-compile|ast-grep|radar-harvest|structural-gates|workflow-credentials|warp-test|screen-matrix|structure-lock|'
  + 'ops-wiring|wildcard-barrels|browser-faults|'
  + 'observed-test|screen-impact|proof-tier|'
  + 'compound|scar-promote|every-input|race|heal|fix|evolve|knowledge|try|deliver|test-fast|ci-bench|ci-costs|speed-audit|prove-fix|ci|'
  + 'connected|connected-check|screen-calls|ui-laws|screen-rules|screen-bless|wiring-gate|health-board|take-out|'
  + 'security|compliance|identity|finops|comms|usage|vaccines|merkle|guard|fence|spell|trace-compile|trace-lock|types|gq023|ship|release|'
  + `${[...TOOLS].join('|')}|collect-labs|x> [args...]\n`;

function runNode(relScript: string, args: readonly string[]): number {
  const target = join(ROOT, relScript);
  if (!existsSync(target)) { process.stderr.write(`siso: unknown tool ${relScript}\n`); return 2; }
  return spawnSync(process.execPath, [target, ...args], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } }).status ?? 1;
}
function runTool(rest: readonly string[]): number {
  const [tool, ...toolArgs] = rest;
  if (!tool || !/^[a-z0-9-]+$/.test(tool)) { process.stderr.write('usage: siso x <tool-slug> [args...]\n'); return 2; }
  return runNode(`bin/siso-${tool}.ts`, toolArgs);
}
async function handleStore(rest: readonly string[]): Promise<number> {
  const storeEntry = join(ROOT, 'packs/business-starter/store/index.ts');
  if (!existsSync(storeEntry)) {
    process.stderr.write(
      'siso store: packs/business-starter is not present in this checkout'
        + ' (the kit runtime tarball excludes packs/; run from a full siso-ecosystem checkout)\n',
    );
    return 2;
  }
  const {
    hireBlock, loadCatalog, loadStorefrontDoc, renderStorefrontHtml, resolveCatalogPath, searchBlocks, validateRawCatalog,
  } = await import('../packs/business-starter/store/index.ts');
  const [sub, ...args] = rest, catPath = resolveCatalogPath(ROOT);
  if (!catPath) { process.stderr.write('siso store: catalog not found (place siso-corpus beside siso-bedrock or set SISO_CORPUS_DIR)\n'); return 2; }
  if (sub === 'verify') {
    const { parseJson } = await import('../packages/contract/contract.api.ts');
    const findings = validateRawCatalog(parseJson(readFileSync(catPath, 'utf8')));
    if (findings.length === 0) { process.stdout.write(`PASS siso store verify: ${loadCatalog(catPath).blocks.length} block(s), 0 finding(s)\n`); return 0; }
    for (const f of findings) process.stderr.write(`FAIL [${f.blockId}] ${f.code}: ${f.message}\n`);
    return 1;
  }
  const cat = loadCatalog(catPath);
  if (sub === 'search') {
    for (const b of searchBlocks(cat, args.join(' '))) {
      process.stdout.write(`- [${b.tier}] ${b.id}@${b.version} (${b.category}, roi=${b.roi90?.score ?? 0}): ${b.name} — ${b.summary}\n`);
    }
    return 0;
  }
  if (sub === 'inspect' && args[0]) {
    const b = cat.blocks.find((x) => x.id === args[0]);
    if (!b) { process.stderr.write(`siso store: unknown block "${args[0]}"\n`); return 2; }
    process.stdout.write(`${JSON.stringify(b, null, 2)}\n`);
    return 0;
  }
  if (sub === 'hire' && args[0]) {
    const modeIdx = args.indexOf('--mode'), mode = modeIdx >= 0 && args[modeIdx + 1] === 'live' ? 'live' : 'twin';
    const genIdx = args.indexOf('--genome'), genomeDir = genIdx >= 0 ? args[genIdx + 1] : undefined;
    try { process.stdout.write(`${JSON.stringify(hireBlock(cat, args[0], mode, genomeDir), null, 2)}\n`); return 0; } catch (err) {
      process.stderr.write(`siso store hire: ${err instanceof Error ? err.message : String(err)}\n`); return 1;
    }
  }
  if (sub === 'storefront') {
    const outIdx = args.indexOf('--out'), outPath = resolve((outIdx >= 0 ? args[outIdx + 1] : undefined) ?? join(ROOT, '.out', 'storefront.html'));
    mkdirSync(dirname(outPath), { recursive: true });
    const doc = loadStorefrontDoc(catPath), html = renderStorefrontHtml(doc);
    writeFileSync(outPath, html);
    process.stdout.write(`storefront: rendered ${doc.blocks.length} block(s) -> ${outPath} (${Buffer.byteLength(html)} bytes)\n`);
    return 0;
  }
  process.stderr.write('usage: siso store <verify | search [q...] | inspect <id> | hire <id> [--mode twin|live] [--genome DIR] | storefront [--out FILE]>\n');
  return 2;
}
async function handleCockpit(rest: readonly string[]): Promise<number> {
  const [sub, rolesPath, ...flags] = rest;
  if (!sub || !rolesPath || !existsSync(rolesPath)) { process.stderr.write('usage: siso cockpit <render|exit-drill> <roles.json> [--out DIR]\n'); return 2; }
  const { parseRoles, renderCockpit, runExitDrill } = await import('../packages/think/cockpit/index.ts');
  const raw = readFileSync(rolesPath, 'utf8'), parsed = parseRoles(raw);
  if (!parsed.ok) { for (const e of parsed.errors) process.stderr.write(`FAIL ${e}\n`); return 1; }
  const files = renderCockpit(parsed.roles);
  if (sub === 'render') {
    const outIdx = flags.indexOf('--out'), outDir = outIdx >= 0 ? flags[outIdx + 1] : undefined;
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      for (const [name, body] of Object.entries(files)) writeFileSync(join(outDir, name), body);
      process.stdout.write(`cockpit: rendered ${Object.keys(files).length} file(s) -> ${outDir}\n`);
    } else process.stdout.write(`${JSON.stringify(files, null, 2)}\n`);
    return 0;
  }
  if (sub === 'exit-drill') {
    const drill = runExitDrill(files, raw);
    process.stdout.write(`${JSON.stringify(drill, null, 2)}\n`);
    return drill.pass ? 0 : 1;
  }
  process.stderr.write('usage: siso cockpit <render|exit-drill> <roles.json> [--out DIR]\n'); return 2;
}
async function handleAdopt(rest: readonly string[]): Promise<number> {
  const [flag, ...tail] = rest, force = tail.includes('--force'), pr = tail.includes('--pr'), [a, b] = tail.filter((x) => x !== '--force' && x !== '--pr');
  const opts = force ? { force: true } : undefined;
  try {
    const { addGraftModule, offerGraftEdits, scanBrownfieldRepo, upgradeGraftModules, upgradeModulesByPr } = await import('../packages/kit/index.ts');
    if (flag === '--scan') { process.stdout.write(`${JSON.stringify(scanBrownfieldRepo(resolve(a ?? process.cwd())), null, 2)}\n`); return 0; }
    if (flag === '--add' && a) {
      const added = addGraftModule(a, resolve(b ?? process.cwd()), undefined, opts);
      process.stdout.write(`${JSON.stringify(added, null, 2)}\n`);
      return 0;
    }
    if (flag === '--upgrade' && pr) {
      const res = upgradeModulesByPr(resolve(a ?? process.cwd()));
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }
    if (flag === '--offer' && a) {
      const res = offerGraftEdits(resolve(a));
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.conflicts.length > 0 ? 1 : 0;
    }
    if (flag === '--upgrade') {
      const res = upgradeGraftModules(resolve(a ?? process.cwd()), undefined, opts);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.conflicts.length > 0 ? 1 : 0;
    }
  } catch (err) { process.stderr.write(`siso adopt: ${err instanceof Error ? err.message : String(err)}\n`); return 1; }
  process.stderr.write('usage: siso adopt --scan <repo> | --add <module> <repo> [--force] | --upgrade <repo> [--force|--pr] | --offer <repo>\n'); return 2;
}
async function handleMerkle(rest: readonly string[]): Promise<number> {
  const [left, right] = rest;
  if (!left || !right || !existsSync(left) || !existsSync(right)) { process.stderr.write('usage: siso merkle <left.json> <right.json>\n'); return 2; }
  try {
    const [{ parseJson }, { buildDbMerkle, diffDbMerkle, parseDbSnapshot }] = await Promise.all([
      import('../packages/contract/contract.api.ts'), import('../packages/deploy/shadow/equiv/index.ts')]);
    const l = parseDbSnapshot(parseJson(readFileSync(left, 'utf8')), left);
    const r = parseDbSnapshot(parseJson(readFileSync(right, 'utf8')), right);
    const diff = diffDbMerkle(buildDbMerkle(l), buildDbMerkle(r));
    process.stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
    return diff.equal ? 0 : 1;
  } catch (err) { process.stderr.write(`siso merkle: ${err instanceof Error ? err.message : String(err)}\n`); return 2; }
}
async function handleReality(rest: readonly string[]): Promise<number> {
  const repoIdx = rest.indexOf('--repo'), targetRepo = resolve(repoIdx >= 0 ? (rest[repoIdx + 1] ?? '.') : process.cwd());
  const entries = rest.flatMap((a, i) => (a === '--entry' && rest[i + 1] ? [rest[i + 1] ?? ''] : []));
  const tests = rest.flatMap((a, i) => (a === '--test' && rest[i + 1] ? [rest[i + 1] ?? ''] : []));
  if (!entries.length && !tests.length) { process.stderr.write('usage: siso reality [--repo DIR] --entry <relpath>... [--test <relpath>...]\n'); return 2; }
  const [{ checkReachabilityAt }, { classifyTestTiers, scanProdStubs }] = await Promise.all([
    import('../packages/rewrite-gates/index.ts'), import('../packages/truth/index.ts')]);
  const entryFindings = entries.length > 0 ? scanProdStubs(targetRepo, entries) : [];
  const reachability = entries.length > 0 ? checkReachabilityAt(targetRepo, { roots: entries }) : null;
  const reachHard = reachability ? reachability.findings.filter((f) => f.severity === 'hard') : [];
  const tierReport = tests.length > 0 ? classifyTestTiers(targetRepo, tests) : null;
  const allFindings = [...entryFindings, ...reachHard, ...(tierReport?.findings ?? [])];
  process.stdout.write(`${JSON.stringify({ ok: allFindings.length === 0, repo: targetRepo, entryFindings, reachability, tierReport }, null, 2)}\n`);
  return allFindings.length === 0 ? 0 : 1;
}
/** Verbs that only run one script with the rest of the arguments; undefined for any other verb. */
function runScriptVerb(verb: string, rest: readonly string[]): number | undefined {
  switch (verb) {
    case 'wiring-gate': return runNode('packages/wiring-gate/bin/wiring-gate.ts', rest);
    case 'connected': return runNode('packages/truth/bin/siso-connected.ts', rest);
    case 'health-board': return runNode('packages/truth/bin/siso-health-board.ts', rest);
    case 'ui-laws': return runNode('packages/ui-verify/bin/run-ui-laws.ts', rest);
    case 'screen-rules': return runNode('packages/screen-check/bin/run-screen-rules.ts', rest);
    case 'screen-bless': return runNode('packages/screen-check/bin/run-screen-bless.ts', rest);
    case 'screen-calls': return runNode('packages/rewrite-gates/v22/bin/screen-calls.ts', rest);
    case 'connected-check': return runNode('packages/code-grader/bin/siso-connected-check.ts', rest);
    case 'take-out': return runNode('packages/truth/bin/siso-take-out.ts', rest);
    case 'pay-drill': return runNode('packages/truth/bin/siso-pay-drill.ts', rest);
    case 'drills': return runNode('packages/truth/bin/siso-drills.ts', rest);
    case 'repeat-drill': return runNode('packages/truth/bin/siso-repeat-drill.ts', rest);
    case 'sign-in-drill': return runNode('packages/truth/bin/siso-sign-in-drill.ts', rest);
    case 'bench-matrix': return runNode('packages/bench/bin/siso-bench-matrix.ts', rest);
    case 'edg-compile': return runNode('packages/edg/bin/edg-compile.ts', rest);
    case 'ast-grep': return runNode('packages/gates/bin/siso-ast-grep.ts', rest);
    case 'radar-harvest': return runNode('packages/radar/bin/siso-radar-harvest.ts', rest);
    case 'structural-gates': return runNode('packages/rewrite-gates/v22/bin/run-gates.ts', rest);
    case 'workflow-credentials': return runNode('packages/teeth/workflow-credentials.ts', rest);
    case 'warp-test': return runNode('packages/testloop/bin/siso-warp-test.ts', rest);
    case 'observed-test': return runNode('packages/testloop/bin/siso-observed-test.ts', rest);
    case 'screen-impact': return runNode('packages/testloop/bin/siso-screen-impact.ts', rest);
    case 'proof-tier': return runNode('packages/rewrite-gates/bin/siso-proof-tier.ts', rest);
    case 'screen-matrix': return runNode('packages/ui-verify/bin/run-screen-matrix.ts', rest);
    case 'structure-lock': return runNode('packages/ui-verify/bin/run-structure-lock.ts', rest);
    case 'ops-wiring': return runNode('packages/gates/gates/ops-wiring-guard.ts', rest);
    case 'wildcard-barrels': return runNode('packages/gates/gates/wildcard-barrel-gate.ts', rest);
    case 'browser-faults': return runNode('packages/testloop/bin/run-browser-faults.ts', rest);
    default: return undefined;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (!verb || verb === '--help' || verb === '-h') { process.stdout.write(USAGE); return verb ? 0 : 2; }
  const routed = runScriptVerb(verb, rest);
  if (routed !== undefined) return routed;
  switch (verb) {
    case 'new': return runNode('bin/siso-new.ts', rest);
    case 'ci': {
      // Keep the batch verifier independent of planner, bench and fleet startup.
      if (rest[0] === 'verify') {
        const { manifestMain } = await import('../packages/ci/manifest.api.ts');
        try { return await manifestMain('verify', rest.slice(1), process.cwd(), process.env, s => process.stdout.write(s)); }
        catch (e) { process.stderr.write(`verify: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
      }
      return (await import('../packages/ci/index.ts')).ciMain(rest, { repo: process.cwd(), kitRoot: ROOT });
    }
    case 'ui-provenance': return runNode('packages/ui-verify/ui-hub-provenance.ts', rest);
    case 'sql-compat': return runNode('packages/db/sql-compat.ts', rest);
    case 'check': {
      const changed = rest.includes('--changed'), s = runNode('bin/siso-check.ts', changed ? ['--fast', ...rest.filter((a) => a !== '--changed')] : rest);
      return s !== 0 ? s : runNode('bin/siso-test.ts', ['--changed', '--concurrency=2']);
    }
    case 'try': return (await import('../packages/fleet/index.ts')).runLocalTry(ROOT, rest);
    case 'deliver': return (await import('../packages/kit/index.ts')).deliverMain(rest);
    case 'test-fast': return (await import('../packages/fleet/index.ts')).runFastTests(ROOT, rest);
    case 'hydrate-native': return (await import('./siso-hydrate-native.ts')).main(rest);
    case 'ci-bench': return (await import('./siso-ci-bench.ts')).main(rest);
    case 'ci-costs': return (await import('./siso-ci-costs.ts')).main(rest);
    case 'arena': return runNode('bin/siso-arena.ts', rest);
    case 'organism-check': return runNode('bin/siso-organism-check.ts', rest);
    case 'speed-audit': return (await import('../packages/bench/index.ts')).speedAuditMain(rest, ROOT);
    case 'prove-fix': {
      // Keep the original FILE and -- CMD forms available to existing callers.
      const file = rest.includes('--test') && /^\S+\.[cm]?[jt]sx?$/.test(rest[rest.indexOf('--test') + 1] ?? '');
      const legacy = !rest.length || rest.includes('--') || file;
      return runNode(legacy ? 'packages/testloop/prove-fix.ts' : 'bin/siso-prove-fix.ts', rest);
    }
    case 'collect-labs': return runNode('packages/radar/collect-labs.ts', rest);
    case 'map': return runNode('packages/fleet/map-gen.ts', rest.length ? rest : ['--repo', '.', '--check']);
    case 'ask': return runNode('bin/siso-kb.ts', ['ask', '--repo', ROOT, ...rest]);
    case 'query': return runNode('bin/siso-kb.ts', ['query', ...rest]);
    case 'ctx': return runNode('bin/siso-ctx.ts', rest);
    case 'route': {
      const r = (await import('../packages/fleet/index.ts')).runTaskRouteCli(rest);
      if (r.out) process.stdout.write(r.out); if (r.err) process.stderr.write(r.err);
      return r.exit;
    }
    case 'verify-routes': return runNode('packages/ui-verify/bin/siso-door-tester.ts', ['--contracts', ...rest]);
    case 'door-tester': return runNode('packages/ui-verify/bin/siso-door-tester.ts', rest);
    case 'scar-promote': return runNode('packages/scar-promote/bin/siso-scar-promote.ts', rest);
    case 'compound': return runNode('packages/scar-promote/compound/bin/siso-compound.ts', rest);
    case 'heal': return runNode('bin/siso-heal.ts', rest);
    case 'fix': return runNode('packages/lint/healer/fix/bin/siso-fix.ts', rest);
    case 'evolve': return runNode('packages/radar/evolve/bin/siso-evolve.ts', rest);
    case 'race': return runNode('bin/siso-race.ts', rest);
    case 'knowledge': {
      const [sub, ...kRest] = rest;
      if (sub === 'query' || sub === 'forensic') return runNode(`packages/knowledge/${sub}.ts`, kRest);
      return runNode('packages/knowledge/compiler.ts', rest);
    }
    case 'reason': {
      // Its near misses read like answers, and a wrong neighbour is worse than none (S19-036). So this is `ask` now; --json stays.
      if (!rest.includes('--json')) return runNode('bin/siso-kb.ts', ['ask', '--repo', ROOT, ...rest]);
      const corpusIdx = rest.indexOf('--corpus'), corpusDir = corpusIdx >= 0 ? rest[corpusIdx + 1] : undefined;
      const goal = rest.filter((a, i) => a !== '--json' && a !== '--corpus' && (corpusIdx < 0 || i !== corpusIdx + 1)).join(' ').trim();
      if (!goal) { process.stderr.write('usage: siso reason <goal...> --json [--corpus DIR]\n'); return 2; }
      try {
        const { compileCorpusBrief } = await import('../packages/think/index.ts');
        const brief = compileCorpusBrief(goal, { repoDir: ROOT, ...(corpusDir ? { corpusDir } : {}) });
        process.stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
        return 0;
      } catch (err) { process.stderr.write(`siso reason: ${err instanceof Error ? err.message : String(err)}\n`); return 2; }
    }
    case 'store': return handleStore(rest);
    case 'cockpit': return handleCockpit(rest);
    case 'agent-kit': return runNode('bin/siso-agent-kit.ts', rest);
    case 'adopt': return handleAdopt(rest);
    case 'reality': return handleReality(rest);
    case 'spell': return (await import('./siso-spell.ts')).spellCli(rest);
    case 'trace-compile': return runNode('bin/siso-trace-compile.ts', rest);
    case 'trace-lock': return runNode('bin/siso-trace-lock.ts', rest);
    case 'types': return (await import('./siso-types.ts')).typesCli(rest);
    case 'gq023': return (await import('../packages/think/index.ts')).gq023Cli(rest);
    case 'guard': return (await import('../packages/think/index.ts')).promptGuardCli(rest);
    case 'fence': return runNode('packages/llm-fence/bin/siso-fence.ts', rest);
    case 'vaccines': {
      const repoIdx = rest.indexOf('--repo'), targetRepo = resolve(repoIdx >= 0 ? (rest[repoIdx + 1] ?? '.') : ROOT);
      const traceIdx = rest.indexOf('--trace'), tracePath = traceIdx >= 0 ? rest[traceIdx + 1] : undefined;
      const requireUi = rest.includes('--ui') || tracePath !== undefined;
      const [vaccines, { runStaticUiParityVaccines, runUiParityVaccines, scanUiParityState }] = await Promise.all([
        import('../packages/scar-promote/vaccines/index.ts'), import('../packages/ui-verify/index.ts')]);
      const repoRes = vaccines.runRepoVaccines(targetRepo);
      const hostRes = vaccines.runVaccineSuite(vaccines.HOST_SCAR_VACCINES, vaccines.DEFAULT_HEALTHY_HOST_STATE);
      const linuxHostRes = vaccines.runVaccineSuite(
        vaccines.LINUX_PROD_HOST_VACCINES,
        vaccines.DEFAULT_HEALTHY_LINUX_PROD_STATE,
      );
      const uiState = scanUiParityState(targetRepo, { ...(tracePath ? { tracePath } : {}), requireEmbeddedHost: rest.includes('--require-embedded') });
      const uiRes = requireUi ? runUiParityVaccines(uiState) : runStaticUiParityVaccines(uiState);
      const rows = [
        ...repoRes.rows,
        ...uiRes.rows,
        ...hostRes.rows.map((row) => ({ ...row, source: 'host-fixture' })),
        ...linuxHostRes.rows.map((row) => ({ ...row, source: 'linux-host-fixture' })),
      ];
      const total = rows.length;
      const selfTestsPassed = rows.filter((r) => r.selfTestPassed).length;
      const targetPassed = rows.filter((r) => r.targetPassed).length;
      const ok = repoRes.ok && uiRes.ok && hostRes.ok && linuxHostRes.ok;
      process.stdout.write(`${JSON.stringify({ schema: 'bedrock.vaccines/1', total, selfTestsPassed, targetPassed, ok, rows }, null, 2)}\n`);
      return ok ? 0 : 1;
    }
    case 'security': return runNode('packages/security-os/bin/siso-security.ts', rest);
    case 'compliance': return runNode('packages/compliance-os/bin/siso-compliance.ts', rest);
    case 'identity': return runNode('packages/identity-os/bin/siso-identity.ts', rest);
    case 'finops': return runNode('packages/finops-os/bin/siso-finops.ts', rest);
    case 'comms': return runNode('packages/comms-gate/bin/siso-comms-gate.ts', rest);
    case 'usage': return runNode('packages/app/hear-users/usage-recorder/read.ts', rest); // what people open and press in a product
    case 'merkle': return handleMerkle(rest);
    case 'every-input': return (await import('../packages/formal/index.ts')).everyInputMain(rest);
    case 'ship': return (await import('../packages/fleet/index.ts')).runShip(ROOT);
    case 'release': return (await import('../packages/fleet/index.ts')).runRelease(ROOT, rest, [
      ...(await import('../packages/teeth/index.ts')).PLANE_PATHS,
      // Repos hold copies of these files and follow tags: a repair to one reaches them only in a release.
      ...(await import('../packages/kit/index.ts')).GRAFTABLE_MODULES.flatMap((m) => m.sourceFiles),
      'crates/', // and build these checkers from the tag they follow
    ]);
    case 'x': return runTool(rest);
    default:
      if (TOOLS.has(verb)) return runNode(`bin/siso-${verb}.ts`, rest);
      process.stderr.write(`siso: unknown verb "${verb}"\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
