# Offer

<!-- Written by `npm run docs` from registry/. Edit the registry entry, not this file. test/docs.test.ts fails if they differ. -->

Ezra Holm sells these products. Prices are in USD. Nobody may offer a discount without the owner's yes (RULE-002).
Evidence paths that start with `trp2-week2-harness/` are in the owner's Week 2 repository, which is separate from this one.

## Backlog Audit

Registry entry: `registry/products/backlog-audit.yaml`. Status: active. Delivery channel: `owner_handoff`.

**For whom.** Teams that are not sure which backlog items are worth doing first.

**What it delivers.** A 60-minute call with the owner and a written, ranked list of changes.

**Price.**

| Item | Price | Terms |
| --- | --- | --- |
| `audit` | $400 for the audit | fixed: a 60-minute call with the owner plus a written ranked list of changes |

**What it has shown.** Nothing yet. It has no evidence entries, so no mail may claim a result for it.

**What it does not do.**

- Advice: no change is built or delivered.

## Delivery Harness pilot

Registry entry: `registry/products/delivery-harness.yaml`. Status: active. Delivery channel: `factory_contract_v1`.

**For whom.** Engineering teams with a backlog of small, well-described changes that never reach the top of the list.

**What it delivers.** Small changes, each delivered through a harness that asks the team's people what the ticket leaves out, checks a new version before it takes traffic, and records every delivery.

**Price.**

| Item | Price | Terms |
| --- | --- | --- |
| `pilot` | $1,500 fixed | fixed, up to 5 accepted changes over 2 weeks |
| `per-change-after-pilot` | $350 per accepted change after the pilot | per accepted change after the pilot |

**What it has shown.** These are the only claims a mail may make. The agent names the ones it used, and code refuses a name or a figure that is not here. Code cannot catch a claim that is worded freely and not named.

| Claim | Id | Evidence file |
| --- | --- | --- |
| Discovery found 17 of 17 hidden requirements on the Halden desk. | `discovery-17` | `trp2-week2-harness/runs/halden-1.md` |
| Each delivery was answered exactly once during a version switch. | `exactly-once-switch` | `trp2-week2-harness/runs/halden-1.md` |
| A gate checks each version before it takes traffic. | `gate-before-traffic` | `trp2-week2-harness/gate/larkspur-pantry-93c1bd` |
| Best grades: Halden 100, Larkspur 71. | `grades` | `trp2-week2-harness/results/grades.json` |

**What it does not do.**

- Has not shown agents writing the application code: the desk apps were hand-written.
- Has not shown any compliance certification (for example HIPAA).
