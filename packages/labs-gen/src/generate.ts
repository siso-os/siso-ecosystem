// generate(repo, outDir, today): builds the model once and writes index.html, ARCHITECTURE.mmd and MODEL.json.
// Output goes to a build folder (default .out/docs) or a CI artifact; the generator REFUSES docs/generated, because a
// committed generated page is the one file every parallel PR must rewrite.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { mermaid, modelJson, buildModel, type Model } from './model.ts';
import { renderHtml } from './render.ts';

const COMMITTED_OUTPUT = /(^|\/)docs\/generated(\/|$)/;

function outputs(m: Model): Record<string, string> {
  return { 'index.html': renderHtml(m), 'ARCHITECTURE.mmd': mermaid(m), 'MODEL.json': modelJson(m) };
}

export function generate(opts: { repo: string; outDir: string; today: string; allowCommitted?: boolean }): { files: string[]; model: Model } {
  const rel = relative(resolve(opts.repo), resolve(opts.outDir)).split('\\').join('/');
  if (!opts.allowCommitted && COMMITTED_OUTPUT.test(rel)) {
    throw new Error(`refusing to write into ${rel}: generated docs are built on demand (default .out/docs) or uploaded as a CI artifact, never committed`);
  }
  const model = buildModel(resolve(opts.repo), opts.today);
  const files = outputs(model);
  mkdirSync(opts.outDir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(opts.outDir, name), body);
  return { files: Object.keys(files), model };
}
