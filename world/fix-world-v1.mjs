// One-off migration: align world.yaml props with the software@1.2.0 kind schemas
// (issues reported by world_validate on 2026-12-21).
import fs from 'node:fs';
import YAML from 'yaml';
const f = 'world/world.yaml';
const doc = YAML.parseDocument(fs.readFileSync(f, 'utf8'));
const w = doc.toJS();
const KB_LINES = {
  lead: ['Role: plans one work item per prospect and step; hands it to one specialist.', 'Tools: route, plan. Tier: act.'],
  research: ['Role: finds and qualifies prospect teams against fit signals.', 'Tools: pipeline_update. Tier: act.'],
  outreach: ['Role: drafts first touches and follow-ups from approved templates.', 'Tools: send_mail. Tier: act_and_tell; new templates wait_for_owner.'],
  conversation: ['Role: answers replies from product evidence, handles opt-outs, books calls.', 'Tools: send_mail, book_call. Tier: act_and_tell; discounts wait_for_owner.'],
  pilot: ['Role: places pilot orders through the delivery channel and tracks order_status.', 'Tools: submit_order. Tier: wait_for_owner.'],
  'base-prospect-facing': ['Cite a product-registry evidence entry for every claim.', 'Never write to an opted-out person.', 'Never quote a price or discount the owner has not approved.'],
};
for (const c of w.components) {
  const p = c.props;
  if (p.card && typeof p.card.quirks === 'string') p.card.quirks = [p.card.quirks];
  if (Array.isArray(p.docs)) {
    p.docs = p.docs.map(d => ({
      id: d.id.startsWith('kb-') ? d.id : `kb-${d.id}`,
      title: d.title.slice(0, 200),
      kind: c.id === 'owner-rules' ? 'policy' : c.id === 'agent-registry' ? 'decision' : 'note',
      owner: p.team, status: 'current',
      lines: KB_LINES[d.id] ?? [d.title],
    }));
  }
  if (p.dead_letter === true) p.dead_letter = `${c.id}-dlq`;
  if (p.backoff === 'exponential') p.backoff = 'linear';
  if (typeof p.engaged === 'boolean') p.engaged = p.engaged ? 1 : 0;
  if (p.mix && p.mix.priority) { p.mix.type = p.mix.priority; delete p.mix.priority; }
  if (p.partitioned_by === 'day') p.partitioned_by = 'hour';
  if (p.window_hours > 48) p.window_hours = 48;
  if (p.jobs) for (const j of p.jobs) if (j.do === 'refresh' && !j.provider) j.provider = 'model-router';
  if (p.display && !Array.isArray(p.display.lead)) p.display = {
    lead: w.context.people.filter(x => x.side === 'market').map(x => x.name),
    company: w.context.companies.map(x => x.name),
    signal: ['backlog of small changes', 'release slowed by review', 'hiring freeze on engineers'],
  };
}
doc.set('components', doc.createNode(w.components));
fs.writeFileSync(f, doc.toString({ lineWidth: 0 }));
fs.writeFileSync('world/upload/world.json', JSON.stringify(doc.toJS()));
console.log('ok');
