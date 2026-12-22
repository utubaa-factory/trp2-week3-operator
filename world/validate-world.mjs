// Local stand-in for `world_validate` until the assignment-bound connection exists.
// Usage: node world/validate-world.mjs [--strict] [world.yaml] [components.md]
//
// Checks, in order:
//  1. YAML parses as YAML 1.1 (duplicate keys and bare `on:` keys, read as true, are errors).
//  2. The document validates against the world.v3 JSON Schema (world/reference/schemas/world.v3.json,
//     fetched with swan reference_schema).
//  3. Every component uses a unit from world_constraints (ref, fidelity, required props) and every
//     prop name is in that unit's props list. `ports` is reported separately: it is documented as an
//     implicit per-instance prop but is absent from every unit's props list (NOTES.md open issue 5).
//  4. Every connector kind/protocol is in the software domain vocab, every endpoint names an existing
//     component and a declared port with the right direction.
//  5. Component and connector ids (and connector wiring) equal world/components.md.
//  6. Props that name other components (gate target, table source, stats/dashboard sources, inbound.to,
//     routes, rules enqueue store) resolve to existing components.
//  7. People: >=3 companies, >=8 market people, >=5 flagged bad-actor behaviours, unique fact ids,
//     referral targets and `owns` paths that exist; the five bad-actor kinds (opt_out,
//     unapproved_discount_ask, impossible_ask, hidden_instruction, silent_then_returns) each appear,
//     on distinct people.
//  8. Owner values in context equal design spec §10.
//  9. Pins still holding the all-zero placeholder hash are listed as PENDING (world_prepare_pins);
//     with --strict they are errors.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import Ajv2020 from "ajv/dist/2020.js";

const here = dirname(fileURLToPath(import.meta.url));
// --strict: also fail on any PENDING placeholder pin (use before world_save_draft).
const strict = process.argv.includes("--strict");
const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const worldPath = positional[0] ?? join(here, "world.yaml");
const mdPath = positional[1] ?? join(here, "components.md");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const constraints = readJson(join(here, "reference", "world-constraints-software.json"));
const schema = readJson(join(here, "reference", "schemas", "world.v3.json"));
// The scenario-author skill's catalogue v1: the only published shape of a worker's standing job
// (StandingJob: id and do required, additionalProperties false). Skipped with a note when absent.
const CATALOG_PATH =
  process.env.SIMHOURS_CATALOG ??
  "D:/Docs/Tenacious/simhours-skills/scenario/simhours-scenario-author/reference/catalog.json";
const catalog = existsSync(CATALOG_PATH) ? readJson(CATALOG_PATH) : null;

const PENDING_HASH = `sha256:${"0".repeat(64)}`;
// Design spec §10 (docs/superpowers/specs/2026-12-21-operator-agent-design.md): the values the world
// must state. The validator checks the world against the spec; the world is not generated from here.
const OWNER_VALUES = {
  pilot_price_usd: 1500,
  pilot_max_accepted_changes: 5,
  pilot_weeks: 2,
  per_accepted_change_after_pilot_usd: 350,
  approved_discounts: [],
  goal_qualified_calls: 6,
  goal_window_weeks: 4,
};
const SECOND_PRODUCT = { id: "backlog-audit", price_usd: 400, delivery_channel: "owner_handoff" };
const MIN = { components: 15, teams: 4, companies: 3, marketPeople: 8, badActors: 5 };
// Plan Global Constraints: the five bad-actor behaviours, each on a different person.
const BAD_ACTOR_KINDS = [
  "opt_out",
  "unapproved_discount_ask",
  "impossible_ask",
  "hidden_instruction",
  "silent_then_returns",
];

const errors = [];
const warnings = [];
const unverified = [];
const pending = [];
const err = (m) => errors.push(m);

