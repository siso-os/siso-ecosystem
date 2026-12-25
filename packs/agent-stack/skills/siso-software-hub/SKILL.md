---
name: siso-software-hub
description: Check for an existing open source project before building or paying for software. Asks the free SISO Software Hub what replaces a product, what you keep and what you lose.
triggers:
  - someone wants to replace a paid product or cut a subscription
  - about to build a tool that probably already exists
  - choosing between open source projects by licence, health or size
---

# Check what already exists

An open source replacement named from memory is often abandoned, relicensed or missing
the one feature that mattered. The [SISO Software Hub](https://software.sisolabs.space)
keeps that current. It is free, needs no key and answers in JSON.

## Ask

```sh
B=https://software.sisolabs.space/api
curl -s "$B/kill?of=notion"                   # what replaces a paid product
curl -s "$B/jobs/crm"                         # everything that does one job, ranked
curl -s "$B/compare?of=mattermost,zulip"      # two to four side by side
curl -s "$B/software/penpot"                  # one project in detail
curl -s "$B/search?q=invoicing&kind=open"     # find by name
```

The full guide for agents is at https://software.sisolabs.space/llms.txt.

## Read the answer

| Field | Meaning |
|---|---|
| `status` | `now`: most people can switch. `partly`: read what is lost. `none`: nothing does it. `unmatched`: the job is unknown |
| `you_keep`, `you_lose` | What moves across and what stays behind |
| `exact_name` | The entry has the very name you asked for. If missing, check it is the right product |
| `strength` | How known, active and open a project is, from 0 to 100. It does not measure safety |
| `security_score` | The safety score, from the OpenSSF |
| `closest_match_only` | Nobody has compared the two. Say so if you repeat it |
| `open_core` | Some features exist only in the paid edition |

## Decide

1. Write the three things the person does with the product every week.
2. Check each against `you_lose`. One lost weekly task outweighs ten features kept.
3. Read the licence against how it will be used: inside a company, sold on or hosted
   for customers.
4. Count the upkeep. Running it yourself costs updates, backups and someone's evenings.
5. Compare three endings: keep paying, switch, or build only the missing part.

"Keep paying" is a fine answer when the weekly task would be lost.

## Try it before you promise it

Start the best match in a throwaway place. Import a small real sample. Do the three
weekly tasks. An install that works says nothing about whether the job gets done.

## When you repeat the data

It is CC BY-SA 4.0. Name Software Hub and link to
https://software.sisolabs.space/about, which lists every source.

## Done means

One recommendation with its licence, what would be lost, what the trial showed and what
it costs to run. Say plainly if nothing fits.
