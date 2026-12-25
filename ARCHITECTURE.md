# Architecture

One Node.js process and one SQLite file. Events come in, one agent at a time decides, code checks it, and only then does anything leave.

```
event -> event table -> team.ts picks an agent -> agent calls tools -> gate -> one commit -> outbox -> gate again -> mail, calendar, orders, owner
```

## The agents

Each agent is one file in `registry/agents/`: role, goal, instructions, tools, context and triggers. `base` and `prospect-facing` hold what several agents share.

<!-- table:agents -->
| Agent | Starts on | Tools | Models |
| --- | --- | --- | --- |
| `brand` | `post_due` | `publish_post`, `no_action` | fast |
| `conversation` | `mail_received`, `task`, `owner_answer`, `redraft` | `send_mail`, `book_call`, `update_prospect`, `record_commitment`, `update_memory`, `record_opt_out`, `ask_owner`, `hand_to_owner`, `schedule_follow_up`, `no_action` | careful |
| `lead` | `session_started`, `owner_message`, `other` | `change_price`, `change_rule`, `add_rule`, `set_product_status`, `assign_task`, `notify_owner`, `no_action` | careful |
| `outreach` | `stage_changed:qualified`, `follow_up_due`, `template_declined` | `use_template`, `propose_template`, `send_mail`, `no_action` | fast |
| `pilot` | `stage_changed:pilot_agreed`, `order_status`, `quote_honored` | `place_order`, `send_mail`, `update_prospect`, `ask_owner`, `no_action` | careful |
| `research` | `prospect_added` | `update_prospect` | fast |
<!-- /table -->

**How work moves.** Agents do not talk to each other. Each one leaves records and events in the database, and those start the next agent:

1. A new prospect starts `research`, which sets the stage to `qualified` or `not_a_fit`.
2. `qualified` starts `outreach`. A person who has not written to us gets only wording the owner approved.
3. Their reply starts `conversation`, which answers, books a call or sets `pilot_agreed`.
4. `pilot_agreed` starts `pilot`, which proposes one order. Rules decide whether it waits.
5. A message from the owner starts `lead`, the only agent that can record a price or a rule.

**Code decides what is certain.** Plain requests to stop, duplicate events, follow-up dates and stage moves need no model (`src/agents/team.ts`). A pilot counts as agreed only if the customer's own words clearly say to start (`src/policy/agreement.ts`). If an agent then forgets the order, or leaves a question unanswered, code proposes the order or asks the owner.

## One agent or several

| Choice | Why |
|---|---|
| Separate `lead` | It is the only agent with tools that change prices and rules, and it never handles a prospect's mail. An instruction hidden in a mail reaches an agent that has no such tool. |
| Separate `research` | It needs the offer and one prospect, not the rules or the thread, so a smaller context and a faster model are enough. |
| Separate `outreach` | It works with approved templates. The others answer freely, within the rules. |
| Separate `pilot` | The only agent that can order. |
| One `conversation` agent for questions, objections and calls | One mail often holds all three. Splitting them would need two agents to agree on one reply. |

Design reasons, not yet measured against a single agent.

## How a run persists and resumes

- **One commit per event.** Records, new events, outgoing actions and "event done" are stored together (`commit` in `src/engine.ts`). A crash leaves all of it or none.
- **Each model reply is saved before it is used** (`step` table), so a retry replays it instead of paying again.
- **An unusable model answer** goes to another model; after four the owner is asked.
- **A mail is done** only with a reply, an owner question or a saved reason. Ticks reopen the rest.
- **Each action has a fixed key**, made from the run, the kind, the person and the step. Work asked for twice is one outbox row.
- **A send with an unknown outcome is not repeated blindly.** It is looked up, or repeated only if the service recognises our key. Otherwise the owner decides.
- **On start**, unfinished events go back in line and cut-off sends are settled. One person's events are handled in order.
- **Stop** ends all sending. Only a new run starts it again.

## Learning from outcomes

When a prospect reaches a stage, code records the chance that they book a call within 14 days, and later scores it. The next forecast for that stage starts from the outcomes seen so far. The `lead` agent sees these chances. Nothing else changes by itself: prompts and rules change only through people.

## Policy tiers

| Tier | Meaning | Examples |
|---|---|---|
| `act` | Goes out | A reply inside the rules |
| `act_and_tell` | Goes out | A booked call |
| `wait_for_owner` | Held until a yes for that exact text, person and price | Orders, new wording, discounts |
| `never` | Refused | Writing after an opt-out |

The gate (`src/policy/gate.ts`) reads the rules in force and uses no model. It runs at drafting and again just before sending, so a price change, an opt-out or a withdrawn yes in between still counts. A yes is used once and expires.

## Adding a product, a rule or an agent

| New | How | What is not automatic |
|---|---|---|
| Product | A file in `registry/products/`: prices, evidence, limits. All agents that read the offer see it. | `delivery_channel` must be one that `registry/actions/actions.yaml` maps to a service; a new channel needs a service in code. |
| Owner rule | A file in `registry/rules/`, for the business or one product. During a run the owner writes a message and `lead` records it. | A rule can test only facts the gate knows. A new kind of fact is code. |
| Agent | A file in `registry/agents/`. Its triggers put it to work. | A new tool or a new kind of event is code. |

A run keeps every version of every entry with the time it took effect, so an action can be traced to the price and rule it used.

## Why our own engine and not LangGraph

LangGraph saves where a run is. It does not know whether a mail left the building, and after an interrupt it starts the node again from the top. We would still have to build the outbox, fixed keys, lookup and check before sending: most of this engine. One database also means one commit for the decision and its work.

**What we give up.** No ready-made trace viewer. We maintain the recovery code. One locked process per database, so no extra workers. A lost disk loses the state.

**When we would change.** Several workers would need Postgres, which changes `src/store/` and its synchronous callers.
