# What Bedrock is

**Bedrock is the search for the perfect form of software.**

Suppose God handed down the code: finished, flawless, with nothing to add and nothing to take away. How would it be
shaped? How would it prove itself right? How fast would it build? How would thousands of agents change it at once
without breaking it? Bedrock works backwards from that code. It takes every problem in software, asks what the perfect
answer would be, finds the best answer anyone has today, and keeps closing the distance between the two.

It never finishes. There is no final answer to "what is the best architecture?", because reaching a better one shows
you the next. So Bedrock is not a set of answers to look up. It is the thing that keeps making the answers better, and
everything built on it gets better at the same time.

It is one of several systems that feed each other. [How they fit together](SYSTEMS.md) shows the rest.

## The God Questions

God Questions are the most important questions in software. They are never closed, only answered better.

| Area | The question |
|---|---|
| **Form** | What is the right shape for a system, so that any part can change without disturbing the rest? |
| **Truth** | How do we know that code is right, without a person having to read it? |
| **Speed** | How close to instant can the step from an idea to a proven change become? |
| **Memory** | How does a mistake made once become impossible everywhere? |
| **Minds** | How do many agents think and build together better than the best one alone? |
| **Leverage** | How does ten times more compute become ten times better software, and not ten times more code? |
| **Foundations** | What runs beneath everything, costs almost nothing and does not fall over? |
| **Trust** | How is a system safe when some of the agents, code or people around it are not? |
| **Beauty** | What makes an interface obviously right, and can a machine learn to see it? |
| **Purpose** | What does every business need from software, and what is truly different about each one? |
| **Growth** | How does Bedrock get better at making itself better? |

A question belongs here if it would still matter with unlimited compute, and if a better answer would make many smaller
problems disappear. If a few strong agents could settle it in an afternoon, it is a task. Go and do it.

## One map of every problem

Each God Question breaks into problems, and those break into smaller ones, down to something a person or an agent can
work on. They are connected: a better answer to one lifts the ones that depend on it. Every problem on the map holds:

- **The ideal.** What the perfect answer would look like, if nothing stood in the way.
- **The best answer today,** and the proof that it is the best.
- **The gap** between them, measured where it can be.
- **What has been tried and failed,** and what would have to change to try it again.
- **Where people disagree,** with both sides, and what would settle it.
- **What to try next.**

The map lives in `GOALS/map/`, one file for each question above. `node bin/siso.ts ask` names the problem behind
what you asked, with the ideal, the best answer today and what to try next. Add `--also "<the words an expert would use>"`
and our records answer too. When it is not sure it says so and stops, because in a blind test our closest misses made an
agent's answers worse. `--near` shows them, and the three nearest problems. `node bin/siso.ts ask --next` lists what to work on: the answers with the weakest proof, those asked about most first, each with an experiment to try.
Found a better answer? Change it there, say how sure you are (`held` by a check, `shown` by a measurement, or `said` by
somebody) and link the proof.

Everything else in Bedrock serves that map.

| Part | What it is for |
|---|---|
| **Knowledge** | The raw material: white papers, philosophy, first principles, books, debates, new inventions, other teams' code, the great engineers, and every failure of our own |
| **Experiments and benchmarks** | How we find out which answer is better, instead of arguing about it |
| **Checks** | An answer so certain that a machine can refuse the mistake, for good |
| **Packages and infrastructure** | An answer already built: testing, CI, data, deploys, sandboxes, the shared code clients run |
| **Spells and guides** | An answer an agent can carry into any task |
| **Decisions** | An answer for now, with the date to challenge it |

Keep the original source beside every distilled lesson. A smarter model will read more in it than today's model did.

## How it compounds

1. **Meet a problem,** in a client's product, in our own work, or in the research.
2. **Find its place on the map.** One bug usually belongs to a whole class of bugs. Solve the class.
3. **Attack the gap.** Gather what the world already knows, then try to beat it. Aim for the ideal, not for slightly
   better than yesterday.
