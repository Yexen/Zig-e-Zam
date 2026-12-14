/* ==========================================================================
   NOTION → ATLAS MAPPER
   One pure function, used twice: by the page when it reads Notion live, and by
   build.js (Node) to make the embedded snapshot. Input: the raw rows that the
   Notion connector's query-data-sources tool returns, per database. Output: the
   atlas data model (people, connections, eras, regions, places, powers, works,
   notes). Nothing here touches the DOM; every value stays plain text, and the
   page escapes it when it draws.
   ========================================================================== */
function mapNotion(raw) {
  'use strict';
  raw = raw || {};
  const rows = k => (Array.isArray(raw[k]) ? raw[k] : []);

  /* ---------- small readers for Notion values ---------- */
  // page id = the 32 hex digits at the end of a Notion URL (dashes removed)
  const idOf = u => {
    const s = String(u == null ? '' : (typeof u === 'object' ? (u.url || u.id || '') : u)).split('?')[0].replace(/-/g, '');
    const m = s.match(/[0-9a-f]{32}$/i) || s.match(/[0-9a-f]{32}/i);
    return m ? m[0].toLowerCase() : null;
  };
  const list = v => { // relation / multi-select: JSON string, array, or comma text
    if (v == null || v === '') return [];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : [a]; } catch (e) { return v.split(','); } }
    return [v];
  };
  const rel = v => list(v).map(idOf).filter(Boolean);
  const multi = v => list(v).map(x => String(x).trim()).filter(Boolean);
  const num = v => (v == null || v === '' || !isFinite(+v) ? null : +v);
  const txt = v => (v == null ? '' : String(v).trim());
  const yes = v => v === true || v === '__YES__' || v === 'true' || v === 'Yes';
  // Notion escapes markdown characters ("\[1\]"); undo that
  const unesc = s => txt(s).replace(/\\([\[\]*_~`#>\-.!()|+{}])/g, '$1');
  /* provenance: who entered a row, who checked it and when. An empty "Entered by" on a row that
     carries a Claude-draft marker (EN status "Claude draft", Status "Draft by Claude", "(Claude draft.)"
     in its text) reads as Claude (worker), marked inferred. */
  const DRAFT = /claude draft|draft by claude/i;
  function prov(r, extra) {
    const entered = txt(r['Entered by']), by = txt(r['Checked by']);
    const on = txt(r['date:Checked on:start'] || (r['Checked on'] && (r['Checked on'].start || r['Checked on'])) || '');
    const hint = DRAFT.test(txt(r['EN status'])) || DRAFT.test(txt(r.Status)) || DRAFT.test(String(extra || ''));
    const o = { entered: entered || (hint ? 'Claude (worker)' : ''), inferred: !entered && hint, checked_by: by, checked_on: on.slice(0, 10) };
    o.checked = !!by || /^checked$/i.test(txt(r['EN status']));
    return o;
  }
  const faDigits = s => String(s).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));

  /* ---------- references ----------
     "[1] Author, work, page<br />[2] …" → [{n, text}]. Text keeps its markdown links;
     the page turns https links into anchors and leaves everything else as text. */
  function parseRefs(s) {
    s = unesc(s).replace(/<br\s*\/?>/gi, '\n');
    if (!s) return [];
    const parts = s.split(/(?:^|\s)\[(\d+)\][\s:.]+/);
    const out = [];
    for (let i = 1; i < parts.length; i += 2) {
      const text = (parts[i + 1] || '').replace(/\s+$/, '').trim();
      if (text) out.push({ n: +parts[i], text });
    }
    if (!out.length && s.trim()) out.push({ n: 0, text: s.trim() }); // unnumbered note: keep it
    return out;
  }
  // a text field that carries its own references after a blank line ("…[1].<br /><br />[1] Source")
  function withRefs(s) {
    s = unesc(s);
    if (!s) return { text: '', refs: [] };
    const m = s.match(/(?:<br\s*\/?>\s*){1,2}(?=\[1\]\s)/i);
    if (!m) return { text: s, refs: [] };
    return { text: s.slice(0, m.index).trim(), refs: parseRefs(s.slice(m.index + m[0].length)) };
  }
  // "Label: [url](url)<br />plain note" → [{label, url}] or [{text}]
  function parseLinks(s) {
    s = unesc(s);
    if (!s) return [];
    const out = [];
    s.split(/<br\s*\/?>|\n|\s;\s/i).map(x => x.trim()).filter(Boolean).forEach(line => {
      const re = /\[([^\]]+)\]\(([^)\s]+)\)/g; let m, last = 0, any = false;
      while ((m = re.exec(line))) {
        any = true;
        const before = line.slice(last, m.index).replace(/[:：,;]\s*$/, '').trim();
        const label = before && !/^https?:/.test(before) ? before : (m[1] === m[2] ? m[2].replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : m[1]);
        out.push({ label, url: m[2] }); last = re.lastIndex;
      }
      if (!any) {
        const bare = line.match(/https?:\/\/\S+/);
        out.push(bare ? { label: line.replace(bare[0], '').replace(/[:：]\s*$/, '').trim() || bare[0], url: bare[0] } : { text: line });
      }
    });
    return out;
  }

  /* ---------- vocab ---------- */
  const PREC = { 'Exact': 'exact', 'Circa': 'circa', 'Century only': 'century', 'Known only as active': 'active' };
  const HIST = { 'Historical': 'historical', 'Semi-legendary': 'semi-legendary', 'Legend': 'legendary' };
  const NOTE = { 'Question': 'question', 'Hunch': 'hunch', 'Idea': 'idea', 'To check': 'to-check', 'Quote': 'quote' };
  const ETYM = { 'Accepted': 'accepted', 'Disputed': 'disputed', 'Folk etymology': 'folk', 'Uncited': 'uncited' };

  /* ---------- works (bibliography) ---------- */
  const works = {};
  rows('works').forEach(r => {
    const id = idOf(r.url); if (!id) return;
    works[id] = { title: unesc(r.Title), author: unesc(r.Author), year: txt(r.Year), link: txt(r.Link), type: txt(r.Type), check: txt(r.Check), people_ids: rel(r.People), prov: prov(r), notion: txt(r.url) };
  });

  /* ---------- eras ---------- */
  const eras = rows('eras').map(r => ({
    id: idOf(r.url), name_en: txt(r.Name), name_fa: txt(r['Persian name']),
    start: num(r['Start (CE)']), end: num(r['End (CE)']),
    desc_en: withRefs(r['Description (EN)']), desc_fa: withRefs(r['Description (FA)']),
    powers_active: unesc(r['Powers active']), power_ids: rel(r.Powers), status: txt(r.Status), prov: prov(r), notion: txt(r.url)
  })).filter(e => e.id).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

  /* ---------- regions ---------- */
  const regions = rows('regions').map(r => ({
    id: idOf(r.url), name_en: txt(r.Name), name_fa: txt(r['Persian name']),
    lat: num(r['Centre lat']), lon: num(r['Centre lon']),
    etym_en: withRefs(r['Etymology (EN)']), etym_fa: withRefs(r['Etymology (FA)']), etym_status: ETYM[txt(r['Etymology status'])] || (r['Etymology status'] ? txt(r['Etymology status']).toLowerCase() : ''),
    history_en: withRefs(r['History (EN)']), history_fa: withRefs(r['History (FA)']),
    links: parseLinks(r.Links), citation_status: txt(r['Citation status']), place_ids: rel(r.Places), prov: prov(r, r['History (EN)']), notion: txt(r.url)
  })).filter(x => x.id);

  /* ---------- places ---------- */
  const places = rows('places').map(r => ({
    id: idOf(r.url), name_en: txt(r['Name (EN)']), name_fa: txt(r['Persian name']), type: txt(r.Type) || 'City',
    lat: num(r.Lat), lon: num(r.Lon), coord_source: unesc(r['Coordinates source']),
    etym_en: unesc(r['Etymology (EN)']), etym_fa: unesc(r['Etymology (FA)']), etym_status: ETYM[txt(r['Etymology status'])] || '',
    summary_en: unesc(r['Summary (EN)']), summary_fa: unesc(r['Summary (FA)']),
    citations: parseRefs(r.Citations), links: parseLinks(r.Links), en_status: txt(r['EN status']), citation_status: txt(r['Citation status']),
    region_ids: rel(r.Region), power_ids: rel(r.Powers), capital_of: rel(r['Capital of']), people_ids: rel(r.People), source_ids: rel(r.Sources),
    private: yes(r.Private), prov: prov(r, r['Summary (EN)']), notion: txt(r.url)
  })).filter(x => x.id);

  /* ---------- name matching (for Control lists, Cities text, Dynasty) ---------- */
  const norm = s => faDigits(String(s || '')).normalize('NFKD').replace(/[̀-ًͯ-ٰٟ]/g, '')
    .toLowerCase().replace(/[ʿʾ'’‘`]/g, '').replace(/\bal-|\bel-/g, '').replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/ۀ|ه‌ی/g, 'ه')
    .replace(/[‌\s\-_.]+/g, ' ').trim();
  const aliases = o => { // every spelling a row offers: "Jebal (with Rayy)" → jebal, rayy, jebal with rayy
    const out = new Set();
    [o.name_en, o.name_fa].forEach(n => {
      if (!n) return;
      out.add(norm(n));
      String(n).split(/[\/()،,·]|\bwith\b/).map(norm).filter(x => x.length > 1).forEach(x => out.add(x));
    });
    return out;
  };
  const placeAl = places.map(p => [p, aliases(p)]), regionAl = regions.map(r => [r, aliases(r)]);
  function resolve(name) {
    const n = norm(name); if (!n) return null;
    for (const [p, al] of placeAl) if (al.has(n)) return { kind: 'place', id: p.id };
    for (const [r, al] of regionAl) if (al.has(n)) return { kind: 'region', id: r.id };
    return null;
  }

  /* ---------- Control: a dated, cited list of what a power held ----------
     Read as written in Notion, one period per line ("<br />"):
       900–907: + Khorasan (Balkh, Merv, Nishapur, Tus, Herat) after … [3]; Gorgan … reached 288/901 [2]; Ray granted 290/902 but 'soon slipped away' [2].
     • Only lines that START with a date are drawn ("821–873", "c. 914–943", "After 329/940", "999–", "838/39–c. 865/66").
       AH/CE pairs ("329/940") give the CE year; "869–70" means 869–870; an open end ("861–") runs to the power's end.
       Undated lines ("Sistan: contested throughout …") are shown in the entry but never drawn.
     • Each line is cut into clauses (";" and sentence ends). In a clause, every known Place or Region name found
       becomes a claim. Spelling variants match (Gorgan/Gurgan, Samarqand/Samarkand, Transoxania/Transoxiana).
     • Clause words set the status: nominal / vassal / suzerainty / khotba / delegated → nominal (hatched);
       contested / sporadic / challenged → contested (hatched); lost / to the …ids / occupied by / raid / briefly /
       slipped away / failed → a RELEASE of the names in that clause at that clause's year (nothing is drawn for it).
     • A held claim carries forward after its line ends (lists record changes), unless the line says it was temporary
       or lost; a later claim by another power on the same place wins. The page does that arithmetic per year. */
  const skel = w => { // spelling-tolerant skeleton of one Latin word: first letter + consonants, q→k, doubles collapsed
    w = String(w).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[ʿʾ'’‘`]/g, '').replace(/q/g, 'k').replace(/(.)\1+/g, '$1');
    return w ? w[0] + w.slice(1).replace(/[aeiou]/g, '') : '';
  };
  const rawWords = s => String(s).match(/[A-Za-zÀ-ɏḀ-ỿʿʾ'’]+/g) || [];
  const words = s => rawWords(s).map(skel).filter(Boolean);
  const nameKeys = o => { // each spelling as a word-skeleton sequence
    const out = [];
    [o.name_en].concat(String(o.name_en || '').split(/[\/(),·]|\bwith\b/)).forEach(n => { const k = words(n); if (k.length && k.join('').length >= 2 && !out.some(x => x.join(' ') === k.join(' '))) out.push(k); });
    return out;
  };
  const placeKeys = places.filter(p => p.lat != null).map(p => [{ kind: 'place', id: p.id }, nameKeys(p)]);
  const regionKeys = regions.map(r => [{ kind: 'region', id: r.id }, nameKeys(r)]);
  /* gazetteer (build/gazetteer.json): approximate centres for historical regions and cities that have no
     Places / Regions row yet. Used only after Places and Regions; never a border, only a point. */
  const gazAll = Array.isArray(raw.gazetteer) ? raw.gazetteer.filter(g => g && g.id) : [];
  // alias_of: an old or variant name of an existing Places/Regions row (Persis → Fars, Ecbatana → Hamadan)
  const rowByName = n => { const k = norm(n); return places.find(p => norm(p.name_en) === k) ? { kind: 'place', id: places.find(p => norm(p.name_en) === k).id }
    : regions.find(r => norm(r.name_en) === k) ? { kind: 'region', id: regions.find(r => norm(r.name_en) === k).id } : null; };
  const gazetteer = gazAll.filter(g => !g.alias_of && g.lat != null && g.lon != null);
  const gazKeys = gazAll.map(g => [g.alias_of ? rowByName(g.alias_of) : (g.lat != null ? { kind: 'gaz', id: g.id } : null),
    [g.name_en].concat(g.aliases || []).reduce((acc, n) => acc.concat(nameKeys({ name_en: n })), [])]).filter(x => x[0]);
  const STOP = /^(Under|After|From|Since|By|Until|Before|The|A|An|And|Or|Of|In|On|To|With|Neighbour|Capital|Capitals|Residences|Nominal|Held|Lost|Per|See|Section|Not|No|All|Most|Part|Parts|Northern|Southern|Eastern|Western|Upper|Lower|Greater|Lesser|Also|Only|Then|Later|Early|Late|Under|Its|Their|His|Her|This|That|These|Those|First|Second|Third|Victory|Battle|Khotba|Coins|EIr|CE|BCE|AH|II|III|IV|I|V|VI)$/;
  function findNames(text, diag) { // places first, then regions, then the gazetteer; a span one used is not reused
    const rw = rawWords(text), ws = rw.map(skel), used = ws.map((x, i) => !x || (i > 0 && /^of$/i.test(rw[i - 1]))), out = [];
    [placeKeys, regionKeys, gazKeys].forEach(list => list.forEach(([ref, keys]) => {
      let hit = false;
      keys.forEach(k => { for (let i = 0; i + k.length <= ws.length; i++) {
        if (k.every((x, j) => ws[i + j] === x) && !used.slice(i, i + k.length).some(Boolean)) { for (let j = 0; j < k.length; j++) used[i + j] = true; hit = true; }
      } });
      if (hit && !out.some(o => o.kind === ref.kind && o.id === ref.id)) out.push(ref);
    }));
    if (diag) { // capitalised words left over: candidate names nothing resolved (report only, never drawn)
      let run = [];
      const flush = () => { if (run.length) diag.push(run.join(' ')); run = []; };
      rw.forEach((x, i) => { if (!used[i] && /^[A-ZÀ-ÞḀ-Ỹ]/.test(x) && !STOP.test(x)) run.push(x); else flush(); });
      flush();
    }
    return out;
  }
  const NOMINAL = /nominal|vassal|tributar|suzerain|recognition rather than control|khotba|indirect|delegated|investiture/i;
  const CONTESTED = /contested|disputed|sporadic|challenged/i;
  const RELEASE = /sacked|\blost\b|\braids?\b|raided|no(?:t)? lasting|\bfail(s|ed)?\b|taken by|occupied by|becomes a|\bto the \w+(ids|ds)\b|briefly|withdrawn|outside the|\bnot \w+ in this period|out of scope|without a fixed realm|\bend of\b|pursuit|\bexile\b|slipped away/i;
  const TEMPORARY = /temporar|\bonly\b|\blost\b|briefly/i;
  const DATED = /^\s*(?:c\.|ca\.|circa|after|from|since|by|until|before)?\s*\d/i;
  // "Under Darius I (522–486)", "Shapur I (240–270)": the years are the bracketed reign
  const UNDER = /^\s*(?:(?:under|during|in the reign of|reign of)\b[^(]*|[^\d(]+)\(\s*(?:c\.\s*)?\d{1,4}(?:\s*\/\s*\d{1,4})?\s*[–—-]\s*\d{1,4}[^)]*\)\s*$/i;
  /* sign of a bare year inside a power's Control: a power that starts BCE reads "547/6", "539", "522–486" as BCE
     unless the line says CE/AD, or only the CE reading falls inside the power's own dates. */
  function signer(w, pre) {
    const bce = /\b(BCE|BC|B\.C\.?)(?![A-Za-z])/.test(pre), ce = /\b(CE|AD|A\.D\.?)(?![A-Za-z])/.test(pre);
    return y => {
      if (y == null) return y;
      if (bce) return -Math.abs(y);
      if (ce || w.start == null || w.start >= 0) return y;
      const end = w.end == null ? 1e9 : w.end, slack = 15;
      const inNeg = -y >= w.start - slack && -y <= end + slack, inPos = y >= w.start - slack && y <= end + slack;
      return (inNeg && !inPos) || end <= 0 ? -y : y;
    };
  }
  // CE years in a date phrase: "329/940" → 940 (AH/CE); "838/39" → 838 (pair of years); "869–70" → 869, 870
  function yearsIn(s) {
    const out = [];
    const pair = faDigits(s).match(/(\d{1,4})\s*[–—-]\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*[–—-]\s*(\d{1,4})/); // "205–59/821–73": AH range / CE range
    if (pair) { const c = +pair[3]; let d = +pair[4]; if (d < 100) d = Math.floor(c / 100) * 100 + d + (Math.floor(c / 100) * 100 + d < c ? 100 : 0); return [c, d]; }
    faDigits(s).replace(/(\d{1,4})(?:\s*\/\s*(\d{1,4}))?/g, (m, a, b) => { a = +a; if (b != null) { b = +b; out.push(b >= 100 && b > a ? b : a); } else out.push(a); return m; });
    if (out.length > 1 && out[1] < 100 && out[0] >= 100) out[1] = Math.floor(out[0] / 100) * 100 + out[1] + (Math.floor(out[0] / 100) * 100 + out[1] < out[0] ? 100 : 0);
    return out;
  }
  function parseControl(text, w) {
    const s = unesc(text);
    if (!s) return [];
    return s.split(/<br\s*\/?>|\n/i).map(x => x.trim()).filter(Boolean).map(line => {
      const refs = []; line.replace(/\[(\d+)\]/g, (m, n) => { refs.push(+n); return m; });
      const clean = line.replace(/\s*\[\d+\]/g, '');
      const colon = clean.search(/[:：]/);
      const out = { raw: line, refs, dated: false, from: null, to: null, carry: false, claims: [], releases: [] };
      if (colon < 0 || !(DATED.test(clean.slice(0, colon)) || UNDER.test(clean.slice(0, colon)))) return out; // undated: shown, not drawn
      const pre = clean.slice(0, colon), under = UNDER.test(pre);
      const ys = yearsIn(under ? (pre.match(/\(([^)]*\d[^)]*)\)/) || [, ''])[1] : pre.replace(/\([^)]*\)/g, ''));
      if (!ys.length) return out;
      const sg = signer(w, pre);
      let a = sg(ys[0]), b = ys[1] != null ? sg(ys[1]) : (under ? a : null);
      if (/^\s*(until|by|before)\b/i.test(pre)) { b = a; a = w.start; }
      else if (b == null) b = /^\s*(after|from|since)\b/i.test(pre) || /[–—-]\s*$/.test(pre.replace(/\([^)]*\)/g, '').trim()) ? w.end : a;
      out.dated = true; out.from = Math.min(a, b ?? a); out.to = Math.max(a, b ?? a);
      const body = clean.slice(colon + 1);
      out.carry = !TEMPORARY.test(body);
      const clauses = []; let depth = 0, cur = '';
      for (let i = 0; i < body.length; i++) {
        const ch = body[i]; depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
        const sentence = ch === '.' && depth <= 0 && /\s/.test(body[i + 1] || '') && /[A-Z'‘"(]/.test((body.slice(i + 1).trim()[0]) || '');
        if ((ch === ';' && depth <= 0) || sentence) { clauses.push(cur); cur = ''; } else cur += ch;
      }
      clauses.push(cur);
      const selfNote = clauses.find(cl => !findNames(cl).length && /^\s*['‘"]?nominal/i.test(cl));
      out.unresolved = [];
      const lineStatus = selfNote ? 'nominal' : 'held';
      clauses.forEach(cl => {
        const names = findNames(cl, out.unresolved);
        if (!names.length) return;
        if (RELEASE.test(cl)) { const y = yearsIn(cl).filter(v => v >= 100).map(signer(w, cl)); names.forEach(ref => out.releases.push({ ref, year: y.length ? y[0] : out.from })); return; }
        const status = CONTESTED.test(cl) ? 'contested' : NOMINAL.test(cl) ? 'nominal' : lineStatus;
        names.forEach(ref => { if (!out.claims.some(c => c.ref.kind === ref.kind && c.ref.id === ref.id)) out.claims.push({ ref, status }); });
      });
      return out;
    });
  }

  /* ---------- powers ---------- */
  const powers = rows('powers').map(r => {
    const w = {
      id: idOf(r.url), name_en: txt(r['Name (EN)']), name_fa: txt(r['Persian name']), type: txt(r.Type),
      start: num(r['Start (CE)']), end: num(r['End (CE)']), date_source: unesc(r['Date as in source']),
      capital_ids: rel(r['Capital(s)']), places_held: rel(r['Places held']), era_ids: rel(r.Era), people_ids: rel(r.People),
      summary_en: unesc(r['Summary (EN)']), summary_fa: unesc(r['Summary (FA)']),
      origin_en: unesc(r['Origin and base (EN)']), origin_fa: unesc(r['Origin and base (FA)']),
      citations: parseRefs(r.Citations), iranica: txt(r.Iranica), en_status: txt(r['EN status']), citation_status: txt(r['Citation status']),
      source_ids: rel(r.Sources), region_ids: rel(r.Regions), control_raw: unesc(r.Control), prov: prov(r, r['Summary (EN)']), notion: txt(r.url)
    };
    w.control = parseControl(r.Control, w);
    return w;
  }).filter(x => x.id);

  /* ---------- people (only "On the map") ---------- */
  const people = rows('people').filter(r => yes(r['On the map'])).map(r => {
    const iranica = txt(r.Iranica);
    const links = parseLinks(r.Links);
    if (/^https:\/\//.test(iranica) && !links.some(l => l.url === iranica)) links.unshift({ label: 'Encyclopædia Iranica', url: iranica });
    const portrait = list(r.Portrait).map(x => (typeof x === 'object' && x ? x.url : x)).find(x => /^https:\/\//.test(String(x))) || '';
    return {
      id: idOf(r.url), name_en: txt(r.Name), name_fa: txt(r['Persian name']),
      category: txt(r.Category) || 'Poet', also: multi(r.Also), historicity: HIST[txt(r.Historicity)] || 'historical',
      born_ce: num(r['Born (CE)']), died_ce: num(r['Died (CE)']),
      active_ce: num(r['Active from (CE)']) != null || num(r['Active to (CE)']) != null ? [num(r['Active from (CE)']), num(r['Active to (CE)'])] : null,
      date_precision: PREC[txt(r['Date precision'])] || 'exact', date_source: unesc(r['Date as in source']), original_calendar: txt(r['Original calendar']),
      lat: num(r.Lat), lon: num(r.Lon), cities_en: txt(r['Cities EN']), cities_fa: txt(r['Cities FA']),
      era_ids: rel(r.Era), region_ids: rel(r.Region), place_ids: rel(r.Places), power_ids: rel(r.Powers), dynasty: multi(r.Dynasty),
      entry_fa: unesc(r['Entry (FA)']), entry_en: unesc(r['Entry (EN)']), en_status: txt(r['EN status']), citation_status: txt(r['Citation status']),
      political_en: unesc(r['Political position (EN)']), political_fa: unesc(r['Political position (FA)']),
      affiliation: unesc(r['Affiliation and funding']),
      citations: parseRefs(r.Citations), links, portrait, portrait_note: unesc(r['Portrait note']),
      work_ids: rel(r.Works), source_ids: rel(r.Sources), notion: txt(r.url), journey_raw: unesc(r.Journey), journeys: [],
      scholar_rank: txt(r['Scholar rank']), orientation: txt(r['Orientation link']), iranica: /^https:\/\//.test(iranica) ? iranica : '',
      role: txt(r.Role), why: unesc(r['Why they matter']), private: yes(r.Private), prov: prov(r, r['Entry (EN)'])
    };
  }).filter(p => p.id);
  // Journey text → stops on the map (parseJourney is shared with the page's live loader and test fixture)
  people.forEach(p => { p.journeys = parseJourney(p.journey_raw, places, regions, p); });
  const pids = new Set(people.map(p => p.id));

  // cross-links that live on the other side of a relation, or only in text
  people.forEach(p => {
    places.forEach(pl => { if (pl.people_ids.includes(p.id) && !p.place_ids.includes(pl.id)) p.place_ids.push(pl.id); });
    powers.forEach(w => { if (w.people_ids.includes(p.id) && !p.power_ids.includes(w.id)) p.power_ids.push(w.id); });
    // "Cities EN/FA" text → Places rows with that name
    (p.cities_en + ',' + p.cities_fa).split(/[,،;؛/]/).map(x => x.trim()).filter(Boolean).forEach(c => {
      const r = resolve(c); if (r && r.kind === 'place' && !p.place_ids.includes(r.id)) p.place_ids.push(r.id);
    });
    // Dynasty select ("Samanid") → power named "Samanids"
    p.dynasty.forEach(d => {
      const n = norm(d);
      const w = powers.find(w => { const a = norm(w.name_en); return a === n || a.startsWith(n) || a.includes(n + ' '); });
      if (w && !p.power_ids.includes(w.id)) p.power_ids.push(w.id);
    });
  });

  /* ---------- connections ---------- */
  const connections = rows('connections').map(r => ({
    id: idOf(r.url), from: rel(r.From)[0], to: rel(r.To)[0], type: txt(r.Type),
    status: /legend/i.test(txt(r.Status)) ? 'legend' : 'documented',
    citation: unesc(r.Citation), note_en: unesc(r['Note (EN)']), note_fa: unesc(r['Note (FA)']), name: txt(r.Name),
    suggested: yes(r.Suggested), private: yes(r.Private), prov: prov(r, r['Note (EN)'])
  })).filter(c => c.from && c.to && pids.has(c.from) && pids.has(c.to));

  /* ---------- my notes ---------- */
  const notes = rows('notes').map(r => ({
    id: idOf(r.url), type: NOTE[txt(r.Type)] || 'idea', text: unesc(r.Note), open: yes(r.Open), added: txt(r.Added || r.createdTime),
    links: [...rel(r.People), ...rel(r.Regions), ...rel(r.Eras), ...rel(r.Works)], notion: txt(r.url)
  })).filter(n => n.id && n.text);

  return { people, connections, eras, regions, places, powers, works, notes, gazetteer };
}

/* ==========================================================================
   JOURNEY: the People "Journey" text, one stop per line:
       year | place | what happened [n]
   • year: a CE number, negative for BCE ("-550"; "550 BCE", "c. 530", Persian digits also read).
   • place: a Places name in English or Persian, matched loosely (brackets, spelling variants
     like Samarqand/Samarkand, ی/ي); else a Region name (its centre); "lat, lon" numbers also work.
     An empty place ("—", "-", "home"), or a Place with no coordinates, uses the person's own Lat/Lon.
     A name that matches nothing stays in the list with lat/lon null: listed in the entry, never drawn.
   • what happened: free text with [n] markers that point at the person's Citations. Persian script
     goes to note_fa, Latin to note_en; "English text || متن فارسی" gives both.
   Returns stops sorted by year: [{year, place, place_id, region_id, lat, lon, how, note_fa?, note_en?, cites}]
   ========================================================================== */
function parseJourney(text, places, regions, person) {
  'use strict';
  const fa2en = s => String(s).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  const clean = s => String(s == null ? '' : s).replace(/\\([\[\]*_~`#>\-.!()|+{}])/g, '$1');
  const norm = s => fa2en(String(s || '')).normalize('NFKD').replace(/[̀-ًͯ-ٰٟ]/g, '')
    .toLowerCase().replace(/[ʿʾ'’‘`]/g, '').replace(/\bal-|\bel-/g, '').replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/ۀ|ه‌ی/g, 'ه')
    .replace(/[‌\s\-_.]+/g, ' ').trim();
  const skel = w => { w = norm(w).replace(/q/g, 'k').replace(/(.)\1+/g, '$1'); return /^[a-z]/.test(w) ? w[0] + w.slice(1).replace(/[aeiouy]/g, '') : w; };
  const skelOf = s => norm(s).split(' ').filter(Boolean).map(skel).join(' ');
  const keysOf = o => { // every spelling a row offers: "Zaranj (Zarang), Sistan" → zaranj, zarang, sistan, the whole
    const out = new Set();
    [o.name_en, o.name_fa].forEach(n => { if (!n) return; out.add(norm(n));
      String(n).split(/[\/()،,·]|\bwith\b/).map(norm).filter(x => x.length > 1).forEach(x => out.add(x)); });
    return [...out];
  };
  const idx = list => (list || []).map(o => { const k = keysOf(o); return { o, k, sk: k.map(skelOf) }; });
  const P = idx(places), R = idx(regions);
  function find(name) {
    const n = norm(name); if (!n) return null;
    const bare = norm(String(name).replace(/[(（][^)）]*[)）]/g, '').split(/[,،]/)[0]);
    const sk = skelOf(name), skb = skelOf(bare);
    for (const [list, kind] of [[P, 'place'], [R, 'region']]) {
      let hit = list.find(e => e.k.includes(n) || e.k.includes(bare));
      if (!hit) hit = list.find(e => e.sk.includes(sk) || e.sk.includes(skb));
      if (!hit && bare.length >= 4) hit = list.find(e => e.k.some(k => k.length >= 4 && (k.startsWith(bare + ' ') || bare.startsWith(k + ' '))));
      if (hit) return { kind, o: hit.o };
    }
    return null;
  }
  const s = clean(text).replace(/<br\s*\/?>/gi, '\n');
  if (!s.trim()) return [];
  const own = person && person.lat != null && person.lon != null ? [person.lat, person.lon] : null;
  const out = [];
  s.split(/\n+/).map(x => x.trim()).filter(Boolean).forEach((line, i) => {
    const parts = line.replace(/^[-•*]\s+/, '').split('|');
    if (parts.length < 2) return; // not a stop line
    const ys = fa2en(parts[0]).trim(), m = ys.match(/-?\d+(?:\.\d+)?/);
    let year = m ? Math.round(+m[0]) : null;
    if (year != null && year > 0 && /\b(BCE|BC|B\.C\.)|پ\.?\s?م/i.test(ys)) year = -year;
    const place = parts[1].trim(), note = parts.slice(2).join('|').trim();
    const stop = { year, place, place_id: null, region_id: null, lat: null, lon: null, how: null, cites: [], i };
    const ll = fa2en(place).match(/^(-?\d+(?:\.\d+)?)\s*[,،]\s*(-?\d+(?:\.\d+)?)$/);
    if (ll) { stop.lat = +ll[1]; stop.lon = +ll[2]; stop.how = 'coords'; }
    else if (!place || /^(—|–|-|home|same|خانه|همان‌?جا)$/i.test(place)) { if (own) { [stop.lat, stop.lon] = own; stop.how = 'person'; } }
    else {
      const f = find(place);
      if (f) {
        if (f.kind === 'place') stop.place_id = f.o.id; else stop.region_id = f.o.id;
        if (f.o.lat != null && f.o.lon != null) { stop.lat = f.o.lat; stop.lon = f.o.lon; stop.how = f.kind; }
        else if (own) { [stop.lat, stop.lon] = own; stop.how = 'person'; }
      }
    }
    note.replace(/\[(\d+)\]/g, (x, n) => { if (!stop.cites.includes(+n)) stop.cites.push(+n); return x; });
    note.split('||').map(x => x.trim()).filter(Boolean).forEach(x => {
      const fa = (x.match(/[؀-ۿ]/g) || []).length > (x.match(/[A-Za-z]/g) || []).length;
      const k = fa ? 'note_fa' : 'note_en';
      stop[k] = stop[k] ? stop[k] + ' ' + x : x;
    });
    out.push(stop);
  });
  out.sort((a, b) => (a.year ?? 1e9) - (b.year ?? 1e9) || a.i - b.i);
  out.forEach(o => { delete o.i; });
  return out;
}
/* MAPPER-END */
if (typeof module !== 'undefined') module.exports = { mapNotion, parseJourney };
