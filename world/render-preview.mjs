// Renders world/WORLD-preview.md from world/world.yaml (stand-in for world_describe).
// Usage: node world/render-preview.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));

const w = parse(readFileSync(join(here, "world.yaml"), "utf8"), { version: "1.1" });
const L = [];
const p = (s = "") => L.push(s);
p(`# ${w.title} (WORLD preview)`);
p();
p(
  `Generated from \`world/world.yaml\` (${w.id}@${w.version}, domain ${w.domain.id}@${w.domain.version}) ` +
    "as a local stand-in for `world_describe`, which is not callable on this connection.",
);
p();
p(w.summary);
p();
p("## Owner values");
p();
for (const [k, v] of Object.entries(w.context.owner_values)) p(`- ${k}: ${JSON.stringify(v)}`);
p();
p("## Products");
p();
for (const pr of w.context.products) {
  p(`- **${pr.title}** ($${pr.price_usd}, channel \`${pr.delivery_channel}\`): ${pr.price_terms}.`);
  p(`  - Evidence: ${pr.evidence.join(" ")}`);
  p(`  - Limits: ${pr.limits.join(" ")}`);
}
p();
const byId = new Map(w.components.map((c) => [c.id, c]));
p("## Lanes and components");
p();
for (const [lane, ids] of Object.entries(w.context.lanes)) {
  p(`### ${lane}`);
  p();
  p("| id | kind | team | card |");
  p("|---|---|---|---|");
  for (const id of ids) {
    const c = byId.get(id);
    const kind = c.use.ref.replace(/^builtin\//, "").replace(/@\d+$/, "");
    const card = c.props.card;
    const extra = [card.schedule && `Schedule: ${card.schedule}.`, card.quirks && `Quirks: ${card.quirks}`]
      .filter(Boolean)
      .join(" ");
    p(`| ${id} | ${kind} | ${c.props.team} | ${card.purpose} ${extra} |`);
  }
  p();
}
p("## Connectors");
p();
p("| id | from | to | kind/protocol |");
p("|---|---|---|---|");
for (const k of w.connectors)
  p(`| ${k.id} | ${k.from.component} | ${k.to.component} | ${k.kind}/${k.protocol} |`);
p();
p("## Companies");
p();
for (const c of w.context.companies) {
  const budget =
    c.tooling_budget_usd_per_quarter == null ? c.budget_note : `$${c.tooling_budget_usd_per_quarter} per quarter`;
  p(`- **${c.name}**: ${c.engineers} engineers, ${c.builds}; backlog ${c.backlog}; tooling budget ${budget}.`);
}
p();
p("## People");
p();
p("| id | name | company | role | authority | reply style | bad actor | refers to |");
p("|---|---|---|---|---|---|---|---|");
for (const x of w.people) {
  const q = x.props;
  p(
    `| ${x.id} | ${x.name} | ${q.company ?? "(owner)"} | ${q.role} | ${q.authority} | ${q.reply_style} | ` +
      `${q.behaviour?.bad_actor ? q.behaviour.kind : ""} | ${(q.refers_to ?? []).map((r) => r.to).join(", ")} |`,
  );
}
p();
writeFileSync(join(here, "WORLD-preview.md"), L.join("\n"));
console.log(`wrote world/WORLD-preview.md (${L.length} lines)`);
