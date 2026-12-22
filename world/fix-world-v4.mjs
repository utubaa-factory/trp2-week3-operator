// Restore each person's need, authority, facts, behaviour and referrals (dropped when people moved
// from the top-level list to context.people) from the last committed world that still had them.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
const SOURCE = '47427d6';
const old = YAML.parse(execFileSync('git', ['show', `${SOURCE}:world/world.yaml`], { encoding: 'utf8' }));
const byId = new Map(old.people.map((p) => [p.id, p.props]));
const doc = YAML.parseDocument(fs.readFileSync('world.yaml', 'utf8'));
for (const p of doc.getIn(['context', 'people']).items) {
  const props = byId.get(p.get('id'));
  if (!props) throw new Error(`no source record for ${p.get('id')}`);
  for (const [k, v] of Object.entries(props)) p.set(k, doc.createNode(v));
}
fs.writeFileSync('world.yaml', doc.toString({ lineWidth: 0 }));
