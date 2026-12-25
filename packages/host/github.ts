// One question to GitHub about this repository, from a job: GITHUB_REPOSITORY says which, GH_TOKEN who asks.
/** The text GitHub answers to a path of this repository, or to a GraphQL query; null when it does not answer. */
export type Ask = (path: string, query?: string) => Promise<string | null>;

export const askGitHub: Ask = async (path, query) => {
  const repo = process.env['GITHUB_REPOSITORY'] ?? '', [owner, name] = repo.split('/'), token = process.env['GH_TOKEN'] ?? '';
  const url = `${process.env['GITHUB_API_URL'] ?? 'https://api.github.com'}/${query === undefined ? `repos/${repo}/${path}` : path}`;
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` };
  const body = query === undefined ? {} : { method: 'POST', body: JSON.stringify({ query, variables: { owner, name } }) };
  const once = async (): Promise<string | null> => {
    try {
      const r = await fetch(url, { headers, ...body, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return await r.text();
      process.stderr.write(`GitHub answers ${String(r.status)} to ${path}\n`);
    } catch (e) { process.stderr.write(`GitHub does not answer ${path}: ${String(e)}\n`); }
    return null;
  };
  return await once() ?? once(); // a second time, for a connection that broke
};
