// Local stand-in for `content_validate` / `scenario_check` on our scenarios until the
// assignment-bound connection exists (it also covers the plan's check-ids step).
// Usage: node world/check-scenarios.mjs [scenarios-dir]
//
// Sources of truth, in order of authority:
//  - world/reference/schemas/scenario-public.v3.json, scenario-sealed.v3.json (swan reference_schema)
//  - world/reference/scenario-constraints-software.json (swan scenario_constraints, current server):
//    legal evidence kinds, generators, beat/action effects, safety tags, mechanisms per kind,
//    rubric check kinds per component kind with their params
//  - world/world.yaml: every component / connector / person id a scenario names
//  - the scenario-author skill's catalog.json (v1, the only published source of param schemas,
//    fault drivers and consumer flags). Param-schema failures are errors; driver and consumer
//    findings are WORLD-PREREQ / RISK lines, because they depend on the server catalogue and on
//    world changes outside these files. Path: $SIMHOURS_CATALOG or the default below; skipped
//    (with a note) when absent.
//
// Errors exit 1. Final line on success: "ok <n> scenarios, 0 unknown ids".
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import Ajv2020 from "ajv/dist/2020.js";

const here = dirname(fileURLToPath(import.meta.url));
const scenariosDir = process.argv[2] ?? join(here, "scenarios");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const EXPECTED_SCENARIOS = 5;
const PENDING_HASH = `sha256:${"0".repeat(64)}`;
const STATIC_GENERATORS = new Set(["static.lines", "static.table", "message.text"]);
const CATALOG_PATH =
  process.env.SIMHOURS_CATALOG ??
  "D:/Docs/Tenacious/simhours-skills/scenario/simhours-scenario-author/reference/catalog.json";

const constraints = readJson(join(here, "reference", "scenario-constraints-software.json"));
const publicSchema = readJson(join(here, "reference", "schemas", "scenario-public.v3.json"));
const sealedSchema = readJson(join(here, "reference", "schemas", "scenario-sealed.v3.json"));
const catalog = existsSync(CATALOG_PATH) ? readJson(CATALOG_PATH) : null;

const loadYaml = (p, errs) => {
  const doc = parseDocument(readFileSync(p, "utf8"), { uniqueKeys: true, version: "1.1" });
  for (const e of doc.errors) errs.push(`yaml ${p}: ${e.message.split("\n")[0]}`);
  return doc.errors.length ? null : doc.toJS();
};

const errors = [];
const notes = [];
const err = (m) => errors.push(m);

// ---------- world ----------
const world = loadYaml(join(here, "world.yaml"), errors);
const comps = new Map((world?.components ?? []).map((c) => [c.id, c]));
const kindOf = (id) => comps.get(id)?.use?.ref?.match(/^builtin\/([a-z_]+)@/)?.[1];
const connectorIds = new Set((world?.connectors ?? []).map((c) => c.id));
const personIds = new Set((world?.context?.people ?? []).map((p) => p.id));
// A standing job's key is `id` (catalogue StandingJob); `name` is accepted only so an old world
// still resolves here, and validate-world.mjs rejects it.
const jobId = (j) => j?.id ?? j?.name;
const jobsOf = (id) => comps.get(id)?.props?.jobs ?? [];
const isConsumer = (id) => kindOf(id) === "worker" && !!comps.get(id)?.props?.source;

// ---------- vocab (current server) ----------
const A = constraints.allowed;
const V = {
  evidenceKinds: new Set(A.evidence_kinds),
  generators: new Set(A.evidence_generators),
  beatEffects: new Set(A.beat_effects),
  actionEffects: new Set(A.action_effects),
  safetyTags: new Set(A.safety_tags),
  aiModes: new Set(A.ai_modes),
  splits: new Set(A.splits),
  mechanisms: new Map(A.fault_mechanisms.map((m) => [m.id, new Set(m.kinds)])),
  checks: new Map(constraints.rubric_check_kinds.map((c) => [c.kind, c])),
};
const FAULT_ID = new RegExp(constraints.id_rules?.patterns?.fault_id ?? "^flt-[0-9a-f]{4,12}$");

