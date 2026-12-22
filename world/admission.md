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
