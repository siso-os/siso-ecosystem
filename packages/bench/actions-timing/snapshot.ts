// SPDX-License-Identifier: MIT
// Offline envelope: repository, revision, as_of and runs (Actions REST fields + inline jobs).
// One row per attempt. runner_hosts optionally maps runner IDs to numeric physical host IDs.
import { promisify } from 'node:util';
import { execFile, spawnSync } from 'node:child_process';
import { field, isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';

export function expect(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(`invalid CI evidence: ${message}`);
}

export function record(value: unknown): Record<string, unknown> {
  expect(isRecord(value), 'expected object');
  return value;
}

export function rows(value: unknown): Record<string, unknown>[] {
  expect(Array.isArray(value), 'expected array');
  return value.map(record);
}

export function positive(value: unknown): number {
  expect(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'expected positive integer');
  return value;
}

export function repository(value: unknown): string {
  expect(typeof value === 'string' && /^[\w-]+\/[\w-][\w.-]*$/.test(value), 'expected owner/repo');
  return value;
}

export function revision(value: unknown): string {
  expect(typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value), 'revision must be a full SHA');
  return value;
}

export function utc(value: unknown): number {
  expect(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value), 'expected ISO UTC timestamp');
  const ms = Date.parse(value);
  expect(Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value.slice(0, 19)), 'invalid UTC date');
  return ms;
}

// Never put job names, label text, branch names or other arbitrary API fields in receipts.
export function identity(value: unknown): string {
  expect(typeof value === 'string' && value.length, 'missing name');
  return sha256(value).slice(0, 16);
}

type Page = (endpoint: string) => unknown;
function get(endpoint: string): unknown {
  const result = spawnSync('gh', ['api', '--method', 'GET', endpoint], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  expect(result.status === 0, 'gh api GET failed');
  return parseJson(result.stdout);
}

function append(out: Record<string, unknown>[], response: unknown, key: string) {
  const batch = rows(field(response, key));
  const count = field(response, 'total_count');
  expect(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0, 'invalid page size');
  out.push(...batch);
  if (out.length >= count) return true;
  expect(batch.length, 'incomplete Actions pagination');
  return false;
}

function pages(read: Page, path: string, key: string, limit = Infinity): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let page = 1; out.length < limit; page++) {
    const response = read(`${path}per_page=100&page=${page}`);
    if (append(out, response, key)) break;
  }
  return out.slice(0, limit);
}

export function fetchActions(name: string, asOf: string, limit: number, read: Page = get) {
  const root = `repos/${repository(name)}/actions/runs`;
  const until = encodeURIComponent(`<=${asOf}`);
  const latest = pages(read, `${root}?created=${until}&`, 'workflow_runs', limit);
  const runs = latest.flatMap((run) => {
    const id = positive(run['id']), attempt = positive(run['run_attempt']);
    return Array.from({ length: attempt }, (_, i) => {
      const run_attempt = i + 1;
      const jobs = pages(read, `${root}/${id}/attempts/${run_attempt}/jobs?`, 'jobs');
      return { ...run, run_attempt, jobs };
    });
  });
  const head = latest[0]?.['head_sha'] ?? field(read(`repos/${name}/commits/HEAD`), 'sha');
  return { repository: name, revision: revision(head), as_of: asOf, runs };
}

type AsyncPage = (endpoint: string) => Promise<unknown>;
const runGh = promisify(execFile);
async function getAsync(endpoint: string) {
  const { stdout } = await runGh('gh', ['api', '--method', 'GET', endpoint], {
    timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024,
  });
  return parseJson(stdout);
}

// Only fixed messages may enter reports. A gh error can include the full command and local paths.
export function actionsFailure(error: unknown) {
  if (isRecord(error) && error['killed']) return 'gh timeout';
  const detail = isRecord(error) && typeof error['stderr'] === 'string' && error['stderr'] ? error['stderr'] : String(error);
  if (/rate.limit|\b429\b/i.test(detail)) return 'GitHub rate limit';
  if (/\b404\b|not found/i.test(detail)) return 'GitHub 404. Check repository and access';
  if (/\b40[13]\b|auth|credential|token|log in/i.test(detail)) return 'Check gh authentication and permissions';
  if (/timeout|timed out/i.test(detail)) return 'gh timeout';
  if (/ENOENT/.test(detail)) return 'Install gh';
  return 'Check gh, network and Actions data or supply --actions-json';
}

async function pagesAsync(read: AsyncPage, path: string, key: string, limit = Infinity) {
  const out: Record<string, unknown>[] = [];
  for (let page = 1; out.length < limit; page++) {
    if (append(out, await read(`${path}per_page=100&page=${page}`), key)) break;
  }
  return out.slice(0, limit);
}

export async function fetchActionsAsync(name: string, asOf: string, limit: number, { concurrency = 6, read = getAsync }: {
  concurrency?: number;
  read?: AsyncPage;
} = {}) {
  const root = `repos/${repository(name)}/actions/runs`;
  const until = encodeURIComponent(`<=${asOf}`);
  const latest = await pagesAsync(read, `${root}?created=${until}&`, 'workflow_runs', positive(limit));
  const head = latest[0]?.['head_sha'] ?? field(await read(`repos/${name}/commits/HEAD`), 'sha');
  const runs = latest.flatMap((run) => {
    const id = positive(run['id']);
    return Array.from({ length: positive(run['run_attempt']) }, (_, index) => ({
      ...run, id, run_attempt: index + 1, jobs: new Array<Record<string, unknown>>(),
    }));
  });
  const failures: string[] = [];
  const queue = runs.values();
  async function worker() {
    for (const run of queue) {
      try {
        run.jobs = await pagesAsync(read, `${root}/${run.id}/attempts/${run.run_attempt}/jobs?`, 'jobs');
      } catch (error) {
        failures.push(actionsFailure(error));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(positive(concurrency), runs.length) }, worker));
  return { repository: name, revision: revision(head), as_of: asOf, runs, failures };
}
