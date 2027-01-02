#!/usr/bin/env node
// One request per line. Only actions with an explicit dryRun: false can write.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isRecord, parseBoundaryEnum, parseStrictJson, unknownKeys } from '../packages/contract/contract.api.ts';

const ROOT = resolve(import.meta.dirname, '..');
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const reads = {
  bedrock_status: 'Show kit and wiring configuration status.',
  bedrock_doctor: 'Diagnose kit.lock and drift in kit-owned files.',
  bedrock_wiring: 'Audit wiring-gate.config.json.',
  bedrock_verify: 'Check repository laws without executing project tests.',
  bedrock_check: 'Check repository laws without executing project tests.',
  bedrock_inspect: 'Scan code and recommend adoption modules.',
  bedrock_frontdoor_counts: 'Verify README live frontdoor counts and relative links.',
  bedrock_wiring_audit: 'Run strict wiring-audit on a repository.',
};
const actions = {
  bedrock_adopt: 'Add a graft module, or upgrade existing grafts when module is omitted.',
  bedrock_ship: 'Run push checks and the privacy scan in the serving Bedrock checkout.',
  bedrock_release: 'Prepare a patch or minor release in the serving Bedrock checkout.',
  bedrock_sync: 'Sync the kit, preserving local edits.',
  bedrock_fix: 'Apply mechanical TypeScript fixes.',
  bedrock_init: 'Stamp the kit in an existing repository. Name defaults to the lowercase directory name.',
};
const properties = {
  repo: { type: 'string', minLength: 1, description: 'Path to an existing Git worktree root.' },
  dryRun: { type: 'boolean', default: true },
};
const slug = /^[a-z][a-z0-9-]{0,63}$/;
const extras = (name: string) => {
  if (name === 'bedrock_release') return { kind: { type: 'string', enum: ['patch', 'minor'], default: 'patch' } };
  if (name === 'bedrock_init') return { name: { type: 'string', pattern: slug.source } };
  if (name === 'bedrock_adopt') return { module: { type: 'string', pattern: slug.source } };
  return {};
};
const tools = Object.entries({ ...reads, ...actions }).map(([name, description]) => {
  const readOnlyHint = Object.hasOwn(reads, name);
  return { name, description, annotations: { readOnlyHint }, inputSchema: {
    type: 'object', required: ['repo'], additionalProperties: false,
    properties: readOnlyHint ? { repo: properties.repo } : { ...properties, ...extras(name) },
  } };
});

function repository(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path) || !existsSync(join(path, '.git'))) return null;
  const root = realpathSync(path);
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  return git.status === 0 && git.stdout.trimEnd() === root ? root : null;
}

function result(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError };
}

function runScriptJson(relScript: string, args: readonly string[], cwd: string, timeout = 30_000) {
  const script = join(ROOT, relScript);
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  });
  const ok = child.status === 0 && !child.error;
  const parsed = child.stdout.trim() ? parseStrictJson(child.stdout) : null;
  if (parsed?.ok) return result({ ok, exit: child.status, data: parsed.value }, !ok);
  const detail = (child.error?.message ?? child.stderr ?? child.stdout ?? `exit ${String(child.status)}`).trim().slice(0, 1024);
  return result({ ok: false, exit: child.status, error: detail }, true);
}

async function inspect(name: string, repo: string) {
  if (name === 'bedrock_frontdoor_counts') {
    return runScriptJson('bin/siso-frontdoor-counts.ts', ['--check', '--repo', repo, '--json'], repo);
  }
  if (name === 'bedrock_wiring_audit') {
    return runScriptJson('packages/fleet/bin/wiring-audit.ts', ['--strict-wiring', repo], repo);
  }
  const config = join(repo, 'wiring-gate.config.json');
  if (name === 'bedrock_wiring') {
    const report = (await import('../packages/wiring-gate/index.ts')).audit(config);
    return result(report, !report.ok);
  }
  const kit = await import('../packages/kit/index.ts');
  if (name === 'bedrock_inspect') return result(kit.scanBrownfieldRepo(repo));
  if (name === 'bedrock_verify' || name === 'bedrock_check') {
    const findings = kit.checkLaws(repo);
    return result({ findings }, findings.length > 0);
  }
  const lock = kit.readLock(repo);
  if (name === 'bedrock_status') return result({ kitVersion: typeof lock === 'string' ? null : lock.kitVersion, wiring: existsSync(config) });
  const findings = typeof lock === 'string' ? [lock] : kit.kitFindings(repo, lock);
  return result({ findings }, findings.length > 0);
}

