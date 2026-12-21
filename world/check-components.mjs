// Checks world/components.md against the Task 1 rules and the captured
// software-domain constraints. Usage: node world/check-components.mjs [path]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mdPath = process.argv[2] ?? join(here, "components.md");
const constraints = JSON.parse(
  readFileSync(join(here, "reference", "world-constraints-software.json"), "utf8"),
);

const units = new Set(
  Array.isArray(constraints.allowed.units)
    ? constraints.allowed.units.map((u) => (typeof u === "string" ? u : u.kind))
    : Object.keys(constraints.allowed.units),
);
const scenarioConstraints = JSON.parse(
  readFileSync(join(here, "reference", "scenario-constraints-software.json"), "utf8"),
);
// check kind -> set of unit kinds it applies to
const checkKinds = new Map(
  scenarioConstraints.rubric_check_kinds.map((r) => [r.kind, new Set(r.component_kinds)]),
);
const checksForKind = (kind) =>
  [...checkKinds].filter(([, ks]) => ks.has(kind)).map(([k]) => k);
const connectorKinds = new Set(constraints.domain_vocab.connector_kinds);
const protocols = new Set(constraints.domain_vocab.protocols);

const MIN_COMPONENTS = 15;
const MIN_LANES = 4;

// Split markdown into "## heading" sections and parse the first pipe table in each.
function tables(md) {
  const out = {};
  let heading = null;
  let rows = null;
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*)$/);
    if (h) {
      heading = h[1].trim().toLowerCase();
      rows = null;
      continue;
    }
    if (!heading || !line.trim().startsWith("|")) {
      if (rows) rows.done = true;
      continue;
    }
    if (rows?.done || out[heading]?.done) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (!rows) {
      rows = { header: cells.map((c) => c.toLowerCase()), body: [] };
      out[heading] = rows;
    } else {
      rows.body.push(Object.fromEntries(rows.header.map((k, i) => [k, cells[i] ?? ""])));
    }
  }
  return out;
}

const strip = (s) => s.replace(/`/g, "").trim();
const md = readFileSync(mdPath, "utf8");
const t = tables(md);
const errors = [];

const comps = t["components"]?.body ?? [];
const conns = t["connectors"]?.body ?? [];
if (!t["components"]) errors.push("missing '## Components' table");
if (!t["connectors"]) errors.push("missing '## Connectors' table");

const ids = new Set();
for (const c of comps) {
  const id = strip(c.id ?? "");
  if (!/^[a-z0-9_][a-z0-9_-]{0,99}$/.test(id)) errors.push(`bad component id '${id}'`);
  if (ids.has(id)) errors.push(`duplicate component id '${id}'`);
  ids.add(id);
  const kind = strip(c.kind ?? "");
  if (!units.has(kind)) errors.push(`${id}: kind '${kind}' not in software units`);
  if (!strip(c.team ?? "")) errors.push(`${id}: no team`);
  if (!strip(c.lane ?? "")) errors.push(`${id}: no lane`);

  // "fix-checkable via": every snake_case token must be a rubric check kind valid on this kind;
  // "none" is only allowed for kinds with no check kind at all.
  const fx = strip(c["fix-checkable via"] ?? "");
  const named = fx.match(/[a-z]+(?:_[a-z]+)+/g) ?? [];
  const valid = checksForKind(kind);
  if (!fx) errors.push(`${id}: empty fix-checkable column`);
  if (/^none\b/.test(fx) && valid.length)
    errors.push(`${id}: says none, but ${kind} has checks: ${valid.join(", ")}`);
  if (!/^none\b/.test(fx) && !named.length) errors.push(`${id}: no check kind named`);
  for (const n of named) {
    if (!checkKinds.has(n)) errors.push(`${id}: '${n}' is not a rubric check kind`);
    else if (!checkKinds.get(n).has(kind))
      errors.push(`${id}: check '${n}' does not apply to kind '${kind}'`);
  }
}
if (comps.length < MIN_COMPONENTS)
  errors.push(`only ${comps.length} components (need >= ${MIN_COMPONENTS})`);
const lanes = new Set(comps.map((c) => strip(c.lane ?? "")).filter(Boolean));
if (lanes.size < MIN_LANES) errors.push(`only ${lanes.size} lanes (need >= ${MIN_LANES})`);

const used = new Set();
const connIds = new Set();
for (const k of conns) {
  const cid = strip(k.id ?? "");
  if (connIds.has(cid)) errors.push(`duplicate connector id '${cid}'`);
  connIds.add(cid);
  for (const end of ["from", "to"]) {
    const [comp, port] = strip(k[end] ?? "").split(".");
    if (!ids.has(comp)) errors.push(`${cid}: ${end} component '${comp}' is not in the table`);
    if (!port) errors.push(`${cid}: ${end} has no port`);
    used.add(comp);
  }
  if (!connectorKinds.has(strip(k.kind ?? "")))
    errors.push(`${cid}: connector kind '${strip(k.kind ?? "")}' not in software vocab`);
  if (!protocols.has(strip(k.protocol ?? "")))
    errors.push(`${cid}: protocol '${strip(k.protocol ?? "")}' not in software vocab`);
}
for (const id of ids) if (!used.has(id)) errors.push(`${id}: in no connector`);

if (errors.length) {
  console.error(`FAIL ${errors.length} problem(s) in ${mdPath}`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`ok ${comps.length} components, ${conns.length} connectors`);
