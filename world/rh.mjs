import fs from 'fs';import crypto from 'crypto';import YAML from 'yaml';
const canon=v=>Array.isArray(v)?'['+v.map(canon).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}':JSON.stringify(v);
for(const f of process.argv.slice(2)){const raw=fs.readFileSync(f);const d=YAML.parse(raw.toString());
const h=b=>crypto.createHash('sha256').update(b).digest('hex');
console.log(f,'raw',h(raw).slice(0,12),'canon',h(canon(d)));}