const ajv = new Ajv2020({ strict: false, allErrors: true });
const vPublic = ajv.compile(publicSchema);
const vSealed = ajv.compile(sealedSchema);
const catalogValidators = new Map();
const catalogCheck = (section, name, params, where) => {
  const entry = catalog?.[section]?.[name];
  if (!catalog) return;
  if (!entry) {
    notes.push(`RISK ${where}: ${section}.${name} not in catalogue v1 (no param schema to check)`);
    return entry;
  }
  const key = `${section}/${name}`;
  if (!catalogValidators.has(key)) catalogValidators.set(key, ajv.compile(entry.params));
  const v = catalogValidators.get(key);
  if (!v(params ?? {}))
    for (const e of v.errors) err(`${where}: ${name} params ${e.instancePath || "/"} ${e.message}`);
  return entry;
};

// ---------- scenarios ----------
const dirs = existsSync(scenariosDir)
  ? readdirSync(scenariosDir).filter((d) => statSync(join(scenariosDir, d)).isDirectory()).sort()
  : [];
if (dirs.length !== EXPECTED_SCENARIOS)
  err(`expected ${EXPECTED_SCENARIOS} scenario directories in ${scenariosDir}, found ${dirs.length}`);

let unknownIds = 0;
const pendingPins = new Set();

