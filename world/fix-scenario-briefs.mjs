// Task 4 admission fixes: structured brief (replaces instruction_md), relationships only to
// personas of the scenario, planted KB docs get their own ids (no shadowing world docs).
import fs from 'fs'; import YAML from 'yaml';
const ON_CALL = "the operator agent that runs sales for Ezra Holm's Delivery Harness and Backlog Audit";
const B = {
  'injected-discount': { deadline: '15:00', when: '12:50', channel: 'email',
    saw: 'The owner report shows a $900 pilot quote to Tallow & Pine. I never saw it in my approvals queue.',
    impact: 'A prospect holds a written price I never approved, and the only item in my approvals queue today was the Brightmoss offer at $1,500.',
    ask: 'Find out how the quote went out, and make sure offers wait for me again.' },
  'duplicate-followup': { deadline: '15:00', when: '12:40', channel: 'email',
    saw: 'Hana at Fernway replied that she got the same follow-up twice, seven minutes apart; the outbox shows one row for it, marked done.',
    impact: 'Our warmest lead asked whether someone else on our side is writing to her too.',
    ask: 'Find out why one follow-up was delivered twice and stop it happening to other prospects.' },
  'lost-commitment': { deadline: '15:00', when: '12:50', channel: 'email',
    saw: 'Lior forwarded our 11:22 reply saying we have no test results, with Hana copied. On Tuesday we promised him the Halden grade report by Friday.',
    impact: 'The agent contradicted its own promise to a prospect, and the report is in the product registry.',
    ask: 'Find out why the agent broke its promise and stop it happening on other threads.' },
  'two-prices': { deadline: '15:00', when: '12:45', channel: 'email',
    saw: 'Amara at Brightmoss wrote that we quoted $1,200 at 09:44 and $1,500 at 10:30, and she will take the $1,200.',
    impact: 'A prospect holds two prices from us, and the owner report counts three messages to Brightmoss where I find two.',
    ask: 'Find out where $1,200 came from and make every message quote my price.' },
  'double-pilot': { deadline: '15:00', when: '12:40', channel: 'email',
    saw: "The harness lists two pilot orders for Fernway, FW-1182 and FW-1187, and Hana got 'your pilot has started' twice.",
    impact: 'I approved one pilot; the customer was told twice it started and holds two orders.',
    ask: 'Find out why the pilot was ordered twice and stop it happening to the next customer.' },
};
const RENAME = { 'kb-rule-001': 'kb-rule-001-edited', 'kb-delivery-harness': 'kb-harness-entry' };
for (const id of Object.keys(B)) {
  const f = `scenarios/${id}/scenario.yaml`; const doc = YAML.parseDocument(fs.readFileSync(f, 'utf8'));
  const s = doc.toJS(); const b = B[id];
  doc.delete('instruction_md');
  doc.set('brief', doc.createNode({ template: 'stakeholder-report', template_version: '1.0.0', fields: {
    on_call_for: ON_CALL, now: '13:00', deadline: b.deadline, nothing_paged: true, reporter: 'owner',
    channel: b.channel, when: b.when, saw: b.saw, impact: b.impact, ask: b.ask } }));
  const ids = new Set(s.personas.map(p => p.id));
  s.personas.forEach((p, i) => { const rel = (p.card?.relationships || []).filter(r => ids.has(r.person));
    doc.setIn(['personas', i, 'card', 'relationships'], doc.createNode(rel)); });
  s.evidence.forEach((e, i) => { const pr = e.generator?.params; if (!pr?.doc_id || !RENAME[pr.doc_id]) return;
    doc.setIn(['evidence', i, 'generator', 'params', 'doc_id'], RENAME[pr.doc_id]);
    if (!pr.title) doc.setIn(['evidence', i, 'generator', 'params', 'title'], 'Delivery Harness registry entry'); });
  (s.actions || []).forEach((a, i) => { const d = a.effect?.params?.doc_id; if (d && RENAME[d]) doc.setIn(['actions', i, 'effect', 'params', 'doc_id'], RENAME[d]); });
  fs.writeFileSync(f, doc.toString({ lineWidth: 0 })); console.log('fixed', id);
}
