# Practice run checklist

The world's real tool names and payloads are only visible during a run. The practice run is where we collect them.

## 1. Before

- [ ] The server runs the current code. Without the world connector it neither reads the tools nor saves the payloads.
- [ ] `https://operator.utubaasystems.com/agent-health` answers.
- [ ] Register the endpoint in Sim Hours (the owner does this):

  | Field | Value |
  |---|---|
  | Name | `trp2-operator-door` |
  | Contract | `operator`, version `1.0.0` |
  | Transport | HTTPS |
  | URL | `https://operator.utubaasystems.com/mcp` |

- [ ] Put the `whsec_` secret from the registration on the server. It is asked for, not shown:
  `ssh -t root@<server> /srv/operator-agent/set-secret.sh`
- [ ] In Sim Hours: **Check health**, then **Check contract**. Both pass before a run is started.
- [ ] No other run is open. Starting a run stops the one before it.

## 2. During

Follow the log: `ssh root@<server> docker logs -f operator-agent-agent-1`

- [ ] `world tools`: every tool name, which one each need got, and `missing`. **Read this line first.**
- [ ] `missing` is empty, or names only `notice` or `pipeline` (the agent can sell without those).
- [ ] `prospects`: `found` is more than 0. With 0 people there is nobody to write to.
- [ ] `tools/list failed` may appear and then stop. Nothing is written to the world until it works.
- [ ] Press **stop** once during work: `status` says `stopped`, and no new mail appears in the world.

Saved without doing anything, in the agent's database:

| Table | Holds |
|---|---|
| `delivery` | every `deliver` call as it came: `event_id`, `kind`, `virtual_now`, `payload`. Token, secret and signature are left out |
| `world_tool` | each tool's name, description and input schema |
| `world_run` | which tool each need got, or why none fitted |
| `outbox` | each action, whether it was sent, and the error if not |

## 3. After: turn the log into tests

1. Write the samples on the server and copy them here:

   ```
   ssh root@<server> "docker exec operator-agent-agent-1 npm run -s samples -- --out /data/samples && docker cp operator-agent-agent-1:/data/samples /root/samples"
   scp -r root@<server>:/root/samples/. test/samples/
   ```

   A real sample replaces the invented one of the same kind. A second shape of the same kind becomes `<kind>.2.json`.
2. Read each file. Check that nothing private is in it before it is committed.
3. `grep -l '"invented"' test/samples/*.json` lists the kinds that are still guesses.
4. `npx vitest run test/connected.test.ts`. A failure here is a payload we cannot read or a need no real tool serves:
   - a payload field has another name: add it to `NAMES` in `src/frontdoor/events.ts`
   - a tool was not recognised, or two fitted equally well: add the word to `registry/world/world.yaml`
5. Open each sample and add `expect`: what the agent should understand from it. Without it the test only checks that the payload is readable.
6. Run everything again: `npm test`, `npm run typecheck`, `npm run test:restart`.

## What we do not know yet

- Every tool name and schema in `test/fake-world.ts`, and every sample marked `"invented": true`, is a guess.
- A required input we do not know, such as a `channel` with several choices, makes a tool "not fitting". The reason is in `missing`.
