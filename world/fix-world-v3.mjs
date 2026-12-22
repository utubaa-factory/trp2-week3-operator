// Give every message store its own id range (component-kinds rule: a delivery traces back to one message).
import fs from 'node:fs';
import YAML from 'yaml';
const FIRST = { 'event-inbox': 1000001, 'work-queue': 2000001, outbox: 3000001, 'dead-letters': 4000001 };
const doc = YAML.parseDocument(fs.readFileSync('world.yaml', 'utf8'));
for (const c of doc.get('components').items) {
  const id = c.get('id');
  if (/^builtin\/(queue|outbox)@/.test(c.getIn(['use', 'ref']))) {
    if (!FIRST[id]) throw new Error(`no id range for store ${id}`);
    c.setIn(['props', 'first_id'], FIRST[id]);
  }
}
fs.writeFileSync('world.yaml', doc.toString({ lineWidth: 0 }));
