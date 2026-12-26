#!/usr/bin/env node
// Check the listed public release files against a JSON object keyed by their paths.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson } from '../packages/contract/contract.api.ts';
import { evaluateReleaseAudience, type ProvenanceClass } from '../packages/kit/index.ts';

const usage = 'usage: siso-provenance.ts --map FILE [--strict-unclassified] <file>...\n';

function readMap(path: string): Record<string, ProvenanceClass> {
  const parsed = parseStrictJson(readFileSync(path, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error(`${path}: expected a JSON object mapping paths to provenance classes`);
  const tags: Record<string, ProvenanceClass> = {};
  for (const [file, tag] of Object.entries(parsed.value)) {
    if (tag !== 'public-clean' && tag !== 'client-derived' && tag !== 'internal-ops') throw new Error(`${path}: invalid provenance class for ${file}`);
    tags[file] = tag;
  }
  return tags;
}

function main(): number {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      map: { type: 'string' }, 'strict-unclassified': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) { process.stdout.write(usage); return 0; }
    if (!values.map || !positionals.length) { process.stderr.write(usage); return 2; }
    const verdict = evaluateReleaseAudience({
      audience: 'public', provenanceMap: readMap(values.map), strictUnclassified: values['strict-unclassified'] === true,
      files: positionals.map((path) => ({ path, content: readFileSync(path, 'utf8') })),
    });
    for (const warning of verdict.warnings) process.stderr.write(`WARN ${warning}\n`);
    for (const f of verdict.findings) {
      const location = f.code === 'UNCLASSIFIED_FILE' ? '' : `${f.path}:1 `;
      process.stderr.write(`[${f.code}] ${location}${f.message}\n`);
    }
    return verdict.ok ? 0 : 1;
  } catch (e) {
    process.stderr.write(`siso-provenance: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main();
