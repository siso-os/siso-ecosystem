# Add a check

One check is one file. It holds the rule, one planted mistake and one clean twin. The file lives in the repo it is about: a
private repo's checks stay there and never go into Bedrock, which is public.

`checks/no-sync-read.yml`:

```yaml
id: no-sync-read                # the name of the file
language: typescript            # reads .ts .mts .cts .js .mjs .cjs. For .tsx write a second file with language: tsx
message: a sync read stops every other request; use readFile
url: https://…/pull/123         # optional: the fix it comes from
files: ['apps/api/**']          # optional: only these files. ignores: works the same way
at: apps/api/a.ts               # needed with files: where the mistake would be
rule:
  pattern: fs.readFileSync($$$A)
mistake: |
  const t = fs.readFileSync('a');
clean: |
  const t = await fs.readFile('a'); // not fs.readFileSync('a')
```

Then:

```sh
node bin/siso-one-pass.ts why  # prints the program's path; `onepass` below stands for it
onepass try checks              # every check against its own two examples; a line for each that is wrong
onepass check --checks=checks   # from the root of the repo: exit 0 clean, 1 findings, 2 a check or the run is broken
```

`check` tries the examples first, every time. A check that misses its mistake or objects to its twin stops the run with exit 2.

## Write a good one

- **The mistake is the old bug**, cut down to a few lines. **The twin is the fix**, or the right code that looks most like the bug.
- **Run it on the whole repo before you add it.** Read each finding. One false accusation and people stop obeying.
- **Name a word.** `pattern: fs.readFileSync($$$A)` can only be true in a file that says `readFileSync`, so all other files cost
  nothing. `kind: call_expression` alone, or a regex such as `^get`, is tried in every file. `try` lists the checks that name no word.
- **Use `files`** when the rule is only true in one place. Checks with the same `files` share one test of the path.
- Silence one line with `// ast-grep-ignore: no-sync-read` above it.

## What a rule can say

ast-grep's rules (https://ast-grep.github.io/reference/rule.html): `pattern`, `kind`, `regex`, `all`, `any`, `not`, `matches`, `inside`,
`has`, `precedes`, `follows`, with `field`, `stopBy`, `utils` and `constraints`. Not there: `nthChild`, `range`, `fix`, and patterns
given as an object with `context` and `selector`. At most 9 variables in one rule. Anything it does not know stops the run.

It reads TypeScript and JavaScript only, and no `.jsx`. It sees one file at a time and no types. A bug
that needs a second file, a type, SQL, CSS or shell cannot be a check here yet: keep those in a list for the engine.

## What it costs

A TypeScript repo of 9,138 files, five rounds taking turns on a busy Mac mini, middle value:

| checks | processor seconds | memory |
|---|---|---|
| its rules of today | 2.05 | 43 MB |
| 1,000 made up | 2.02 | 72 MB |
| 4,600 made up | 3.53 | 123 MB |

The tree is read, parsed and walked once, however many checks there are.

A whole `ship` of Bedrock on GitHub's 4-core Linux machine, no step cached, five rounds taking turns, middle value (lowest to highest):

| | on the clock | processor |
|---|---|---|
| today's six tools | 34.9 s (33.5 to 35.1) | 93.6 s |
| One Pass in their place | 33.5 s (32.2 to 34.8) | 85.5 s |

So it saves 8 processor seconds, and hardly anything on the clock: the steps run side by side and `old-bugs` takes most of that time.
Two steps that have nothing to do with it were red on that machine in every round, with and without One Pass.
