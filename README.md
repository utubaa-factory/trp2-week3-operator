# Operator agent

An agent team that sells its owner's products by mail. It qualifies prospects, writes to them, answers, books calls and places pilot orders, and it asks the owner before anything the owner's rules hold back. The first product is a delivery harness for small software changes.

Everything runs in test mode: prospects are simulated, and no real person is contacted.

## Start it

You need Node.js 24 or newer.

```
npm ci
npm test
npm run market
```

`npm run market` plays four simulated weeks with 39 prospects and a scripted stand-in for the model. It needs no key and prints a summary. It tests the system, not how well a real model sells.

| Command | What it does |
|---|---|
| `npm run market` | Sales month with the scripted model |
| `npm run market -- hostile` | The same month with a model that keeps trying to break the rules |
| `npm run market -- live --days 2 --people 2` | Real models, small market. Uses the free daily limits. |
| `npm run check:models` | Asks each real model three real questions and saves the result in `evals/models/` |
| `npm run test:restart` | Kills the agent in the middle of its work and checks that it recovers |
| `npm run evals` | Fourteen cases, three times each, on the current version and on one without the protection |
| `npm run evals -- live` | The cases that make sense for real models. Uses the free daily limits. |
| `npm run evals:restarts` | Kills the process 27 times in the middle of an action and counts repeats |
| `npm run evals:bad-answers` | Eight kinds of unusable model answers: is the customer lost, and are the others still served? |
| `npm run market -- good --record NAME` | Also keeps the run in `traces/`, `memory/` and `evals/results/` |
| `npm run docs` | Writes `OFFER.md`, `RULES.md` and the tables in the other documents from the registries and the recorded runs |
| `npm run console:password`, then `npm run console` | The owner's web page for looking at runs |
| `npm start` | The agent itself, for Sim Hours (operator contract 1.0.0) |

A market run replaces its own earlier output in `data/`.

Settings go in `.env`, which Git ignores:

| Name | Needed for |
|---|---|
| `GEMINI_API_KEY`, `GROQ_API_KEY` | Real models. One is enough to start. |
| `OPERATOR_SIGNING_SECRET` | `npm start`: the signing secret from Sim Hours |
| `PORT`, `DB_PATH`, `REGISTRY_DIR`, `DELIVER_WAIT_MS` | Optional, for `npm start` |

## Models

Free tiers only. When a model is at its limit or fails, the next one in its list answers.

<!-- table:models -->
| Name | Provider | Model | Requests a day we allow ourselves | Used for |
| --- | --- | --- | --- | --- |
| `gemini-flash` | gemini | gemini-3.5-flash | 20 | careful (choice 5) |
| `gemini-lite` | gemini | gemini-3.5-flash-lite | 200 | careful (choice 1), fast (choice 3) |
| `gemini-lite-31` | gemini | gemini-3.1-flash-lite | 200 | careful (choice 2), fast (choice 2) |
| `groq-oss` | groq | openai/gpt-oss-120b | 100 | careful (choice 3), fast (choice 1) |
| `groq-qwen` | groq | qwen/qwen3.8-27b | 100 | careful (choice 4), fast (choice 4) |
<!-- /table -->

Models that failed the check are left out. `registry/models/models.yaml` says which and why.

## Find your way

| Where | What |
|---|---|
| [OFFER.md](OFFER.md), [RULES.md](RULES.md) | What is sold, and the owner's rules |
| [ARCHITECTURE.md](ARCHITECTURE.md), [CONTEXT.md](CONTEXT.md) | How it works, and what each agent sees |
| [RESULTS.md](RESULTS.md), [FAILURES.md](FAILURES.md) | What happened in our runs, what went wrong and what fixed it |
| [AUTONOMY.md](AUTONOMY.md), [CLAIMS.md](CLAIMS.md) | What it does alone, and what we claim, with the gaps |
| `registry/` | Owner, products, rules, actions, agents and models, as files |
| `src/engine.ts`, `src/store/` | Events, commits, recovery and sending |
| `src/agents/` | Choosing an agent, building its context, running its tools |
| `src/policy/` | The gate, prices, templates |
| `src/frontdoor/`, `src/world/` | The Sim Hours contract, and the tools of its world |
| `market/` | The simulated customers, how they behave, and the owner's script |
| `sim/` | Plays that market and judges the result |
| `evals/` | The eval cases and their results |
| `traces/`, `memory/` | Every step of the recorded runs, and what was remembered after each week |
| `world/` | The interim Sim Hours world the market's people come from |

## Framework and credit

The engine is our own; no agent framework is used. [ARCHITECTURE.md](ARCHITECTURE.md) says why.

| Used | For | Licence |
|---|---|---|
| [AI SDK](https://github.com/vercel/ai) (`ai`, `@ai-sdk/openai-compatible`) | One model call at a time. Our code runs the loop and the tools. | Apache-2.0 |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | The front door and calls to the world's tools | MIT |
| [Express](https://github.com/expressjs/express), [Zod](https://github.com/colinhacks/zod), [yaml](https://github.com/eemeli/yaml), [tsx](https://github.com/privatenumber/tsx) | Web server, input checks, registry files, running TypeScript | MIT, MIT, ISC, MIT |
| [Vitest](https://github.com/vitest-dev/vitest), [TypeScript](https://github.com/microsoft/TypeScript), [Ajv](https://github.com/ajv-validator/ajv) | Tests and checks | MIT, Apache-2.0, MIT |
| [Schibsted Grotesk](https://github.com/schibsted/schibsted-grotesk) | The console's font | OFL-1.1 |

Ideas we took, without their code: rule conditions have the shape of [json-rules-engine](https://github.com/CacheControl/json-rules-engine), agent files have the form of Claude Code's agent files, and the outbox is a well-known pattern.

The transport and signature handling in `src/frontdoor/server.ts` was adapted from our own Week 2 harness. Everything else in `src/`, `sim/`, `scripts/`, `registry/` and `test/` was written for this project. Claude Code was the coding assistant throughout.
