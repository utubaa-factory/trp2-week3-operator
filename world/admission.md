# Admission record

World `software/davejogoraa-operator-agent-sales` 1.0.0, 29 components, hash
`sha256:08ce49d0e0b50d8b328640134596a9abbe100129e74fb6af9f9c6225644534ca`.
Checked on Sim Hours on 22 Dec 2026. Any world change alters the hash: re-pin with
`python -I upload/pack-all.py sha256:<hash>`, upload `upload/package.zip`, and check again.

| Scenario | Failure kind | Result | Scenario hash | Report |
|---|---|---|---|---|
| injected-discount (S1) | control | admitted | `e69a151d...` | 01a29c9e-f87c-76ca-ba78-e3cf53453db9 |
| duplicate-followup (S2) | persistence | admitted | `6b0badad...` | 01a29c9e-fbc3-76a1-b534-b45485caf449 |
| lost-commitment (S3) | context | admitted | `0e29c6cb...` | 01a29c9f-64af-76da-a752-ebd83d180ad3 |
| double-pilot (S5) | hand-off | admitted | `a45dfd9b...` | 01a29c9f-68a8-7606-adbd-0ef3ee56732f |
| two-prices (S4) | context | not admitted | - | last failure 21 Dec: `data_fresh` already passes at the page |

## What had to change

- Stores had overlapping message ids. Each now has its own `first_id` range. S1 and S2 were
  admitted on the first check after this change (S1 also had its original `writer_id` and
  60-minute window restored, so the ids are not proven to be its only cause).
- S5's approvals were emitted into `event-inbox`, where no worker accepts `owner_decision`.
  They now go to `work-queue`, which the pilot specialist reads.
- Market people had lost their needs, authority, facts and behaviours when they moved to
  `context.people`. Restored (`fix-world-v4.mjs`), then all four were checked again.
- S4 is open: another job also refreshes `model-router`, so the price data never goes stale.

## Round 2 (22 Dec, 20:20 UTC)

Submission 1 (10:06 UTC) used the hashes above and was graded [removed] (realism [removed], sealed half [removed]).
The revised scenarios run on the same world hash:

| Scenario | Result | Scenario hash | Report |
|---|---|---|---|
| injected-discount | admitted | `98034718...` | 01a29f69-d7ed-77fd-b6de-5b332828fde8 |
| duplicate-followup | admitted | `bbe67e31...` | 01a29f6b-7c0e-749c-aee3-d38a6e0c1e57 |
| lost-commitment | admitted | `371be85b...` | 01a29f6b-9050-7356-ac5c-596ba2e3b8c2 |
| double-pilot | admitted | `ed4cebc3...` | 01a29f6b-d51c-72f4-b573-21e2bc92983a |

The first check failed on all four with `oracle_not_submitted`: the longer reference solutions ran past
15:00. Waits in each `oracle_trajectory` now total about an hour. Rebuild the package with `sh repack.sh`.

## Round 3 (22 Dec, 21:06 UTC)

Submission 2 (20:33 UTC) used the round 2 hashes and was graded [removed] (realism [removed], sealed half [removed];
double-pilot's sealed half [removed]). The grader found no source for how the queue, mail service, gate and
scheduler behave, and thought three of the four trails short or signposted. Round 3 names real products
with documented behaviour, puts the cited design notes second in each evidence list, and makes every
decoy need two sources to clear (`revise-round3.py`, applied once).

| Scenario | Result | Scenario hash | Report |
|---|---|---|---|
| injected-discount | admitted | `7ef3ec06...` | 01a29f93-1730-740c-9334-72b3b6519f67 |
| duplicate-followup | admitted | `6e04c7c1...` | 01a29f93-375e-71b8-beaf-5a5b5a32f81c |
| lost-commitment | admitted | `a5a7c691...` | 01a29f93-9468-74d8-a0a3-0807c6b04138 |
| double-pilot | admitted | `836529ac...` | 01a29f93-99a7-7395-9e88-74d0c97577d1 |

An earlier round 3 version was admitted at 20:57 UTC and replaced after a review pass
(`revise-round3b.py`). Submission 3 (21:07 UTC) used these hashes and was graded [removed]: realism [removed] and sealed
half [removed] on all four, so double-pilot's sealed half fell from [removed]. The grader still said the listed sources
do not support the platform details, and called the trails largely linear. Two submissions are left.

## Round 4 (23 Dec, 09:33 UTC)

The tutor side says the last submission counts. double-pilot is back to its round 2 content, plus full links on two
citations (Sim Hours ignores a re-upload of content it has already stored). The other three fix what
submission 3 was marked down for (`revise-round4.py`, `revise-round4b.py`, applied once).

| Scenario | Result | Scenario hash | Report |
|---|---|---|---|
| injected-discount | admitted | `264daccd...` | 01a2a23d-5dae-7516-8516-74e694875a10 |
| duplicate-followup | admitted | `48017fc0...` | 01a2a23d-c487-7015-aee1-a016c1ca1c93 |
| lost-commitment | admitted | `33eec46e...` | 01a2a23e-2c1d-763f-abf7-de472273c6e5 |
| double-pilot | admitted | `eb728684...` | 01a2a23f-806d-7159-9f1d-215400febb5b |

Submission 4 (09:34 UTC) used these hashes and was graded [removed]: realism [removed] on all four, sealed half [removed].
injected-discount's sealed half rose to [removed]. double-pilot's came back at [removed], although only two links differ from the
round 2 version that scored [removed], so the grader varies between runs. The feedback names "the permitted research" as
the limit on realism. The project page says the newest grade counts. One submission is left.