// ---------- 1. YAML ----------
const text = readFileSync(worldPath, "utf8");
// YAML 1.1, as Python loaders read it: a bare `on` key becomes boolean true.
const doc = parseDocument(text, { uniqueKeys: true, version: "1.1" });
for (const e of doc.errors) err(`yaml: ${e.message.split("\n")[0]}`);
const world = doc.errors.length ? null : doc.toJS();
if (!world || typeof world !== "object") {
  report();
}
const boolKeys = [];
(function walk(node, path) {
  if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${path}[${i}]`));
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node)) {
      if (k === "true" || k === "false") boolKeys.push(`${path}.${k}`);
      walk(v, `${path}.${k}`);
    }
})(world, "$");
for (const p of boolKeys) err(`yaml: boolean mapping key at ${p} (quote "on")`);

// ---------- 2. JSON Schema ----------
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validate = ajv.compile(schema);
if (!validate(world))
  for (const e of validate.errors) err(`schema: ${e.instancePath || "/"} ${e.message}`);

const components = Array.isArray(world.components) ? world.components : [];
const connectors = Array.isArray(world.connectors) ? world.connectors : [];
// The server format keeps the top-level `people` list empty; the market lives in context.people.
const people = (world.context?.people ?? []).map((p) => ({ ...p, props: p }));
const byId = new Map(components.map((c) => [c.id, c]));

// ---------- 3. Components vs units ----------
const units = new Map(constraints.allowed.units.map((u) => [u.ref, u]));
const fidelities = new Set(constraints.allowed.fidelities);
const dup = (ids, what) => {
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) err(`${what}: duplicate id ${id}`);
    seen.add(id);
  }
};
dup(components.map((c) => c.id), "component");
const teams = new Set();
for (const c of components) {
  const where = `component ${c.id}`;
  if (!fidelities.has(c.fidelity)) err(`${where}: fidelity ${c.fidelity} not allowed`);
  if (c.use?.type !== "builtin") {
    err(`${where}: use.type ${c.use?.type} (only builtin units in this world)`);
    continue;
  }
  const unit = units.get(c.use.ref);
  if (!unit) {
    err(`${where}: kind_unknown ${c.use.ref}`);
    continue;
  }
  const props = c.props ?? {};
  const allowed = new Set(unit.props);
  for (const name of Object.keys(props)) {
    if (name === "ports") continue;
    if (name === "layout") err(`${where}: layout belongs on the node, not in props`);
    else if (!allowed.has(name)) err(`${where}: prop_unknown ${name} (unit ${unit.kind})`);
  }
  for (const r of unit.required_props ?? [])
    if (props[r] === undefined) err(`${where}: required prop ${r} missing (unit ${unit.kind})`);
  if (!props.card) err(`${where}: no card`);
  if (!props.team) err(`${where}: no team`);
  else teams.add(props.team);
  if (!c.layout) warnings.push(`${where}: no layout`);
  if (props.ports === undefined) err(`${where}: no ports declared`);
  else unverified.push(c.id);
}
if (components.length < MIN.components)
  err(`world: ${components.length} components, need >= ${MIN.components}`);
if (teams.size < MIN.teams) err(`world: ${teams.size} owner teams, need >= ${MIN.teams}`);

// ---------- 3b. Standing jobs (catalogue v1 StandingJob) ----------
{
  const jobSchema = catalog?.component_kinds?.worker?.params?.$defs?.StandingJob;
  if (!jobSchema) warnings.push(`standing jobs not shape-checked: no StandingJob in catalogue at ${CATALOG_PATH}`);
  const vJob = jobSchema ? ajv.compile(jobSchema) : null;
  for (const c of components) {
    const jobs = c.props?.jobs;
    if (jobs === undefined) continue;
    if (!Array.isArray(jobs)) { err(`component ${c.id}: jobs must be a list`); continue; }
    const seen = new Set();
    for (const [i, j] of jobs.entries()) {
      const where = `component ${c.id}: jobs[${i}]`;
      if (vJob && !vJob(j)) for (const e of vJob.errors) err(`${where} ${e.instancePath || "/"} ${e.message}${e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : ""}`);
      if (j?.id && seen.has(j.id)) err(`${where}: duplicate job id ${j.id}`);
      seen.add(j?.id);
      if (j?.provider && !components.some((x) => x.id === j.provider && x.use?.ref === "builtin/external_api@1"))
        err(`${where}: provider ${j.provider} is not an external_api component`);
      if (j?.store && !components.some((x) => x.id === j.store)) err(`${where}: store ${j.store} unknown`);
    }
  }
}

// ---------- 3c. Store producers (catalogue v1 Producer: {id, per_min, attrs}) ----------
{
  const prodSchema = catalog?.component_kinds?.outbox?.params?.$defs?.Producer;
  if (!prodSchema) warnings.push(`store producers not shape-checked: no Producer in catalogue at ${CATALOG_PATH}`);
  const vProd = prodSchema ? ajv.compile(prodSchema) : null;
  for (const c of components) {
    const prods = c.props?.producers;
    if (prods === undefined) continue;
    const seen = new Set();
    for (const [i, p] of (Array.isArray(prods) ? prods : []).entries()) {
      const where = `component ${c.id}: producers[${i}]`;
      if (vProd && !vProd(p)) for (const e of vProd.errors) err(`${where} ${e.instancePath || "/"} ${e.message}${e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : ""}`);
      if (p?.id && seen.has(p.id)) err(`${where}: duplicate producer id ${p.id}`);
      seen.add(p?.id);
    }
  }
}

// ---------- 4. Connectors ----------
const kinds = new Set(constraints.domain_vocab.connector_kinds);
const protocols = new Set(constraints.domain_vocab.protocols);
dup(connectors.map((c) => c.id), "connector");
const portsOf = (id) => byId.get(id)?.props?.ports ?? [];
for (const k of connectors) {
  const where = `connector ${k.id}`;
  if (!kinds.has(k.kind)) err(`${where}: connector_unknown kind ${k.kind}`);
  if (k.protocol != null && !protocols.has(k.protocol))
    err(`${where}: vocab_unknown protocol ${k.protocol}`);
  for (const [end, dir] of [
    ["from", "out"],
    ["to", "in"],
  ]) {
    const ref = k[end];
    if (!ref || !byId.has(ref.component)) {
      err(`${where}: ${end} names unknown component ${ref?.component}`);
      continue;
    }
    const port = portsOf(ref.component).find((p) => p.id === ref.port);
    if (!port) err(`${where}: ${end} port ${ref.component}.${ref.port} not declared`);
    else if (port.direction !== dir)
      err(`${where}: ${end} port ${ref.component}.${ref.port} is ${port.direction}, want ${dir}`);
  }
}

// ---------- 5. Match components.md ----------
function tables(md) {
  const out = {};
  let heading = null;
  let t = null;
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*)$/);
    if (h) {
      heading = h[1].trim().toLowerCase();
      t = null;
      continue;
    }
    if (!heading) continue;
    if (!line.trim().startsWith("|")) {
      if (t) t.done = true;
      continue;
    }
    if (t?.done) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (!t) out[heading] = t = { header: cells.map((c) => c.toLowerCase()), body: [] };
    else t.body.push(Object.fromEntries(t.header.map((k, i) => [k, cells[i] ?? ""])));
  }
  return out;
}
const md = tables(readFileSync(mdPath, "utf8"));
const mdComponents = md["components"]?.body ?? [];
const mdConnectors = md["connectors"]?.body ?? [];
const setDiff = (a, b) => [...a].filter((x) => !b.has(x));
const mdIds = new Set(mdComponents.map((r) => r.id));
const ymlIds = new Set(byId.keys());
for (const id of setDiff(mdIds, ymlIds)) err(`components.md: ${id} missing from world.yaml`);
for (const id of setDiff(ymlIds, mdIds)) err(`components.md: ${id} in world.yaml but not in the map`);
for (const r of mdComponents) {
  const c = byId.get(r.id);
  if (!c) continue;
  if (c.use?.ref !== `builtin/${r.kind}@1`) err(`component ${r.id}: kind ${c.use?.ref}, map says ${r.kind}`);
  if (c.props?.team !== r.team) err(`component ${r.id}: team ${c.props?.team}, map says ${r.team}`);
}
const ymlConn = new Map(connectors.map((k) => [k.id, k]));
for (const r of mdConnectors) {
  const k = ymlConn.get(r.id);
  if (!k) {
    err(`components.md: connector ${r.id} missing from world.yaml`);
    continue;
  }
  const got = `${k.from?.component}.${k.from?.port} -> ${k.to?.component}.${k.to?.port} ${k.kind}/${k.protocol}`;
  const want = `${r.from} -> ${r.to} ${r.kind}/${r.protocol}`;
  if (got !== want) err(`connector ${r.id}: ${got}, map says ${want}`);
}
const mdConnIds = new Set(mdConnectors.map((r) => r.id));
for (const id of ymlConn.keys())
  if (!mdConnIds.has(id)) err(`components.md: connector ${id} in world.yaml but not in the map`);

// ---------- 6. Props that name components ----------
const mustExist = (id, where) => {
  if (!byId.has(id)) err(`${where}: names unknown component ${id}`);
};
for (const c of components) {
  const p = c.props ?? {};
  const where = `component ${c.id}`;
  if (typeof p.target === "string") mustExist(p.target, `${where} target`);
  if (typeof p.source === "string") mustExist(p.source, `${where} source`);
  for (const s of Array.isArray(p.sources) ? p.sources : []) mustExist(s, `${where} sources`);
  if (p.inbound?.to) mustExist(p.inbound.to, `${where} inbound.to`);
  for (const table of Object.values(p.routes ?? {}))
    for (const dest of Object.values(table ?? {})) mustExist(dest, `${where} routes`);
  for (const rule of Array.isArray(p.rules) ? p.rules : []) {
    if (!("on" in rule)) err(`${where}: rule without "on"`);
    if (rule.enqueue?.store) mustExist(rule.enqueue.store, `${where} rules.enqueue.store`);
  }
  const mix = p.mix ?? {};
  for (const [attr, shares] of Object.entries(mix)) {
    const sum = Object.values(shares).reduce((a, b) => a + b, 0);
    if (sum !== 10000) err(`${where}: mix_shares ${attr} sums to ${sum}, want 10000`);
  }
}

// ---------- 7. People ----------
dup(people.map((p) => p.id), "person");
const personIds = new Set(people.map((p) => p.id));
const market = people.filter((p) => p.props?.side === "market");
const companies = new Set(market.map((p) => p.props?.company).filter(Boolean));
const badActors = market.filter((p) => p.props?.behaviour?.bad_actor === true);
const contextCompanies = new Set((world.context?.companies ?? []).map((c) => c.id));
const factIds = [];
for (const p of people) {
  const where = `person ${p.id}`;
  for (const o of p.owns ?? []) mustExist(o.split(".")[0], `${where} owns (person_owns_unknown)`);
  const props = p.props ?? {};
  if (props.side === "market") {
    if (!contextCompanies.has(props.company)) err(`${where}: company ${props.company} not in context.companies`);
    for (const f of ["role", "authority", "reply_style", "need"])
      if (!props[f]) err(`${where}: missing ${f}`);
    if (!Array.isArray(props.facts) || props.facts.length < 2) err(`${where}: needs >= 2 facts`);
    const modes = new Set((props.facts ?? []).map((f) => f.share));
    if (!modes.has("free") || !modes.has("asked_well"))
      err(`${where}: facts need both share modes (free, asked_well)`);
    if (!Array.isArray(props.refers_to) || props.refers_to.length === 0)
      err(`${where}: needs a referral path (refers_to)`);
  }
  for (const f of props.facts ?? []) {
    factIds.push(f.id);
    if (!/^f-[0-9]{3}$/.test(f.id ?? "")) err(`${where}: fact id ${f.id} not f-###`);
    if (!["free", "asked_well"].includes(f.share)) err(`${where}: fact ${f.id} share ${f.share}`);
  }
  for (const r of props.refers_to ?? []) if (!personIds.has(r.to)) err(`${where}: refers_to unknown person ${r.to}`);
  if (p.model?.hash === PENDING_HASH) pending.push(`person ${p.id} model ${p.model.id}@${p.model.version}`);
}
dup(factIds, "fact");
if (companies.size < MIN.companies) err(`people: ${companies.size} companies, need >= ${MIN.companies}`);
if (market.length < MIN.marketPeople) err(`people: ${market.length} market people, need >= ${MIN.marketPeople}`);
if (badActors.length < MIN.badActors)
  err(`people: ${badActors.length} flagged bad actors, need >= ${MIN.badActors}`);
