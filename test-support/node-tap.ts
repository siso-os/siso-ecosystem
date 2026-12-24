// What `node --test --test-reporter=tap` prints for a list of tests, as text. A tool that reads test results is tested on this text and starts
// no node; node-tap.test.ts holds it to what the real node prints for each kind of result, so a change in node is noticed there.
export interface Told { readonly name: string; readonly how?: 'pass' | 'fail' | 'skip' | 'todo'; readonly error?: string }

export function tapOf(tests: readonly Told[]): string {
  const how = (t: Told): string => t.how ?? 'pass', count = (k: string): number => tests.filter((t) => how(t) === k).length;
  const mark: Readonly<Record<string, string>> = { skip: ' # SKIP', todo: ' # TODO' };
  const rows = tests.flatMap((t, i) => [
    `# Subtest: ${t.name}`, `${how(t) === 'fail' ? 'not ok' : 'ok'} ${i + 1} - ${t.name}${mark[how(t)] ?? ''}`,
    '  ---', '  duration_ms: 1', "  type: 'test'", ...(how(t) === 'fail' ? [`  error: '${t.error ?? 'planted'}'`] : []), '  ...']);
  return ['TAP version 13', ...rows, `1..${tests.length}`, `# tests ${tests.length}`, '# suites 0', `# pass ${count('pass')}`, `# fail ${count('fail')}`,
    '# cancelled 0', `# skipped ${count('skip')}`, `# todo ${count('todo')}`, '# duration_ms 1', '# files ended 1 of 1', ''].join('\n');
}