type Id = string | number | null;
const error = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const reply = (id: Id, value: unknown) => ({ jsonrpc: '2.0', id, result: value });

async function call(id: Id, params: Record<string, unknown>) {
  const tool = tools.find(t => t.name === params['name']);
  const args = params['arguments'];
  const invalid = (message: string) => error(id, -32602, message);
  if (!tool || unknownKeys(params, ['name', 'arguments', '_meta']).length) return invalid('Unknown tool or parameter');
  if (!isRecord(args) || unknownKeys(args, Object.keys(tool.inputSchema.properties)).length) return invalid('Expected declared arguments only');
  const repo = repository(args['repo']);
  if (!repo) return invalid('repo must be an existing Git worktree root');
  const { name } = tool;
  if (tool.annotations.readOnlyHint) return reply(id, await inspect(name, repo));
  const { dryRun = true, kind = 'patch', module, name: project = basename(repo).toLowerCase() } = args;
  if (typeof dryRun !== 'boolean' || (kind !== 'patch' && kind !== 'minor')) return invalid('Invalid dryRun or release kind');
  if (typeof project !== 'string' || (name === 'bedrock_init' && !slug.test(project))) return invalid('Expected a lowercase project name');
  const kit = await import('../packages/kit/index.ts');
  if (module !== undefined && (typeof module !== 'string' || !slug.test(module) || !kit.GRAFTABLE_MODULES.some(m => m.id === module))) {
    return invalid('Unknown graft module');
  }
  if (name === 'bedrock_fix') {
    const { hits, scanned, fixable } = (await import('../packages/lint/healer/fix/index.ts')).runAutofix({ root: repo, apply: !dryRun });
    return reply(id, result({ dryRun, hits, scanned, fixable }));
  }
  const plan = { dryRun, repo, action: name, ...extrasForPlan(name, project, kind, module) };
  if (dryRun) return reply(id, result(plan));
  if (name === 'bedrock_adopt') {
    if (module) return reply(id, result(kit.addGraftModule(module, repo)));
    const report = kit.upgradeGraftModules(repo);
    return reply(id, result(report, report.conflicts.length > 0));
  }
  if (name === 'bedrock_init') {
    const files = kit.init(repo, { name: project, role: 'client', liveHosts: [], owners: [], trunks: [] }, { git: false });
    return reply(id, result({ files }));
  }
  if (name === 'bedrock_sync') {
    const report = kit.sync(repo);
    return reply(id, result(report, report.kept.length > 0));
  }
  if (name !== 'bedrock_ship' && name !== 'bedrock_release') return invalid('Unknown action');
  if (repo !== ROOT) return invalid('ship and release require the serving Bedrock checkout');
  const argv = name === 'bedrock_release' ? ['release', kind] : ['ship'];
  const child = spawnSync(process.execPath, [join(ROOT, 'bin/siso.ts'), ...argv], {
    cwd: repo, stdio: 'ignore', env: { ...process.env, TZ: 'UTC' }, timeout: 900_000,
  });
  return reply(id, result({ ...plan, exit: child.status }, child.status !== 0));
}

function extrasForPlan(name: string, project: string, kind: string, module: string | undefined) {
  if (name === 'bedrock_release') return { kind };
  if (name === 'bedrock_init') return { name: project };
  if (name === 'bedrock_adopt') return module ? { module } : { upgrade: true };
  return {};
}

export async function handleMessage(message: unknown) {
  if (!isRecord(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') return error(null, -32600, 'Invalid request');
  const { method, id, params = {} } = message;
  if (id === undefined) return null;
  if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id))) return error(null, -32600, 'Invalid id');
  if (!isRecord(params)) return error(id, -32602, 'Expected object params');
  if (method === 'initialize') {
    const version = parseBoundaryEnum(versions, params['protocolVersion'] === undefined ? versions[0] : params['protocolVersion']);
    if (!version.ok) return error(id, -32602, 'Expected protocolVersion string');
    return reply(id, { protocolVersion: version.value.kind === 'known' ? version.value.value : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'siso-bedrock-mcp', version: '1.0.0' } });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools });
  if (method !== 'tools/call') return error(id, -32601, 'Method not found');
  try { return await call(id, params); }
  catch { return reply(id, result({ error: 'Bedrock tool failed. Check the repository and kit configuration.' }, true)); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const parsed = parseStrictJson(line);
    const response = parsed.ok ? await handleMessage(parsed.value) : error(null, -32700, 'Parse error');
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
}
