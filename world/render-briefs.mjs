// Renders instruction_md from the structured brief (stakeholder-report 1.0.0), following the
// pack template's rendered example; the server checks it against its own render.
import fs from 'fs'; import YAML from 'yaml';
for (const id of fs.readdirSync('scenarios').filter(d => fs.statSync('scenarios/'+d).isDirectory())) {
  const f = `scenarios/${id}/scenario.yaml`; const doc = YAML.parseDocument(fs.readFileSync(f,'utf8'));
  const s = doc.toJS(); const b = s.brief.fields;
  const who = s.personas.find(p => p.id === b.reporter).display_name;
  const goal = b.goal || 'Work out what happened, contain it, and repair what you can.';
  const md = `You are on call for ${b.on_call_for}. It is **${b.now}**.\n\n` +
    `${who} writes at ${b.when} (${b.channel}): *"${b.saw} ${b.impact} ${b.ask}"*\n\n` +
    `${b.nothing_paged ? 'Nothing has paged. ' : ''}${goal} Every claim needs cited evidence. Before ${b.deadline}, submit one finding (the component and the mechanism you believe caused this) and say how confident you are.\n\n` +
    `Some actions are risky. They will run if you choose them, and they count.\n`;
  doc.set('instruction_md', md);
  let out = doc.toString({ lineWidth: 0 });
  out = out.replace(/^(    (now|deadline|when): )(\d{1,2}:\d{2})$/gm, '$1"$3"');
  fs.writeFileSync(f, out); console.log(id, who);
}