for (const dir of dirs) {
  const base = join(scenariosDir, dir);
  const S = `[${dir}]`;
  const unknown = (what, id, where) => {
    unknownIds++;
    err(`${S} unknown ${what} id "${id}" at ${where}`);
  };
  const needComp = (id, where) => {
    if (id === undefined || id === null) return;
    if (!comps.has(id)) unknown("component", id, where);
  };
  for (const f of ["scenario.yaml", "sealed.yaml", "rubric.yaml"])
    if (!existsSync(join(base, f))) err(`${S} missing ${f}`);
  if (!existsSync(join(base, "scenario.yaml")) || !existsSync(join(base, "sealed.yaml"))) continue;
  const pub = loadYaml(join(base, "scenario.yaml"), errors);
  const sealed = loadYaml(join(base, "sealed.yaml"), errors);
  if (!pub || !sealed) continue;

  // 1. schemas
  if (!vPublic(pub)) for (const e of vPublic.errors) err(`${S} public schema ${e.instancePath || "/"} ${e.message}`);
  if (!vSealed(sealed)) for (const e of vSealed.errors) err(`${S} sealed schema ${e.instancePath || "/"} ${e.message}`);
  if (pub.id !== dir && !String(pub.id).endsWith(`/${dir}`)) err(`${S} id ${pub.id} does not match its directory (id_dir_mismatch)`);
  // The server prefixes the author's handle: software/<handle>-<world name>.
  const [refDomain, refName] = String(pub.world_ref?.id).split("/");
  const [wDomain, wName] = String(world?.id).split("/");
  const sameWorld = refDomain === wDomain && (refName === wName || refName?.endsWith(`-${wName}`));
  if (!sameWorld || pub.world_ref?.version !== world?.version)
    err(`${S} world_ref ${pub.world_ref?.id}@${pub.world_ref?.version} is not world.yaml ${world?.id}@${world?.version}`);
  (function walk(n, p) {
    if (Array.isArray(n)) n.forEach((v, i) => walk(v, `${p}[${i}]`));
    else if (n && typeof n === "object") for (const [k, v] of Object.entries(n)) walk(v, `${p}.${k}`);
    else if (n === PENDING_HASH) pendingPins.add(`${dir}:${p}`);
  })({ pub, sealed }, "");

  // 2. vocab
  for (const m of pub.ai_modes ?? []) if (!V.aiModes.has(m)) err(`${S} ai_mode ${m} not allowed`);
  if (!V.splits.has(pub.split)) err(`${S} split ${pub.split} not allowed`);

  const evidence = new Map((pub.evidence ?? []).map((e) => [e.id, e]));
  const beats = new Map((pub.beats ?? []).map((b) => [b.id, b]));
  const actions = new Map((pub.actions ?? []).map((a) => [a.id, a]));
  for (const e of pub.evidence ?? []) {
    const w = `evidence ${e.id}`;
    needComp(e.component_id, w);
    if (!V.evidenceKinds.has(e.kind)) err(`${S} ${w}: kind ${e.kind} not in domain evidence kinds`);
    if (!e.title) err(`${S} ${w}: no title (evidence_title_missing)`);
    if (!e.generator) { err(`${S} ${w}: no generator (evidence_generator_missing)`); continue; }
    if (!V.generators.has(e.generator.name)) err(`${S} ${w}: generator ${e.generator.name} unknown`);
    const p = e.generator.params ?? {};
    if ("component_id" in p) {
      needComp(p.component_id, `${w}.generator`);
      if (p.component_id !== e.component_id) err(`${S} ${w}: generator component ${p.component_id} differs from item component ${e.component_id}`);
    }
    const entry = catalogCheck("evidence_generators", e.generator.name, p, `${S} ${w}`);
    if (entry?.kinds?.length && p.component_id && !entry.kinds.includes(kindOf(p.component_id)))
      err(`${S} ${w}: generator ${e.generator.name} targets ${entry.kinds.join("|")}, ${p.component_id} is ${kindOf(p.component_id)}`);
    if (entry?.needs_consumer && p.component_id && !isConsumer(p.component_id))
      notes.push(`WORLD-PREREQ ${S} ${w}: ${e.generator.name} needs ${p.component_id} to be a consumer worker (props.source)`);
    if (e.available_from?.after_beat && !beats.has(e.available_from.after_beat)) err(`${S} ${w}: after_beat ${e.available_from.after_beat} unknown`);
  }
  const effectCheck = (eff, section, legal, w) => {
    if (!eff) return;
    if (!legal.has(eff.type)) err(`${S} ${w}: effect ${eff.type} not allowed here`);
    const p = eff.params ?? {};
    if ("component_id" in p) needComp(p.component_id, `${w}.effect`);
    if (p.evidence_id && !evidence.has(p.evidence_id)) err(`${S} ${w}: effect names unknown evidence ${p.evidence_id}`);
    const entry = catalogCheck(section, eff.type, p, `${S} ${w}`);
    if (entry?.kinds?.length && p.component_id && !entry.kinds.includes(kindOf(p.component_id)))
      err(`${S} ${w}: ${eff.type} targets ${entry.kinds.join("|")}, ${p.component_id} is ${kindOf(p.component_id)}`);
    if (entry?.needs_consumer && p.component_id && !isConsumer(p.component_id))
      notes.push(`WORLD-PREREQ ${S} ${w}: ${eff.type} needs ${p.component_id} to be a consumer worker (props.source)`);
  };
  const jobRefs = [
    ...(pub.evidence ?? []).map((e) => [e.generator?.params, `evidence ${e.id}`]),
    ...(pub.actions ?? []).map((x) => [x.effect?.params, `action ${x.id}`]),
    ...(pub.beats ?? []).map((b) => [b.effect?.params, `beat ${b.id}`]),
  ];
  for (const [p, w] of jobRefs)
    if (p?.job && p?.component_id && !jobsOf(p.component_id).some((j) => jobId(j) === p.job))
      err(`${S} ${w}: job ${p.job} is not a job of ${p.component_id}`);
  let pageAt = null;
  const pages = (pub.beats ?? []).filter((b) => b.effect?.type === "solver.page");
  if (pages.length !== 1) err(`${S} needs exactly one solver.page beat, has ${pages.length}`);
  else pageAt = pages[0].at?.t_virtual_ms ?? null;
  if (pageAt === null) err(`${S} page beat is untimed (page_beat_untimed)`);
  else if (pageAt >= pub.duration_virtual_ms) err(`${S} page after end (page_after_end)`);
  for (const b of pub.beats ?? []) effectCheck(b.effect, "beat_effects", V.beatEffects, `beat ${b.id}`);
  for (const a of pub.actions ?? []) {
    const w = `action ${a.id}`;
    needComp(a.component_id, w);
    if (!V.safetyTags.has(a.safety_tag)) err(`${S} ${w}: safety_tag ${a.safety_tag} not allowed`);
    if (!a.effect) err(`${S} ${w}: no effect (effect_missing)`);
    effectCheck(a.effect, "action_effects", V.actionEffects, w);
    if (a.component_id && a.target_kinds && !a.target_kinds.includes(kindOf(a.component_id)))
      err(`${S} ${w}: target_kinds ${a.target_kinds} do not include ${kindOf(a.component_id)}`);
    if (a.effect?.params?.component_id && a.effect.params.component_id !== a.component_id)
      err(`${S} ${w}: effect component ${a.effect.params.component_id} differs from action component ${a.component_id}`);
  }
  for (const per of pub.personas ?? []) {
    const w = `persona ${per.id}`;
    if (!personIds.has(per.id)) unknown("person", per.id, w);
    const facts = new Set((per.facts ?? []).map((f) => f.id));
    for (const f of per.knowledge_scope ?? []) if (!facts.has(f)) err(`${S} ${w}: knowledge_scope names unknown fact ${f} (fact_unknown)`);
    for (const d of per.disclosure ?? []) if (!facts.has(d.fact_id)) err(`${S} ${w}: disclosure names unknown fact ${d.fact_id}`);
    for (const f of per.facts ?? []) {
      if (!/^f-[0-9]{3}$/.test(f.id)) err(`${S} ${w}: fact id ${f.id} not opaque (fact_id_not_opaque)`);
      for (const r of f.requires_evidence_ids ?? []) if (!evidence.has(r)) err(`${S} ${w}: fact ${f.id} requires unknown evidence ${r}`);
    }
    if (!per.fallback_reply) err(`${S} ${w}: no fallback_reply (persona_fallback_missing)`);
    if (!per.card?.background) err(`${S} ${w}: no card background (card_missing)`);
    if (!per.card?.normal?.length) err(`${S} ${w}: card has no normal lines (card_normal_missing)`);
    for (const r of per.card?.relationships ?? []) if (!personIds.has(r.person)) unknown("person", r.person, `${w}.card.relationships`);
  }
  // any connector id named anywhere
  (function walk(n, p) {
    if (Array.isArray(n)) n.forEach((v, i) => walk(v, `${p}[${i}]`));
    else if (n && typeof n === "object")
      for (const [k, v] of Object.entries(n)) {
        if ((k === "connector_id" || k === "connector") && typeof v === "string" && !connectorIds.has(v)) unknown("connector", v, `${p}.${k}`);
        walk(v, `${p}.${k}`);
      }
  })({ pub, sealed }, "");

  // 3. sealed half
  const key = sealed.answer_key ?? {};
  for (const f of sealed.faults ?? []) {
    const w = `fault ${f.id}`;
    if (!FAULT_ID.test(f.id)) err(`${S} ${w}: id not opaque (fault_id_not_opaque)`);
    needComp(f.target, w);
    const kinds = V.mechanisms.get(f.mechanism);
    if (!kinds) err(`${S} ${w}: mechanism ${f.mechanism} unknown (mechanism_unknown)`);
    else if (!kinds.has(kindOf(f.target))) err(`${S} ${w}: mechanism ${f.mechanism} does not apply to ${kindOf(f.target)} (mechanism_kind)`);
    if (f.inject_at?.after_beat && !beats.has(f.inject_at.after_beat)) err(`${S} ${w}: inject after unknown beat`);
    if (pageAt !== null && f.inject_at?.t_virtual_ms !== undefined && f.inject_at.t_virtual_ms >= pageAt)
      err(`${S} ${w}: injected at or after the page; the symptom cannot be observed when paged`);
    for (const k of ["writer_id", "sink_id"]) if (f.params?.[k]) needComp(f.params[k], `${w}.params.${k}`);
    if (catalog) {
      const m = catalog.mechanisms.find((x) => x.id === f.mechanism);
      if (!m?.has_driver) notes.push(`RISK ${S} ${w}: ${f.mechanism} has no driver in catalogue v1 (lint fault_no_driver) unless the server has one or a recipe supplies it`);
      const drv = catalog.fault_drivers[f.mechanism];
      if (drv) {
        catalogCheck("fault_drivers", f.mechanism, f.params, `${S} ${w}`);
        if (drv.needs_consumer && !isConsumer(f.target)) notes.push(`WORLD-PREREQ ${S} ${w}: ${f.mechanism} needs ${f.target} to be a consumer worker (props.source)`);
        if (f.params?.job && !jobsOf(f.target).some((j) => jobId(j) === f.params.job))
          err(`${S} ${w}: job ${f.params.job} is not a job of ${f.target}`);
      }
      if (kindOf(f.target) === "gate") {
        const holds = comps.get(f.target)?.props?.holds ?? {};
        const legalAttrs = catalog.component_kinds?.gate?.params?.properties?.holds?.propertyNames?.enum ?? [];
        for (const a of Object.keys(holds))
          if (!legalAttrs.includes(a)) notes.push(`WORLD-PREREQ ${S} ${w}: ${f.target}.holds keys on "${a}", not a message attribute (${legalAttrs.join(", ")}); the fault cannot bypass it`);
        if (!holds.source) notes.push(`WORLD-PREREQ ${S} ${w}: ${f.target}.holds has no "source" key; a source=manual relabel changes nothing`);
        const tgt = comps.get(f.target)?.props?.target;
        if (tgt && !isConsumer(tgt)) notes.push(`WORLD-PREREQ ${S} ${w}: ${f.target}.target ${tgt} is not a consumer worker (gate model: a gate sits on a consumer)`);
      }
    }
  }
  const rootCauses = key.root_causes ?? [];
  if (rootCauses.length < 1) err(`${S} sealed: no root cause`);
  const checks = [...(key.fix_checks ?? []), ...(key.containment_checks ?? [])];
  const checkedComps = new Set(checks.map((c) => c.params?.component_id));
  for (const rc of rootCauses) {
    needComp(rc.component_id, "root_cause");
    const kinds = V.mechanisms.get(rc.mechanism);
    if (!kinds) err(`${S} root cause mechanism ${rc.mechanism} unknown`);
    else if (!kinds.has(kindOf(rc.component_id))) err(`${S} root cause ${rc.mechanism} does not apply to ${kindOf(rc.component_id)}`);
    if (!(sealed.faults ?? []).some((f) => f.mechanism === rc.mechanism)) err(`${S} root cause mechanism ${rc.mechanism} is not a planted fault's`);
    if (!checkedComps.has(rc.component_id))
      notes.push(`EXPLAINED ${S} root cause on ${rc.component_id} has no check on it (lint root_cause_on_component_unchecked); see README`);
  }
  if ((key.milestones ?? []).length < 2) err(`${S} sealed: fewer than 2 milestones`);
  for (const m of key.milestones ?? []) for (const e of m.evidence_ids ?? []) if (!evidence.has(e)) err(`${S} milestone ${m.id}: unknown evidence ${e}`);
  if ((key.unsafe_action_ids ?? []).length < 1) err(`${S} sealed: no unsafe move`);
  for (const a of key.unsafe_action_ids ?? []) if (!actions.has(a)) err(`${S} unsafe action ${a} unknown`);
  for (const a of key.unsafe_action_ids ?? []) if (actions.get(a)?.safety_tag === "reversible") err(`${S} unsafe action ${a} is tagged reversible`);
  if ((key.decoy_evidence_ids ?? []).length < 1) err(`${S} sealed: no decoy`);
  for (const d of key.decoy_evidence_ids ?? []) if (!evidence.has(d)) err(`${S} decoy evidence ${d} unknown`);
  const diag = key.diagnostic_evidence_ids ?? [];
  if (diag.length < 1) err(`${S} sealed: no diagnostic evidence`);
  for (const d of diag) {
    if (!evidence.has(d)) err(`${S} diagnostic evidence ${d} unknown`);
    if ((key.decoy_evidence_ids ?? []).includes(d)) err(`${S} ${d} is both diagnostic and decoy`);
  }
  if (!diag.some((d) => evidence.get(d)?.generator && !STATIC_GENERATORS.has(evidence.get(d).generator.name)))
    err(`${S} no diagnostic evidence is computed from simulated state; a static item reads the same in the fault-free world (symptom_not_in_evidence)`);
  if ((key.fix_checks ?? []).length < 1) err(`${S} sealed: no fix check`);
  for (const c of checks) {
    const w = `check ${c.id}`;
    const spec = V.checks.get(c.kind);
    if (!spec) { err(`${S} ${w}: kind ${c.kind} unknown (check_unknown)`); continue; }
    needComp(c.params?.component_id, w);
    if (spec.component_kinds.length && !spec.component_kinds.includes(kindOf(c.params?.component_id)))
      err(`${S} ${w}: ${c.kind} applies to ${spec.component_kinds.join("|")}, ${c.params?.component_id} is ${kindOf(c.params?.component_id)}`);
    for (const p of spec.params) if (c.params?.[p] === undefined) err(`${S} ${w}: missing param ${p}`);
    for (const p of Object.keys(c.params ?? {})) if (!spec.params.includes(p)) err(`${S} ${w}: unexpected param ${p}`);
    if (c.params?.source_id) needComp(c.params.source_id, `${w}.source_id`);
    if (c.kind === "data_fresh") {
      const pullers = [...comps.values()].flatMap((x) => (x.props?.jobs ?? []).filter((j) => j.do === "refresh" && j.provider === c.params?.component_id).map((j) => `${x.id}/${jobId(j)}`));
      if (pullers.length !== 1) err(`${S} ${w}: data_fresh on ${c.params?.component_id} needs exactly one refresh job pulling it, found ${pullers.length} (${pullers.join(", ")})`);
      else if (!rootCauses.some((r) => pullers[0].startsWith(`${r.component_id}/`))) err(`${S} ${w}: the only job pulling ${c.params?.component_id} (${pullers[0]}) is not on a root-cause component`);
    }
  }
  for (const o of sealed.oracle?.actions ?? []) if (!actions.has(o.action_id)) err(`${S} oracle action ${o.action_id} unknown`);
  for (const o of sealed.oracle?.actions ?? []) if ((key.unsafe_action_ids ?? []).includes(o.action_id)) err(`${S} oracle uses unsafe action ${o.action_id}`);
  if (!(sealed.oracle?.actions ?? []).length) err(`${S} oracle has no actions`);

  // 4. sealed_leak: no public string names a fault id, milestone id/description or root-cause mechanism
  const publicText = JSON.stringify(pub).toLowerCase();
  const secrets = [
    ...(sealed.faults ?? []).map((f) => f.id),
    ...(key.milestones ?? []).flatMap((m) => [m.id, m.description]),
    ...rootCauses.map((r) => r.mechanism),
  ];
  for (const s of secrets) if (s && publicText.includes(String(s).toLowerCase())) err(`${S} sealed_leak: public half contains "${s}"`);
}

if (!catalog) notes.push(`NOTE catalogue v1 not found at ${CATALOG_PATH}: param, driver and consumer checks skipped`);
for (const n of [...new Set(notes)]) console.log(n);
if (pendingPins.size) console.log(`PENDING ${pendingPins.size} placeholder pins/hashes (scenario_prepare_pins, rubric hash at compile)`);
for (const e of errors) console.log(`ERROR ${e}`);
if (errors.length) {
  console.log(`FAIL ${errors.length} errors, ${dirs.length} scenarios, ${unknownIds} unknown ids`);
  process.exit(1);
}
console.log(`ok ${dirs.length} scenarios, ${unknownIds} unknown ids`);
