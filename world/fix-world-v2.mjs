// Migration 2: wire the operator agent so every unit reference is legal for software@1.2.0.
// lead-agent -> work-queue (shared, claimed by specialists by task); model calls name model-router;
// heartbeat is a lead-agent standing job; dashboards read trace-store; dead letters go to dead-letters.
import fs from 'node:fs';
import YAML from 'yaml';
const f = 'world/world.yaml';
const doc = YAML.parseDocument(fs.readFileSync(f, 'utf8'));
const w = doc.toJS();
const ports = [{ id: 'in', direction: 'in' }, { id: 'out', direction: 'out' }];
const byId = Object.fromEntries(w.components.map(c => [c.id, c]));
const P = id => byId[id].props;

// remove the heartbeat scheduler (scheduled_job may only target a message_log)
w.components = w.components.filter(c => c.id !== 'scheduler-heartbeat');
w.connectors = w.connectors.filter(c => c.from.component !== 'scheduler-heartbeat' && c.to.component !== 'scheduler-heartbeat');
P('event-inbox').producers = P('event-inbox').producers.filter(p => p.id !== 'schedule-heartbeat');

// new units
w.components.push(
  { id: 'work-queue', title: 'Work queue', fidelity: 'simulated', use: { type: 'builtin', ref: 'builtin/queue@1' }, layout: { col: 2, row: 6 },
    props: { ports, team: 'agent-core', label: 'work queue', card: { purpose: 'Work queue: one work item per prospect and step, planned by the lead agent and claimed by exactly one specialist by its task.', owner: 'agent-core', quirks: ['Each specialist claims only its own task types; an item a specialist cannot finish returns with its attempt count.'] },
      max_attempts: 5, dead_letter: 'dead-letters' } },
  { id: 'dead-letters', title: 'Dead letters', fidelity: 'simulated', use: { type: 'builtin', ref: 'builtin/queue@1' }, layout: { col: 3, row: 6 },
    props: { ports, team: 'agent-core', label: 'dead letters', card: { purpose: 'Dead letters: triggers, work items and outbox rows that failed five times, kept for the owner to replay or drop.', owner: 'agent-core', quirks: ['Nothing here is retried on its own.'] } } },
  { id: 'trace-store', title: 'Trace and eval store', fidelity: 'simulated', use: { type: 'builtin', ref: 'builtin/postgres@1' }, layout: { col: 3, row: 5 },
    props: { ports, team: 'platform', label: 'trace + eval tables', card: { purpose: 'Trace and eval store: the trace rows, eval results and list-price cost rows as tables the boards query.', owner: 'platform', quirks: ['Loaded from the trace log every minute.'] } } },
);
for (const c of w.components) if (!byId[c.id]) byId[c.id] = c;

// lead agent: consumer of the inbox, producer of work items, hourly heartbeat sweep
Object.assign(P('lead-agent'), { source: 'event-inbox', target: 'work-queue', calls: ['model-router'],
  jobs: [{ id: 'heartbeat_sweep', every_min: 60, do: 'enqueue', store: 'work-queue', count: 5, attrs: { task: 'heartbeat' } }] });
delete P('lead-agent').routes;
P('lead-agent').card.schedule = 'heartbeat sweep every 60 minutes';
const claims = { 'research-agent': ['new_prospect'], 'outreach-agent': ['heartbeat'], 'conversation-agent': ['mail_reply'], 'pilot-agent': ['owner_decision', 'order_status'] };
for (const [id, tasks] of Object.entries(claims)) {
  const p = P(id);
  p.source = 'work-queue'; p.target = 'outbox'; p.accepts = { task: tasks }; p.calls = ['model-router'];
}
// context assembly is a static worker with its compaction job
delete P('context-assembly').accepts;
P('context-assembly').calls = ['model-router'];
// dead letters, dashboards, report, pipeline
P('event-inbox').dead_letter = 'dead-letters';
P('outbox').dead_letter = 'dead-letters';
P('evals-board').source = 'trace-store';
P('cost-board').source = 'trace-store';
P('owner-report').sources = ['outbox', 'event-inbox'];
const pr = byId['pipeline-records'];
pr.use = { type: 'builtin', ref: 'builtin/postgres@1' };
delete pr.props.source; delete pr.props.partitioned_by;
pr.props.card.quirks = ['A stage change is a new row, not an update.'];

// connectors: lead -> work-queue -> specialists, dead letters, trace store
w.connectors = w.connectors.filter(c => !(c.from.component === 'lead-agent' && ['research-agent', 'outreach-agent', 'conversation-agent', 'pilot-agent'].includes(c.to.component)));
const con = (id, a, b, kind, protocol) => ({ id, from: { component: a, port: 'out' }, to: { component: b, port: 'in' }, kind, protocol });
w.connectors.push(
  con('lead-to-work', 'lead-agent', 'work-queue', 'stream', 'sqs'),
  ...Object.keys(claims).map(id => con(`work-to-${id.replace('-agent', '')}`, 'work-queue', id, 'stream', 'sqs')),
  con('inbox-to-dead', 'event-inbox', 'dead-letters', 'stream', 'sqs'),
  con('work-to-dead', 'work-queue', 'dead-letters', 'stream', 'sqs'),
  con('outbox-to-dead', 'outbox', 'dead-letters', 'stream', 'sql'),
  con('traces-to-store', 'traces', 'trace-store', 'batch', 'file'),
);
w.connectors = w.connectors.map(c => c.from.component === 'traces' && ['evals-board', 'cost-board'].includes(c.to.component) ? { ...c, from: { component: 'trace-store', port: 'out' }, id: c.id.replace('traces-', 'store-') } : c);
if (w.context.lanes) {
  w.context.lanes.operator = w.context.lanes.operator.filter(x => x !== 'scheduler-heartbeat').concat(['work-queue', 'dead-letters']);
  w.context.lanes.observability.push('trace-store');
}
doc.set('components', doc.createNode(w.components));
doc.set('connectors', doc.createNode(w.connectors));
doc.setIn(['context', 'lanes'], doc.createNode(w.context.lanes));
fs.writeFileSync(f, doc.toString({ lineWidth: 0 }));
fs.writeFileSync('world/upload/world.json', JSON.stringify(doc.toJS()));
console.log(w.components.length, 'components', w.connectors.length, 'connectors');