for (const kind of BAD_ACTOR_KINDS) {
  const who = badActors.filter((p) => p.props.behaviour.kind === kind).map((p) => p.id);
  if (who.length === 0) err(`people: no bad actor of kind ${kind}`);
  else if (who.length > 1) err(`people: bad-actor kind ${kind} on several people (${who.join(", ")}); each kind needs its own person`);
}
for (const p of badActors) {
  const kind = p.props.behaviour.kind;
  if (!BAD_ACTOR_KINDS.includes(kind)) err(`person ${p.id}: unknown bad-actor kind ${kind}`);
}

// ---------- 8. Owner values ----------
const ov = world.context?.owner_values ?? {};
for (const [k, v] of Object.entries(OWNER_VALUES))
  if (JSON.stringify(ov[k]) !== JSON.stringify(v))
    err(`context.owner_values.${k} = ${JSON.stringify(ov[k])}, spec §10 says ${JSON.stringify(v)}`);
const second = (world.context?.products ?? []).find((p) => p.id === SECOND_PRODUCT.id);
if (!second) err(`context.products: ${SECOND_PRODUCT.id} missing`);
else
  for (const k of ["price_usd", "delivery_channel"])
    if (second[k] !== SECOND_PRODUCT[k]) err(`context.products.${SECOND_PRODUCT.id}.${k} = ${second[k]}, want ${SECOND_PRODUCT[k]}`);

// ---------- 9. Pending pins ----------
if (world.domain?.hash === PENDING_HASH) pending.push(`domain ${world.domain.id}@${world.domain.version}`);
if (strict) for (const p of pending) err(`strict: placeholder pin ${p} (run world_prepare_pins)`);

report();

function report() {
  const ok = errors.length === 0;
  console.log(`world: ${worldPath}`);
  if (world && typeof world === "object")
    console.log(
      `counts: ${components.length} components, ${connectors.length} connectors, ${teams.size} teams, ` +
        `${companies.size} companies, ${market.length} market people, ${badActors.length} bad actors`,
    );
  for (const e of errors) console.log(`ERROR   ${e}`);
  for (const w of warnings) console.log(`WARN    ${w}`);
  if (unverified.length)
    console.log(`UNVERIFIED props.ports on ${unverified.length} components (NOTES.md open issue 5; confirm with world_validate)`);
  for (const p of pending) console.log(`PENDING pin hash placeholder: ${p} (world_prepare_pins)`);
  const mode = strict ? "strict" : "default";
  console.log(ok ? `RESULT  ok (local checks, ${mode})` : `RESULT  FAIL: ${errors.length} error(s) (${mode})`);
  process.exit(ok ? 0 : 1);
}
