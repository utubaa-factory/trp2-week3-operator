// Copy the published core pins (layout incident, report profile incident-root-cause, core axes)
// from the Sim Hours scenario template into every scenario; axis_set hash comes from the server.
import fs from 'node:fs';
import YAML from 'yaml';
const tpl = YAML.parse(fs.readFileSync(process.argv[2], 'utf8'));
const axisHash = process.argv[3];
for (const d of fs.readdirSync('world/scenarios', { withFileTypes: true }).filter(x => x.isDirectory())) {
  const f = `world/scenarios/${d.name}/scenario.yaml`;
  const doc = YAML.parseDocument(fs.readFileSync(f, 'utf8'));
  const axis_set = { ...tpl.axis_set, id: 'software-default', domain: 'software', hash: axisHash };
  doc.set('layout', doc.createNode(tpl.layout, { flow: true }));
  doc.set('report_profile', doc.createNode(tpl.report_profile, { flow: true }));
  doc.set('axis_set', doc.createNode(axis_set));
  doc.set('execution_pins', doc.createNode(tpl.execution_pins));
  fs.writeFileSync(f, doc.toString({ lineWidth: 0, aliasDuplicateObjects: false }));
}
console.log('ok');
