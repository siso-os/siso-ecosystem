# What Agent Kit is

**Agent Kit is everything we know about agents, distilled so that every agent we run starts at its best and keeps getting
better.** It covers the whole subject, from the theory of how a model reasons down to the one script that saves an agent
ten commands. The goal is to give each agent whatever makes it more capable, and to learn from everything each agent does.

The skills and instructions an agent loads are the output. Creating agents (`packages/agent-kit`) is one tool. Neither is
the whole of it.

[Bedrock](BEDROCK.md) is the same idea for building software. Agent Kit is for the agents who build it, and for every
other job an agent does.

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

| Route | State on 22 Dec 2026 |
|---|---|
| **When the agent is made** | Works for the kinds that have a template: `bin/siso-agent-kit.ts spawn` |
| **When it logs in** | Works on our own machines, from one shared folder of instructions, skills, roles and guards |
| **When it opens a project** | Works for projects that name their skills in `kit.lock` ([ADR-007](../docs/adr/ADR-007-one-kit-skills-by-name.md)) |
| **When it asks** | Weak. Sources sit in separate places, and no single index covers them |
| **Back again** | By hand. Agents write lessons down, and few reach the kit |

## How it fits with the rest

- **The knowledge graphs** hold what the world knows, about everything. Agent Kit distils the part about agents.
- **Bedrock** holds how to build software. An agent's mistake in code is usually fixed there. An agent's mistake in how
  it worked is fixed here.
- **The UI hub** holds the interface parts that agents pull from.
- **The runtime** is where agents run. Agent Kit says how to run them well.

## How we know it is working

- An agent can ask how to do its job better and get our best answer with its source, or a plain "we do not know yet".
- One correction from a person changes every agent it applies to, and that correction stops coming back.
- Nobody builds an agent tool that we already have.
- Given the same job and the same model, an agent with the kit does better than one without it. **This has not been
  measured yet.** It is the test of Agent Kit as a whole.