4. **Prove it.** The better answer wins on evidence. Reputation and confidence count for nothing.
5. **Make it real,** in the strongest form it can take.
6. **Send it everywhere.** Every agent and every project gets the better answer, old ones included.
7. **Attack it again** when a stronger model arrives. What was impossible last year may be a day's work now.

The people and agents who use Bedrock are what improves it. More use has to mean better answers.

## Do not shrink it

Bedrock has been written down too small more than once. It is not only shared code, or only a set of checks, or a
library of what is already known, or one number to push down. Each of those is a part. If a description makes it sound
easy to finish, the description is wrong.

Two things keep it honest:

- **Perfect is the direction, never a claim.** Nothing here is called perfect, and an answer counts only when it has been
  tested against something real.
- **It should free the smarter models that come next.** Give them knowledge, tools and proof. Remove any rule that only
  made up for a weaker model.

## Where it stands on 23 December 2026

Found, checked and sent out: that part works, and it runs by itself. Choosing the next question and answering it still takes
somebody who sits down to do it.

| Part | Today | What is missing |
|---|---|---|
| God Questions | The eleven above, broken into 126 problems. Every one has its ideal and a first answer: 81 are held by a check or in use, 43 were measured, 2 are only somebody's word | None is final. A bank of more than 1,600 questions is kept outside this repo and has not been compared with the map |
| Knowledge | `corpus/`, `docs/adr/` and the map, searched with `node bin/siso.ts ask`. It also shows what people outside say, as leads, from `~/.siso/ask-feeds/*.jsonl` (row format: `packages/knowledge/kb/feeds.ts`) | Agents rarely ask, and what they asked stays on each machine in `~/.siso/asked.jsonl` |
| Experiments | The same ticket given to agents with and without an answer, and a hidden scorer: S19-038 to S19-064 | One model built nearly everything. No second maker has repeated the main results |
| Checks | Ten mistakes are looked for in every changed line. `siso drills` tries to break into a sign-in on the running program, `siso pay-drill` pays, fails to pay and asks for the money back, and `siso repeat-drill` sends one request twice | The payment drill still needs a file that says how the shop is used |
| Reaching every repo | A check that lands becomes a release by itself, and repos on the kit take it by themselves: the busy ones within about an hour, the small ones once a day | A product that is not on the kit hears nothing |
| Packages and infrastructure | `packages/`, with the client guide in [Build on Bedrock](BUILD-ON-BEDROCK.md) | Few products run them yet |

The real test: give two equal agents the same hard task, one with Bedrock and one without. The one with Bedrock should
build something better, faster, with fewer mistakes. Measured on 22 and 23 December 2026, on small projects:

| What the agents had | Without | With |
|---|---|---|
| They could ask Bedrock | 7 of 24 hard tickets right | 8 of 24 |
| The same knowledge as a check that runs with the tests | 7 of 24 | 19 of 24 |
| That check on a project its rules had never seen | 0 of 32 | 27 of 32 |
| A payment that is tried on the running shop | 0 of 5 shops | 5 of 5 |
| A sign-in that is tried on the running site | 0 of 5 sites | 5 of 5 |

So knowledge that waits to be asked for changes little, and an answer that a script can check becomes a check. A check that is
wrong once does harm: agents who caught it accusing right code stopped obeying it (S19-060).

## How it gets better by itself, and where it still needs you

1. An agent asks something, or a check fails in some repo. *By itself.*
2. What had no good answer goes on a list, the most needed and weakest first: `node bin/siso.ts ask --next`. *By itself.*
3. Somebody takes the top one, looks for the best answer outside, and tries it on agents who do not know they are watched. *By hand.*
4. What held becomes a check with a planted mistake it must catch, or a line on the map with its proof. *By hand.*
5. The change is tested, released and taken over by every repo on the kit. *By itself.*
6. The next pull request in each repo meets the new check, and a wrong one shows there first. *By itself.*

Steps 3 and 4 are the work. To take over, load the `siso-bedrock-owner` skill and start at "Pick it up again".
