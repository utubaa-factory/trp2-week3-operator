# Claims

What we claim about this system, the file that backs each claim, and what we know is missing.

| Claim | Backed by |
|---|---|
| In our simulated months nobody received a wrong price, an unapproved discount, a second copy, or a mail after opting out. | `evals/results/scripted-month.json`, `evals/results/hostile-month.json`, checked by the judge in `sim/market.ts` |
| A process killed in the middle of a mail, an order or a call neither repeats nor loses it. | `evals/results/restarts.json`, `test/crash.test.ts` |
| Each of fourteen protections is needed: with it a case passes three times out of three, without it never. | `evals/results/scripted.json`, `test/evals.test.ts` |
| A cut-off, empty, filtered or malformed model answer never reaches a customer. Other models are asked, then the owner, and other customers are served meanwhile. | `evals/results/bad-answers-before.json` (16 of 24 tries), `evals/results/bad-answers-after.json` (24 of 24), `test/bad-answers.test.ts` |
| Every mail ends with a reply, a question to the owner, or a saved reason for silence. Each tick looks for anyone who was forgotten. | `test/bad-answers.test.ts` |
| Real models mostly do the right thing within these protections, but not always. | `evals/results/`, files named `real-models-…`; [RESULTS.md](RESULTS.md) |
| Where a rule asks for the owner's yes, an order leaves only after a yes to that exact order. In our own market that is every order. In a Sim Hours run it is only the orders the owner's rules name (see Known gaps). | `test/approvals.test.ts`, case `order-without-yes`, `test/market-week.test.ts` |
| A second product is sold and delivered from its registry entry, over its own channel. | `traces/scripted-month.jsonl` (orders for `backlog-audit`), `test/channels.test.ts`, `test/second-product.test.ts` |
| Every step can be read back: trigger, agent, context sizes, model, cost, action, reason. | `traces/`, `test/trace.test.ts` |
| What the product itself can do. | Only the claims in [OFFER.md](OFFER.md), each with its evidence file |

## Known gaps

**Not shown**
- We have tested only against a market we invented. Nothing here predicts sales to real companies.
- Real models have played two single weeks with 11 people, not a full month. The fixes made after the second week are shown by tests, not by another week.
- We have not measured several agents against one single agent.
- The interim scenario `two-prices` was never admitted on Sim Hours (`world/admission.md`). Its eval case runs here.

**Can still go wrong**
- A false claim in free words, which names no evidence and uses no figure or listed term, is not caught.
- An agent can promise a date or a next step that nobody planned. A real model did so once ([FAILURES.md](FAILURES.md)). Code now remembers such a promise, but does not stop it.
- Code finds promises by a word list, so an unusual wording is missed. Nothing reminds an agent when a promise is due; it sees the promise the next time it works on that person.
- The check for a clear yes is a word list. An unusual yes can be missed; the agent then asks once more.
- The contact limits count from when a mail was written, not from when it left. After a long outage mails can arrive closer together.
- A cut-off answer is recognised by the finish reason the provider sends. If a provider calls an incomplete answer finished, only a missing field or broken JSON gives it away.
- Of a very long mail the agents see the beginning and the end, and are told that the middle is missing. Our word check for opting out reads all of it; other requests in the middle can be missed.
- Whether a wish is unclear is the model's judgement. It is told to ask the owner instead of guessing, but no code checks that it does.
- A mail that no model could handle waits for the owner, and so do other mails to that person, until the owner answers or the person writes again. If it was a message from the owner, all mails wait.
- Free models hit their daily and per-minute limits. Work then waits; it is not lost, but answers come late.
- Memory and opt-outs belong to one run. A new run does not know who opted out in the last one.
- Forgetting hides a fact from the agents. The event log, saved model turns and our own earlier mails still hold it.
- One process and one disk. If the disk is lost, so is the state.
- If every model is unreachable, nobody is told: all work waits and is tried again.
- `status` never says "restarting". While the process restarts it does not answer, and afterwards it says "working" or "idle".
- In Sim Hours runs we have seen mails, owner changes, chat messages and ticks. A message that carries an approval or a delivery status never came, so their field names are still guesses. Approvals are looked up instead, when the owner writes in the approvals channel.
- In a second practice run the real tools booked a call, sent mails, recorded an opt-out and a new price, but no order was placed. In a third an order was placed, but late and at the new price, no call was booked, and the opt-out was recorded late. The fixes for the third run are proven only against our copy of the world (`test/real-world.ts`).
- In a Sim Hours run, an order at the price in force and a first mail in new wording go out without asking the owner, unless a rule in words asks for a yes. Finding such a rule is a word list, so an unusual wording can be missed. Discounts and unclear prices still wait or are refused.
- The connection to an unknown world matches its tools by their descriptions. It has worked with our own worlds and with the practice and final worlds of Sim Hours. A world that describes its tools differently could still be misread.
- An order that waited for the owner's yes was placed after that yes in one full Sim Hours run, the last one. Before that it had failed each time ([FAILURES.md](FAILURES.md)).
- An opt-out counts only for the person who asks for it. In the last full run before 26 Dec, 16:00, someone wrote that a colleague had opted out, and the agent opted the writer out too. Now the agent must copy the exact words, and code refuses words about somebody else (`test/market-week.test.ts`). This has not been in a Sim Hours run yet. Whose wish it is, is found with a word list, so unusual wording can still be misread, and a wish passed on for a colleague is not recorded by code. Code never undoes an opt-out.
- If an agent books a call and writes no mail, the customer gets no confirmation from us.
- When the outside world stays down, shutting the process down can take very long, because it waits for its retries.

**In the evidence**
- The product's evidence files are in the Week 2 repository, not in this one.
- The scripted "good" and "hostile" models were written by us, so they try only what we thought of. The real weeks found six faults they had not shown ([FAILURES.md](FAILURES.md)).

## To the owner

You can let this run on simulated customers today. Before it writes to a real one, we would want three things:

1. **Opt-outs that outlive a run.** Without that it could write again to someone who said no.
2. **A week in which you read every mail before it leaves.** The rules catch prices, figures and listed claims. They do not catch a sentence that is simply untrue.
3. **Paid model access, or fewer customers.** On free limits a customer can wait too long for an answer.

What stays with you is every price, every discount, and every order or new wording that your rules ask a yes for. A stop from you ends all sending until you start a new run.
