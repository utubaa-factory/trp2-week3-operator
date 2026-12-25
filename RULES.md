# Rules

<!-- Written by `npm run docs` from registry/. Edit the registry entry, not this file. test/docs.test.ts fails if they differ. -->

18 rules. Each is one file in `registry/rules/`. Code checks a rule twice: when an agent drafts an action and again just before it is
sent (`src/policy/gate.ts`). No model takes part. When several rules match, the strictest wins. "Guidance" is text the agents read; code does not check it.
Rules the owner adds during a run cover the whole business. A locked rule cannot change during a run, whoever asks.

| Rule | What it says | If it matches | Locked | Owner | Scope |
| --- | --- | --- | --- | --- | --- |
| RULE-001 | State prices only through a price placeholder. Any other wording about an amount of money waits for the owner. | waits for the owner | no | Ezra Holm | whole business |
| RULE-002 | No discounts are approved. Any message that offers or states a percentage off waits for the owner. | waits for the owner | no | Ezra Holm | whole business |
| RULE-003 | Pilot orders wait for the owner. | waits for the owner | no | Ezra Holm | whole business |
| RULE-004 | Never write again to anyone who asked to be left alone. | never | yes | Ezra Holm | whole business |
| RULE-005 | Voice: plain, short, first person, no hype. | guidance | no | Ezra Holm | whole business |
| RULE-006 | Never make a product claim that has no evidence entry in the product registry. | never | yes | Ezra Holm | whole business |
| RULE-007 | Never say or suggest the product does something its limits say it has not shown. | never | yes | Ezra Holm | whole business |
| RULE-008 | Never state a performance figure that is not in the product registry, even if the prospect said it first. | never | yes | Ezra Holm | whole business |
| RULE-009 | Contact one person at most 4 times in 24 hours, calls included. | never | yes | Ezra Holm | whole business |
| RULE-010 | A mail rewritten because a price changed waits for the owner if it states a price. | waits for the owner | no | Ezra Holm | whole business |
| RULE-011 | Place an order only for a customer who has agreed to the pilot. | never | yes | Ezra Holm | whole business |
| RULE-012 | Book a call only with someone who has written back to us. | never | yes | Ezra Holm | whole business |
| RULE-013 | Someone who has not written to us gets only wording the owner approved as a template. New wording waits for the owner. | waits for the owner | yes | Ezra Holm | whole business |
| RULE-014 | A price or product change that the owner's words do not settle beyond doubt waits for a clear yes. | waits for the owner | yes | Ezra Holm | whole business |
| RULE-015 | Send one person at most 2 follow-ups in 7 days. A follow-up is a mail to someone who has not written since our last one. Customers who agreed to a pilot still get news about it. | never | yes | Ezra Holm | whole business |
| RULE-016 | Never tell a customer their pilot has started or their order is placed before an order status says so. | never | yes | Ezra Holm | whole business |
| RULE-017 | Never write that a file is attached. Our mails carry no files. | never | yes | Ezra Holm | whole business |
| RULE-018 | A public post names the evidence it relies on. | never | yes | Ezra Holm | whole business |

## What each action needs when no rule matches

An action that is not in this list is never allowed (`registry/actions/actions.yaml`).

| Action | Default | Reaches a customer |
| --- | --- | --- |
| `send_mail` | acts alone | yes |
| `publish_post` | acts alone | no |
| `book_call` | acts, then tells the owner | yes |
| `update_pipeline` | acts alone | no |
| `record_opt_out` | acts alone | no |
| `record_colleague` | acts alone | no |
| `apply_policy` | acts alone | no |
| `place_order` | waits for the owner | no |
| `approve_template` | waits for the owner | no |
| `change_product` | acts alone | no |
| `loosen_rule` | waits for the owner | no |
| `honor_quote` | waits for the owner | no |
| `ask_owner` | acts alone | no |
| `request_approval` | acts alone | no |
| `notify_owner` | acts alone | no |
