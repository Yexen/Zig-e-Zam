// Build: map the raw Notion rows (../raw/*.json) into data.json, then inline world + data + mapper into index.html.
// Usage: node build.js [public] [rawDir] [outDir]
//   default → ../atlas-v2 (Claude-hosted: live Notion, notes, editing)
//   public  → ../atlas-public: snapshot only; no My notes, no rows marked Private, no connector code or editing UI
const fs = require('fs'), path = require('path');
const { mapNotion } = require('./mapper.js');
const args = process.argv.slice(2), PUBLIC = args[0] === 'public'; if (PUBLIC) args.shift();
const rawDir = args[0] || path.join(__dirname, '../raw'), outDir = args[1] || path.join(__dirname, PUBLIC ? '../atlas-public' : '../atlas-v2');
const R = k => { const f = path.join(rawDir, k + '.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).results || [] : []; };
const raw = {}; ['people', 'connections', 'eras', 'regions', 'places', 'powers', 'works', 'notes'].forEach(k => { raw[k] = R(k); });
if (PUBLIC) raw.notes = [];
raw.gazetteer = JSON.parse(fs.readFileSync(path.join(__dirname, 'gazetteer.json'), 'utf8')).entries || [];
const data = mapNotion(raw);
if (PUBLIC) { // drop private rows, and anything that points at them
  data.people = data.people.filter(p => !p.private); data.places = data.places.filter(p => !p.private);
  const ids = new Set(data.people.map(p => p.id));
  data.connections = data.connections.filter(c => !c.private && ids.has(c.from) && ids.has(c.to));
  data.notes = [];
}
// keep only works that something cites or authored
const used = new Set(); data.people.forEach(p => [...p.work_ids, ...p.source_ids].forEach(id => used.add(id)));
data.places.forEach(p => p.source_ids.forEach(id => used.add(id))); data.powers.forEach(p => p.source_ids.forEach(id => used.add(id)));
data.works = Object.fromEntries(Object.entries(data.works).filter(([id]) => used.has(id)));
const taken = fs.existsSync(path.join(rawDir, 'TAKEN')) ? fs.readFileSync(path.join(rawDir, 'TAKEN'), 'utf8').trim() : new Date().toISOString();
data._meta = { source: 'Notion snapshot', taken, mode: PUBLIC ? 'public' : 'hosted', counts: Object.fromEntries(['people', 'connections', 'eras', 'regions', 'places', 'powers', 'notes'].map(k => [k, data[k].length])) };
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'data.json'), JSON.stringify(data, null, 1));
const safe = s => s.replace(/</g, '\\u003c');
const mapper = fs.readFileSync(path.join(__dirname, 'mapper.js'), 'utf8').split('/* MAPPER-END */')[0] + '/* MAPPER-END */';
let html = fs.readFileSync(path.join(__dirname, 'template.html'), 'utf8');
// connector code lives between /*<MCP>*/ and /*</MCP>*/; the public build removes it entirely
if (PUBLIC) html = html.replace(/\/\*<MCP>\*\/[\s\S]*?\/\*<\/MCP>\*\//g, '');
html = html.replace('__MODE__', PUBLIC ? 'public' : 'hosted');
html = html.replace('__WORLD__', () => safe(fs.readFileSync(path.join(__dirname, 'world.json'), 'utf8')))
  .replace('__DATA__', () => safe(JSON.stringify(data)))
  .replace('__MAPPER__', () => mapper);
fs.writeFileSync(path.join(outDir, 'index.html'), html);
console.log('built', path.join(outDir, 'index.html'), (html.length / 1024).toFixed(0) + ' KB', data._meta.counts);
