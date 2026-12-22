# How the open parts fit together

SISO builds business software, with agents doing the work. These are the parts anyone can use. Each one answers a single question.

This page is written by a script from one data file, so a change made here is lost.

### Making things

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Bedrock](https://github.com/siso-os/siso-ecosystem)** | What is the perfect form of software, and how do we get there? | The best answers so far to every problem in building software, from philosophy to code that already works, and the checks that hold them in place | `node bin/siso.ts ask "<question>"` |
| **[UI Hub](https://ui.sisolabs.space)** | What makes a screen good, and what can I take? | Screens, parts, motion and research, sorted by field, with our own taste on top | Search the site |
| **[UI Bank](https://github.com/siso-os/siso-ui-bank)** | How do I get a working business screen from a short description? | A compiler: a data model, a brand and a short screen spec go in, a checked page comes out | Start with the `examples/` folder, or run `node bin/siso-ui-bank-mcp.ts` to let an agent ask |
| **[Software Hub](https://software.sisolabs.space)** | What do businesses pay for, and what open source replaces it? | Paid products, the open source that replaces them, and a stack for each industry | Search the site, or `GET /api/kill?of=notion` |

### Knowing things

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[People Graph](https://github.com/siso-os/siso-people-graph)** | Who knows this best, and what exactly did they say? | The people who made things, and claims from their talks and videos, each with the speaker, the quote and the link | See its README |
| **[Great Library](https://great-library-of-siso.pages.dev)** | What have we made and studied, and which version is current? | A catalogue of our own works and collections. People Graph is its people collection | Search the site, or `node bin/gls search "<words>"` |
| **[God Questions and spellbooks](https://github.com/siso-os/siso-ecosystem/tree/main/GOD-QUESTIONS)** | Which question, answered better, would change everything after it? | Questions that are never finished, only answered better, and prompts an agent can carry into any task | `node bin/siso.ts spell gq-lookup GQ-023` |

### Doing the work

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Agent Kit](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/AGENT-KIT.md)** | How does an agent do its best work? | Everything we know about agents: models, prompts, skills, teams, memory, guards, and what failed | Read its page |
| **[Agent stack](https://github.com/siso-os/siso-agent-stack)** | How does a project get our agent instructions and tools? | The start-up file, the guides, and the server behind `spell_query` | `node bin/siso-install.ts --check` |

## What each one hands to the next

Of 10 links, 6 are joined, 1 depend on someone moving things by hand, 1 are half built, and 2 are not built yet.

| From | To | What it hands over | Today | How we know |
|---|---|---|---|---|
| Bedrock | UI Bank | The data model a screen is compiled from | joined | UI Bank compiles Bedrock's EDG v2 |
| Bedrock | Agent stack | Answers an agent can look up while it works | joined | `spell_query` with domain `corpus` reads Bedrock |
| Agent stack | Agent Kit | A way into other projects | joined | Its README shows how to add both to one project |
| People Graph | Bedrock | What the best engineers think, in their own words | joined | Every morning 24,440 claims go into Bedrock's search, which quotes them as leads to test |
| People Graph | Software Hub | The people and companies behind each product | joined | Shown on its `/makers` page |
| People Graph | Great Library | The people collection | joined | Listed as one of its collections |
| Agent Kit | Bedrock | Better agents to build it, who bring back what they hit | by hand | Same repo; lessons are moved by whoever finds them |
| Software Hub | Bedrock | The open source that replaces each paid product, and which kinds of software to build next | half built | A daily job puts 254 jobs and 2,759 compared products into Bedrock's search. Its 25 business blocks aren't matched to those jobs yet |
| People Graph | UI Hub | The best designers and what they say | not yet | The hub lists 67 designers, typed in by hand, with nothing they said |
| UI Hub | UI Bank | The look and the rules for a compiled screen | not yet | UI Bank still ships its own design presets |
