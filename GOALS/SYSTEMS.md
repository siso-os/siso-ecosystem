# How the open parts fit together

SISO builds business software, with agents doing the work. These are the parts anyone can use. Each one answers a single question.

[See it with pictures](https://www.sisolabs.space/ecosystem/).

This page is written by a script from one data file, so a change made here is lost.

### What do we know?

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Great Library](https://library.sisolabs.space)** | Where do I look up anything we know? | The one door to all of it: open source projects, people and what they said, software swaps, screen parts and our own work. Each shelf keeps its own address | Search the site, or `node bin/gls search "<words>"` for our own work |
| **[People Graph](https://github.com/siso-os/siso-people-graph)** | Who knows this best, and what exactly did they say? | The people who made things, and claims from their talks and videos, each with the speaker, the quote and the link. Its public site is Source Hub, the people shelf of the Great Library | See its README |
| **[Software Hub](https://software.sisolabs.space)** | What do businesses pay for, and what open source replaces it? | 87,000 paid products, 74,000 open source projects, which replaces which and what you would lose, and a stack for each of 3,665 industries | Search the site, or `GET /api/kill?of=notion` |
| **[God Questions and spellbooks](https://github.com/siso-os/siso-ecosystem/tree/main/GOD-QUESTIONS)** | Which question, answered better, would change everything after it? | Questions that are never finished, only answered better, and prompts an agent can carry into any task | `node bin/siso.ts spell gq-lookup GQ-023` |

### What can I reuse?

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[UI Hub](https://ui.sisolabs.space)** | What makes a screen good, and what can I take? | Screens, parts, motion and research, sorted by field, with our own taste on top | Search the site |
| **[UI Bank](https://github.com/siso-os/siso-ui-bank)** | How do I get a working business screen from a short description? | A compiler: a data model, a brand and a short screen spec go in, a checked page comes out | Start with the `examples/` folder, or run `node bin/siso-ui-bank-mcp.ts` to let an agent ask |

### How do we build it right?

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Bedrock](https://github.com/siso-os/siso-ecosystem)** | What is the perfect form of software, and how do we get there? | The best answers so far to every problem in building software, from philosophy to code that already works, and the checks that hold them in place | `node bin/siso.ts ask "<question>"` |

### How do agents work?

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Agent Kit](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/AGENT-KIT.md)** | How does an agent do its best work? | Everything we know about agents: models, prompts, skills, teams, memory, guards, and what failed | Read its page |
| **[Agent stack](https://github.com/siso-os/agent-os/tree/main/work/kit)** | How does a project get our agent instructions and tools? | The start-up file, the guides, and the server behind `spell_query` | `node bin/siso-install.ts --check` |

### How do people hear about us?

| System | The question it answers | What it holds | How to ask it |
|---|---|---|---|
| **[Labs sites](https://www.sisolabs.space)** | Where does the public see our work, and how does a new site join? | Every public site, with one menu, one footer and one set of numbers, and the nightly jobs that keep them fresh | Open the menu on any of our sites |

## What each one hands to the next

Of 18 links, 15 are joined, 1 depend on someone moving things by hand, 2 are half built, and 0 are not built yet.

| From | To | What it hands over | Today | How we know |
|---|---|---|---|---|
| Bedrock | Agent stack | Answers an agent can look up while it works | joined | `spell_query` with domain `corpus` reads Bedrock |
| Agent Kit | Bedrock | Better agents to build it, who bring back what they hit | joined | What we learn while mending our agents can be asked the next day, and what went wrong twice starts an agent that makes a check or says why not. No agent started that way has landed a check yet |
| People Graph | Bedrock | What the best engineers think, in their own words | joined | Every morning over 24,000 claims go into Bedrock's search, which quotes them as leads to test |
| People Graph | UI Hub | The best designers and what they say | joined | Quotes from the People Graph appear beside the part they change, looked for every night and checked word for word. The designers themselves are still typed in by hand |
| People Graph | Software Hub | The people and companies behind each product | joined | Shown on its `/makers` page |
| Great Library | Agent Kit | What already exists, before an agent builds it again | joined | `siso have <words>` asks the Library first, from the copy of our code every machine keeps. Seen working on the Mini and on Pitt |
| People Graph | Great Library | The people shelf | joined | The Library's front page opens Source Hub, where every quote opens the video at that second |
| God Questions and spellbooks | Great Library | The open questions | joined | The Library lists the ones we are still working on, each with its own page |
| Software Hub | Great Library | The software shelf | joined | The Library's front page opens it, with three swaps to try |
| UI Hub | Great Library | Every kind of screen part, and the one to take first | joined | One shelf of the Library's search, read live from the hub's own list of 130 kinds and their versions. `siso have pricing table` names the part; before, it named finance libraries |
| UI Hub | Software Hub | The menu, the footer and the look's colours | joined | A menu line changed once on 24 December showed on the live Software Hub without a release. Its page parts are still its own copy |
| Software Hub | Bedrock | The open source that replaces each paid product, and which kinds of software to build next | joined | Every business block is matched to the Hub's jobs each day, so `siso ask --next` says how many trades pay for it. Nothing starts building a block from that |
| UI Hub | UI Bank | The look and the rules for a compiled screen | joined | UI Bank wears any of the hub's 133 looks, and its six kinds of screen are laid out after the parts the hub picks. 112 of them run on the hub |
| UI Bank | UI Hub | Whole working apps, to try a look on | joined | The hub runs UI Bank's example apps on its front page and on every look |
| Agent Kit | Labs sites | The page that shows the kit, its open skills and what our tests say | joined | `com.siso.labs-numbers` reads the skills, stars and test results every night and publishes the site |
| Agent stack | Agent Kit | A way into other projects | by hand | Its README says how to add both to one project. Somebody has to run those lines |
| Bedrock | UI Bank | The data model a screen is compiled from | half built | UI Bank runs Bedrock's own reader of data models, and each release should bring it the repairs. The first delivery has not been seen yet |
| UI Hub | Labs sites | The menu, the footer and the look's colours | half built | A menu line changed once on 24 December showed on every site that loads the shared menu. Four sites wait for the Agent Kit to go live before they are in step, and buttons, cards and tables are still copied by hand |

## The bigger picture

What each main part is for in the end. These are aims, not what it does yet. When two jobs look equal, do the one that gets closer to the last column.

| Part | What it does | At 100 times the size | The impossible job |
|---|---|---|---|
| **Bedrock** | Makes the software good | Every team's mistakes land in one place, so a bug that hurts one project is blocked in all the others. | Software with no mistake in it that anybody has made before. |
| **Agent Kit** | Makes the agents good | Every agent starts with what all the others have learned. Nobody teaches the same lesson twice. | Agents that get better at the job by themselves, and share it with every other agent the same day. |
| **UI Hub** | Makes the screens good | Every screen worth copying is on the shelf: tested, easy to use and ready to take. | The best of every screen ever made, in one place, so nobody starts from a blank page again. |
| **Great Library** | Finds what already exists | Everything the world has published that helps somebody build, kept fresh by agents. | All the world's knowledge in one search, kept up to date for close to nothing. |
| **People Graph** | Finds who knows best | Every maker in every field, each with their own words and the second they said them. | Everyone who ever made something, in one place, so any question reaches the person who knows best. |
| **Software Hub** | Shows what businesses pay for | Every tool a business rents, with an honest answer from people who have used both. | No business pays for software just because it didn't know there was a choice. |
