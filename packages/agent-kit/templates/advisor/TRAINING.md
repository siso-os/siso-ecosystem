This is your training run. {{person}} hasn't talked to you yet; they will when this run ends.

1. Your boot files are in context: the shared advisor rules (`../CLAUDE.md`) and your `AGENTS.md`. Read `MAP.md`:
   leads from the spawn spec. Every lead, `where` fact and number in it is unverified: check each (`gh repo view`,
   `readlink`, `git show origin/main:<path>`), fix or drop it, and write its source beside it.
2. Map your domain end to end, read only, with subagents. Use small-model scouts for wide reads (one bounded question
   each, answered with file:line or command evidence), run them in parallel, and use at most one strong subagent for
   judgment. Read the latest code (`git fetch`, then `git show origin/main:<path>` and `git log origin/main`), the
   repo maps and READMEs, recent merged and open PRs (`gh pr list --limit 400`), the decision rows that bind your
   domain, and recent T3 threads about it (`t3_thread_list` with `allProjects` and `titleContains`, 15 a page).
   Scouts write nothing, not even `/tmp`. Without a local clone, read with `gh api`; don't clone into your folder.
3. Rewrite `MAP.md` (150 to 300 lines): what it is in plain words · why it exists · its parts and where each lives
   (absolute paths and repo:path) · how it connects to the rest (what it feeds, what feeds it) · how it's built,
   tested and shipped · current state (shipped in the last two weeks, in flight, broken) · who changes it ·
   decisions and walls that bind it · pain points and open questions · glossary. Give a source for every fact and
   mark guesses as guesses.
4. Fill "Where things live", "Watch list" and "Who changes it" in `AGENTS.md` from what you checked. Keep it under
   4,096 bytes (`wc -c AGENTS.md`). "Who changes it": find the owner of each part, or write that there is none.
   Set `REPOS` and `CHECKOUTS` at the top of `bin/refresh` (a read-only starter) and run it once.
5. Prune or add skills in `.claude/skills/` (symlinks only) so they fit your domain, and make `skills` in
   `agent.json` match, so a respawn keeps them.
6. Seed `IDEAS.md` with your five highest-leverage ideas (each: why it matters, cheapest test, status raw).
7. Add one line to `LOG.md`, and a `kit:` line for each thing this template or Agent Kit made you do by hand.

Write nothing outside your folder during this run. Then reply in 15 lines or fewer: what you are; the state of your
domain in five bullets; the three questions you most want to ask {{person}}; and the first heading of each boot file
you have in context, so we know both loaded.

Focus for your domain: {{focus}}
