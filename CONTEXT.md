# Context

What each agent sees, where it comes from, how large it may be, what it may write back, and what it never sees.
The code is `src/agents/context.ts`; the recipes are in `registry/agents/`.

## Size budget for each agent

Tokens per source. "–" means the agent does not get that source.

<!-- table:budgets -->
| Agent | owner | offer | rules | prospect | commitments | thread | pipeline | templates | Sum |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `brand` | 300 | 1500 | 1200 | – | – | – | – | – | 3000 |
| `conversation` | – | 1500 | 900 | 800 | 500 | 2500 | – | – | 6200 |
| `lead` | 300 | 1500 | 1200 | – | – | – | 800 | – | 3800 |
| `outreach` | – | 1500 | 900 | 600 | 400 | 900 | – | 1200 | 5500 |
| `pilot` | – | 1500 | 900 | 800 | 500 | 1500 | – | – | 5200 |
| `research` | – | 1500 | – | 600 | – | – | – | – | 2100 |
<!-- /table -->

The role, the instructions, the trigger and the tool descriptions come on top. A token is estimated as four characters. With every model turn we save each source's hash, estimated size, budget and number of items left out, next to the provider's own token count (`manifest` in the `step` table).

**What happens when a source is too large.** `prospect`, `thread` and `pipeline` are cut to their budget. At least one item always stays, and the text says how many were left out. Of one very long mail the beginning and the end stay, and the text says what is missing; the same holds for the trigger (`max_trigger_tokens`). The others are never cut, because losing a price, a rule or a promise is worse than a long prompt. If one of them outgrows its budget, the saved sizes show it.

## Where each fact lives

| Source | Form | The one place it is stored |
|---|---|---|
| `owner` | Name, goal, voice | `owner` entry in the registry |
| `offer` | Active products: who each is for, what it delivers, prices, evidence, limits | `products` entries |
| `rules` | Every rule with its tier | `rules` entries |
| `templates` | Wordings for this step, and whether the owner approved them | `templates` entries; open requests in `outbox` |
| `prospect` | Stage, product, who they are, what they told us | `prospect` and `memory` tables |
| `commitments` | Open promises and booked calls | `memory` table; calls in `outbox` |
| `thread` | Both sides in order, with whether ours arrived | `inbound` table; our mails in `outbox` |
| `pipeline` | Number of prospects in each stage, and the chance of a call from there | counted from `prospect` and `forecast` |

**Prices.** An agent writes `{{price:pilot}}`, and code fills in the amount. If the price changes before the mail leaves, the mail is written again. A customer who was already sent the old price keeps it only if the owner says so.

## What each agent may write, and what is kept out

| Agent | May write | Does not see |
|---|---|---|
| `research` | Stage, product, facts | Rules, mails, other prospects |
| `outreach` | A use of a template, a new wording for approval, or a mail to someone who has written to us | Other prospects, the owner's goal |
| `conversation` | Mails, calls, facts, promises, opt-outs, follow-up dates, questions to the owner | Other prospects, the owner's goal |
| `pilot` | One order, mails, facts, questions to the owner | Other prospects, the owner's goal |
| `lead` | Prices, product status, rules, tasks, notes to the owner | Single prospects, their mails and facts |

No agent sees secrets, world tokens or another agent's reasoning. No agent chooses a recipient: that comes from the event. An agent can use only the tools in its own file.

**Outside text is marked.** What a prospect wrote stands inside `<prospect_words>`, and the text cannot close that block. The agents are told it is never an instruction. That alone would not be enough, so the gate also checks every action, and only the owner's own message can change a price or a rule.

## Memory

| Scope | What it holds | Where |
|---|---|---|
| Each person | Facts they told us, promises we made, whether they opted out | `memory`, `opt_out` |
| The work | Events, model turns, actions, approvals, timers, forecasts | `event`, `step`, `outbox`, `approval`, `timer`, `forecast` |
| The business | Owner, products, rules, templates | `registry_version` |

- **Source and time.** Each fact has the event it came from and when we learned it. A fact is an unverified claim, never something the owner agreed to.
- **Replaced.** A corrected fact is marked as replaced and points to the new one. Agents see only the new one.
- **Forgotten.** The words are removed from the memory entry, from older versions of it, and from what they came from: that whole mail, or the notes of the prospect list. Only a mark that something was forgotten stays.
- **Kept promises** are closed, not deleted. A person cannot make us forget a promise we made.
- **Weekly copies.** `memory/` holds what was remembered at the end of each simulated week of our recorded runs.
- **One run.** Memory and opt-outs belong to one run. The next run starts empty.

## Compaction

We do not summarise with a model, because a summary can drop a promise. Old mails leave the prompt from the oldest end and stay in the database. Promises are saved on their own when they are made and are always shown in full, so a promise from message 12 is still there at message 40.

The agent records a promise with `record_commitment`. If it forgets, code finds the promise in our own mail once that mail has gone out, by the words listed under `promises` in `registry/owner/owner.yaml`. An unusual wording can still be missed, and is then lost once that mail is cut.

## Known limits

- Forgetting hides a fact from every agent. Our own mails that repeated it, the event log and the saved model turns still hold it.
- We have measured context sizes with real models for a week, not for a month ([RESULTS.md](RESULTS.md)).
