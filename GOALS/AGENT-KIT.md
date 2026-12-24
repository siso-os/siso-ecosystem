# What Agent Kit is

**Agent Kit is everything we know about agents, distilled so that every agent we run starts at its best and keeps getting
better.** It covers the whole subject, from the theory of how a model reasons down to the one script that saves an agent
ten commands. The goal is to give each agent whatever makes it more capable, and to learn from everything each agent does.

The skills and instructions an agent loads are the output. Creating agents (`packages/agent-kit`) is one tool. Neither is
the whole of it.

## The big picture

Everyone can rent the same models, and they get smarter every few months. What nobody can rent is what goes around the
model: a real problem worth solving, the knowledge to solve it well, the tools, proof that it worked, and a memory of every
mistake. That is what we build. Businesses bring the problems. Agents do the work.

**A company has people. We have agents. Agent Kit is everything a company would do for its people:** who to pick for which
job, what they know on day one, the tools they get, how teams work together, how we tell good work from bad, and how
everyone learns from one person's mistake.

```
   a business with a real problem  ──asks, pays, corrects──▶  AGENTS DO THE WORK
                 ▲                                            Agent Kit ........ makes the worker good
                 │                                            Bedrock .......... makes the software good
        a better result, for less                             Knowledge graphs . hold what the world knows
                 │                                            UI hub ........... hands over finished parts
                 │                                                    │
   the next job starts better  ◀──sorted to the part that can──  what happened: what worked, what broke,
                                  stop it happening again        what a person had to correct
```

**Why this part matters so much:** agents build all of it. A better agent distils the knowledge better, improves Bedrock
faster and serves a business for less. It also improves Agent Kit, which makes the next agent better. No other part lifts
every part, including itself.

**What breaks the loop:** something good gets made, written down and never used. So nothing here counts as built until the
agents it was made for use it. Before you make something new, get something we already have used.

## What belongs here

Anything that could make an agent better. No source is too small or too abstract. Collect widely, distil hard.

| Subject | For example |
|---|---|
| Theory and philosophy | How models reason, what autonomy needs, first-principles thinking, open debates |
| Research | White papers, the model labs' engineering posts, talks, what leading practitioners do and where they disagree |
| Models | Which one is best for which job, at what effort and what cost |
| Prompts and context | What to say, what to leave out, how much an agent can hold |
| Skills | Know-how an agent opens when a job needs it |
| Tools and scripts | One command in place of ten; what agents run most and what should replace it |
| The agents themselves | Roles such as builder, scout, checker and owner, and the instructions each one works from |
| Working together | Who owns what, handing work over, talking to other agents and to people |
| Memory and continuity | What survives a long job, a restart or a change of model |
| Running many | How many fit on a machine, what they cost, what they wait for |
| Guards | What an agent must never do, and which guards only slow good work down |
| Testing | Whether a skill, prompt or model change really helps |
| Experience | What our agents did, where they were corrected, what worked |
| What failed | Ideas that were tried and dropped, and why |

A subject missing from this table is a gap to fill. It is not out of scope.

## Source first, then distilled

- **Keep the source as it was.** What someone said, or what an agent did, is never rewritten. It keeps its link and date.
- **Distil beside it.** A distilled claim says when it applies, who disagrees, and whether we tested it or only read it.
- **Distil again** when a better model or new evidence arrives. The source makes that possible.
- **Point, do not copy.** The library can grow without limit. What an agent loads has to stay small.

## The forms a lesson can take

| Form | Use it when |
|---|---|
| Tool or script | A machine can do the step every time |
| Guard | The mistake is serious and a machine can recognise it |
| Agent role | The same kind of work keeps coming back and needs its own way of working |
| Skill | An agent needs know-how for some jobs and not others |
| Standing instruction | Every agent needs it on every job. This is the most expensive form, so it is the last choice |
| Measured decision | There is a best answer, with a date to look again |
| Knowledge | It is worth finding on request |

## One core, then layers

1. **Core:** what is true for any agent.
2. **Organisation or client:** their rules, their tools and their team of agents.
3. **Project:** what this codebase or job needs.
4. **One agent:** its own memory, decisions and corrections.

