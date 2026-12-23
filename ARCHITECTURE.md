# Architecture

*In progress. The final version adds the agents, their tools and the registries.*

## Why a hand-built engine and not LangGraph

The brief allows "LangGraph or another suitable framework, or your own". We kept our own for three reasons.

**The hard part is sending, and a framework does not do that for us.** LangGraph saves where a run is. It does not know
whether a mail left the building. Its own documentation says a node starts again from the top after an interrupt, so side
effects must be safe to repeat. We would still have to build the outbox, the fixed keys, the lookup after a timeout and
the price check before sending. Those are most of this engine.

**One transaction covers the decision and the work.** Handling an event writes its records, its next events and its
outgoing actions, and marks the event done, in one SQLite commit. With a separate checkpoint store there would be two
commits, and a crash between them would need its own repair.

**It was already tested.** Moving this week would have meant proving every safety check again.

| LangGraph | Here | Where |
|---|---|---|
| Checkpointer | `step` saves each model reply before it is used; `event` and `outbox` hold the state of the work | `src/store/db.ts`, `src/agents/executor.ts` |
| Thread ID | Session plus person; one person's events run in order | `laneOf` in `src/store/events.ts` |
| Resume with no new input | On start, unfinished events go back in line and cut-off sends are looked up | `recover` in `src/store/` |
| `interrupt()` | The action is held in the outbox with an approval request. No code waits, so nothing runs twice when the answer comes | `askApproval` and `decide` in `src/store/outbox.ts` |
| Durability "sync" | SQLite with `synchronous=FULL`: every commit is on disk before we go on | `openDb` in `src/store/db.ts` |
| Store (long-term memory) | `memory`, with source, time and replacement; kept per session | `src/store/crm.ts` |

**What we give up.** There is no ready-made trace viewer or graph drawing. The recovery code is ours to maintain. SQLite
allows one process per database, which a lock enforces, so we cannot add workers. The database file needs a permanent
disk: if the disk is lost, so is the state.

**When we would change.** Several workers at once would need Postgres. That changes the files in `src/store/` and every
caller that relies on their synchronous calls. We would look at LangGraph again if the work became long graphs of model
steps with few outside effects.