Improvements travel down from the core. General lessons travel back up, without the client's name or data. Any agent that
uses the kit may improve it, and says why.

## How a lesson gets in

1. **Find it**, in the outside world or in our own agents' work.
2. **Distil it** into one claim with its source.
3. **Test it** on real jobs, with and without. Keep it out of the standing instructions until it wins.
4. **Place it** in the strongest form it can take, at the right layer.
5. **Send it out** to every agent it applies to.
6. **Check it.** Did agents need fewer corrections? Retire what stopped helping.

## How it reaches an agent

| Route | State on 23 Dec 2026 |
|---|---|
| **When the agent is made** | Works for the kinds that have a template: `bin/siso-agent-kit.ts spawn` |
| **When it logs in** | Works on our own machines, from one shared folder of instructions, skills, roles and guards |
| **When it opens a project** | Works for projects that name their skills in `kit.lock` ([ADR-007](../docs/adr/ADR-007-one-kit-skills-by-name.md)) |
| **When it asks** | One page for how to work: [every answer with its proof](../corpus/strata/19-agents-at-work.json), read whole. `siso how` prints it on our machines and [the Agent Kit site](https://agents.sisolabs.space/know/) shows it to everyone. On 48 new questions it answered 34 in full and 8 in part, and said "not here" to the other 6. Search over the same answers found almost none. Weak for everything else: sources sit in separate places |
| **Back again** | Half by itself. Each morning the correction people make most often becomes one open job. Testing the fix and placing it still take an agent |

## How it fits with the rest

| Part | What it is for | What Agent Kit takes from it | What Agent Kit gives it |
|---|---|---|---|
| **Clients and our own products** | Real problems, and the money that pays for the work | What people asked for, what they corrected, what worked | Agents that need less correcting |
| **[Bedrock](BEDROCK.md)** | The best way to build software | Checks and shared code its agents can lean on | Agents who build it well, and who bring back what they hit |
| **Knowledge graphs** | What the world knows, about everything | The part about agents, models and the people who use them best | Agents who read, check and distil it |
| **UI hub** | Finished interface parts | Parts to use in place of building again | Agents who know it is there and reach for it |
| **The runtime** | Where agents run: machines, logins, plans | What was slow, stuck or expensive | How many to run, on which model, and when to stop |
| **Open source** | Shows strangers what we can do | What outsiders find useful or broken | The tools worth giving away |

## Where a lesson goes

Something went wrong, or went very well. Ask what would have to change so it never depends on luck again.

| What happened | It belongs in |
|---|---|
| The code was wrong, and a machine could have caught it | Bedrock, as a check |
| The agent worked badly: did the wrong thing, stopped early, asked when it could act, forgot, used the wrong model, or collided with another agent | Agent Kit |
| Nobody knew a fact about the outside world | The knowledge graphs |
| A part was built again that we already had | The UI hub if it is interface, Bedrock if it is code. If the agent never looked, Agent Kit too |
| It is only true for one client | That client's own project, and nowhere else |
| The machine was full, slow or signed out | The runtime |

Often it is two of these. Fix both. A lesson with no home on this list is a gap worth reporting.

Nobody has to carry it. A fix on the main of one of our projects is in `siso ask` within a day, when its commit message says what went wrong and
why. When we mend the same mistake in a second project, or on another day, an agent is started that tries to make a check of it. So the place to
write a lesson down is the commit that mends it.

## How we know it is working

- An agent can ask how to do its job better and get our best answer with its source, or a plain "we do not know yet".
- One correction from a person changes every agent it applies to, and that correction stops coming back.
- Nobody builds an agent tool that we already have.
- Given the same job and the same model, an agent with the kit does better than one without it. It is the test of Agent Kit as a
  whole. **Measured on short jobs on 22 Dec 2026: no real difference in being right** (the middle model 29 of 30 with it and 27 without,
  the largest 13 of 14 both ways). It answered questions about our own systems faster, and made
  code fixes dearer for the middle model.
  Long jobs, where agents really stop too soon, are not measured yet.
