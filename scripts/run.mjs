// Runs the events pipeline. Works the same on a Mac and in a Claude cloud session.
//   node scripts/run.mjs prepare            fetch every source; parse feeds and JSON-LD into events
//                                            with no model; list the sources left for Claude in work/todo.md
//   node scripts/run.mjs add <id> | status <id> … | triage <id> | venues   (Claude's steps; see the
//                                            collect-events skill and the comments on each function)
//   node scripts/run.mjs finish [--publish] [--force] [--keep]
//                                            check, merge, gate, export; --publish copies to app/data
//                                            and then removes the work dir (unless --keep or the gate failed)
//   node scripts/run.mjs prepare --late     (in the background, after prepare) fetch the slow sources
//                                            prepare deferred (Eventbrite); merge waits for it
//   node scripts/run.mjs prepare --reparse  redo the parsing on what was already fetched (no fetching)
//   node scripts/run.mjs compare            per-source counts against app/data, on overlapping dates
//   node scripts/run.mjs gaps [id]          chunks whose event links were mostly unused → work/gaps.md
//                                            (with an id: that source's, printed)
//   node scripts/run.mjs merge              check + merge; duplicate pairs for Claude → work/dupes.txt
// Options: --only id,id  (prepare: just these sources)   --work <dir> (default work/)
// Everything happens in the work dir, which the existing scripts (check, merge, gate, export) run in.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandUrl } from './page.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};
const flag = (name) => args.includes(`--${name}`);
const WORK = resolve(ROOT, opt('work') ?? 'work');
const LANES = 6;
const MIN_JSONLD = 3; // a page's JSON-LD must give at least this many in-window events to skip Claude

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const node = (script, scriptArgs = [], quiet = false) => {
  const r = spawnSync('node', [join(SCRIPTS, script), ...scriptArgs], { cwd: WORK, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (!quiet) process.stdout.write(r.stdout + r.stderr);
  return r;
};


// --- prepare -------------------------------------------------------------------------------

// Late sources (Eventbrite: one request a second, ~15 min) are fetched by a second, background
// `prepare --late`, so Claude's steps can start as soon as the rest is ready. work/late.pending lists
// the late sources not yet done; reparse leaves them alone and merge waits for it to empty.
const isLate = (s) => s.late ?? s.fetch === 'eventbrite';
const LATE = () => join(WORK, 'late.pending');
const latePending = () => (existsSync(LATE()) ? readFileSync(LATE(), 'utf8').split('\n').filter(Boolean) : []);

async function prepare() {
  const only = opt('only')?.split(',').filter(Boolean);
  const late = flag('late');
  if (late && !existsSync(join(WORK, 'window.json'))) fail(`No prepared run in ${WORK}; run prepare first.`);
  if (!only && !late && !flag('reparse')) rmSync(WORK, { recursive: true, force: true });
  mkdirSync(join(WORK, 'logs'), { recursive: true });
  if (!late) {
    cpSync(join(ROOT, 'data/config.json'), join(WORK, 'config.json'));
    cpSync(join(ROOT, 'data/sources.json'), join(WORK, 'sources.json'));
    const prevCoverage = join(ROOT, 'app/data/notes/coverage.md');
    if (existsSync(prevCoverage)) cpSync(prevCoverage, join(WORK, 'previous-coverage.md'));
  }
  if (!existsSync(join(WORK, 'window.json'))) node('window.mjs');
  const window = readJson(join(WORK, 'window.json'));
  const { sources } = readJson(join(WORK, 'sources.json'));
  // --only and --reparse take sources as named; a full run defers the late ones to `prepare --late`.
  const split = !only && !flag('reparse');
  const todo = sources.filter((s) => (only ? only.includes(s.id) : !split || (late ? isLate(s) : !isLate(s))));
  const deferred = split && !late ? sources.filter(isLate) : [];
  if (deferred.length) writeFileSync(LATE(), deferred.map((s) => s.id).join('\n') + '\n');

  // One lane per host, so the 8 Do617 and 5 Eventbrite slices never hit their site at once.
  const byHost = new Map();
  for (const s of todo) {
    const host = new URL(s.urls[0]).hostname;
    byHost.set(host, [...(byHost.get(host) ?? []), s]);
  }
  const queues = [...byHost.values()];
  const results = [];
  const t0 = Date.now();
  await Promise.all(Array.from({ length: LANES }, async () => {
    for (let q; (q = queues.shift()); ) {
      for (const s of q) {
        const t = Date.now();
        if (!flag('reparse')) await fetchSource(s.id);
        const r = await tier1(s, window, { fresh: !flag('reparse') });
        results.push(r);
        if (late) {
          const left = latePending().filter((id) => id !== s.id);
          if (left.length) writeFileSync(LATE(), left.join('\n') + '\n');
          else rmSync(LATE(), { force: true });
        }
        console.log(`${s.id.padEnd(26)} ${r.how.padEnd(8)} ${String(r.count ?? '-').padStart(4)} events  ${((Date.now() - t) / 1000).toFixed(0)}s${r.note ? `  (${r.note})` : ''}`);
      }
    }
  }));

  const mins = ((Date.now() - t0) / 60000).toFixed(1);
  if (late) {
    // Reparse everything so todo.md and venues-todo.txt cover the late sources' venues too. Reload the
    // venue and triage tables first: Claude may have answered steps 2–3 while this process ran.
    venueTable = undefined;
    triageData = undefined;
    await reparse(() => false);
    const venueCount = existsSync(join(WORK, 'venues-todo.txt')) ? readFileSync(join(WORK, 'venues-todo.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).length : 0;
    console.log(`\nLate sources done in ${mins} min.${venueCount ? ` ${venueCount} venue(s) to place in work/venues-todo.txt.` : ' No venues to place.'}`);
    return;
  }
  writeTodo(results, window);
  console.log(`\nPrepared in ${mins} min. ${WORK}/todo.md lists what is left for Claude.`);
  if (deferred.length) console.log(`Not fetched yet: ${deferred.map((s) => s.id).join(', ')}. Start \`node scripts/run.mjs prepare --late\` in the background now; merge waits for it.`);
}

// work/todo.md: the page sources to extract, the feeds to triage and the venues to place.
function writeTodo(results, window) {
  const forClaude = results.filter((r) => r.how === 'claude');
  const triage = results.filter((r) => r.triage);
  writeVenueTodo();
  const venueCount = existsSync(join(WORK, 'venues-todo.txt')) ? readFileSync(join(WORK, 'venues-todo.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).length : 0;
  const lines = [
    '# Sources for Claude',
    '',
    `Window ${window.start} → ${window.end}. ${results.length - forClaude.length} of ${results.length} sources were parsed without a model; extract these ${forClaude.length} following the collect-events skill.`,
    '',
    ...forClaude.map((r) => `- ${r.id}${r.heavy ? ' (heavy)' : ''}${existsSync(join(WORK, 'events', `${r.id}.json`)) ? ' (done)' : ''}: ${r.chunks.length} chunk(s): ${r.chunks.map((c) => `work/chunks/${r.id}/${c}`).join(', ')}`),
    '',
    '## Feeds to triage',
    '',
    ...(triage.length ? triage.map((r) => `- ${r.id}: work/triage/${r.id}.txt (${r.triage} new titles)`) : ['None.']),
    '',
    '## Venues to place',
    '',
    venueCount ? `${venueCount} venue(s) in work/venues-todo.txt` : 'None.',
    '',
  ];
  writeFileSync(join(WORK, 'todo.md'), lines.join('\n'));
}

function fetchSource(id) {
  return new Promise((done) => {
    const child = spawn('node', [join(SCRIPTS, 'fetch-source.mjs'), id], { cwd: WORK });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    child.on('close', () => {
      writeFileSync(join(WORK, 'logs', `${id}.log`), log);
      done();
    });
  });
}

// Turns a fetched source into records with no model: feeds always, pages when their JSON-LD lists events.
async function tier1(source, window, { fresh = false } = {}) {
  const id = source.id;
  const ground = join(WORK, 'ground', id);
  const fetchError = existsSync(join(WORK, 'raw', id, 'FETCH_ERROR.txt')) ? readFileSync(join(WORK, 'raw', id, 'FETCH_ERROR.txt'), 'utf8').trim() : '';
  let raw;
  let how;
  if (source.fetch === 'page') {
    const cached = join(ground, 'jsonld-events.json');
    raw = !fresh && existsSync(cached) ? readJson(cached) : await jsonLdEvents(source, window);
    if (existsSync(ground)) writeFileSync(cached, JSON.stringify(raw) + '\n');
    if (raw.length < MIN_JSONLD) {
      const chunkDir = join(WORK, 'chunks', id);
      const chunks = existsSync(chunkDir) ? readdirSync(chunkDir).filter((f) => !f.startsWith('.')) : [];
      // A fresh fetch clears Claude's earlier output for the source; reparsing keeps it.
      if (fresh) {
        rmSync(join(WORK, 'events', `${id}.json`), { force: true });
        rmSync(join(WORK, 'notes/sources', `${id}.md`), { force: true });
      }
      if (!chunks.length) {
        setStatus(id, 'broken', `Nothing fetched. ${fetchError}`.slice(0, 500), true);
        return { id, how: 'broken', count: 0, note: 'nothing fetched' };
      }
      // A bot-check page is not worth Claude's time: record the source as broken here.
      const firstChunk = readFileSync(join(chunkDir, chunks[0]), 'utf8').slice(0, 3000);
      if (chunks.length === 1 && /just a moment|verif(y|ying) (you are|that you are) human|checking (your|the site connection) security|performing security verification|attention required|access denied|enable javascript and cookies/i.test(firstChunk)) {
        if (fresh || !existsSync(join(WORK, 'events', `${id}.json`))) setStatus(id, 'broken', 'The page served a bot check instead of its listing.', true);
        return { id, how: 'broken', count: 0, note: 'bot check page' };
      }
      return { id, how: 'claude', heavy: !!source.heavy, chunks, note: fetchError ? 'fetch problems' : `${chunks.length} chunks` };
    }
    // check.mjs grounds against ground/<id>/events.json, which fetch-source.mjs never writes for pages.
    writeFileSync(join(ground, 'events.json'), JSON.stringify(raw, null, 2) + '\n');
    how = 'json-ld';
  } else {
    raw = existsSync(join(ground, 'events.json')) ? readJson(join(ground, 'events.json')) : [];
    how = source.fetch;
  }

  const dropped = { noUrl: 0, otherCity: 0, noCategory: 0 };
  const events = [];
  for (const e of raw) {
    // Some feeds put the address on separate lines ("Venue\n183 Vassall Ln\nCambridge").
    if (e.location) e.location = e.location.replace(/\s*\n\s*/g, ', ');
    if (!/^https?:\/\//.test(e.url ?? '')) {
      dropped.noUrl++;
      continue;
    }
    const [venueName] = (e.location ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    const city = cityOf(e.location, source, window, venueName, e.title);
    if (!city) {
      dropped.otherCity++;
      continue;
    }
    const category = categoryOf(e, source, window);
    if (!category) {
      dropped.noCategory++;
      continue;
    }
    const [venue, ...rest] = (e.location ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    events.push(clean({
      title: e.title,
      city,
      venue: venue || source.name,
      address: rest.length ? rest.join(', ') : undefined,
      date: e.date,
      endDate: e.endDate,
      startTime: e.startTime,
      endTime: e.startTime ? e.endTime : undefined,
      category,
      url: e.url,
      registerUrl: e.registerUrl,
      price: e.price,
      description: e.description,
      source: source.name,
    }));
  }
  // Same title, date and city twice in one source fails check.mjs; keep the first.
  const seen = new Set();
  const unique = events.filter((e) => {
    const k = `${e.title.toLowerCase().trim()}|${e.date}|${e.city}`;
    return !seen.has(k) && seen.add(k);
  });

  // Feeds marked "triage": data/triage.json holds a decision per source and title ("drop", "keep" or
  // "cat:<category>"), so a recurring title is judged once. New titles go to work/triage/<id>.txt for Claude.
  let final = unique;
  let triaged = '';
  let pending = 0;
  if (source.triage) {
    const table = triageTable()[id] ?? {};
    const open = [];
    final = unique.filter((e) => {
      const d = table[titleKey(e.title)];
      if (d === 'drop') return false;
      if (d?.startsWith('cat:') && window.categories.includes(d.slice(4))) e.category = d.slice(4);
      if (!d) open.push(e);
      return true;
    });
    triaged = unique.length > final.length ? `; triage dropped ${unique.length - final.length}` : '';
    pending = open.length;
    mkdirSync(join(WORK, 'triage'), { recursive: true });
    const flat = (v) => String(v).replace(/\s*\|\s*/g, ' - ').replace(/\s+/g, ' ');
    writeFileSync(join(WORK, 'triage', `${id}.txt`), open.map((e, i) => [i + 1, e.date, e.title, e.category, e.venue].map(flat).join(' | ')).join('\n') + '\n');
    writeFileSync(join(WORK, 'triage', `${id}.map.json`), JSON.stringify(open.map((e) => titleKey(e.title))) + '\n');
  }

  mkdirSync(join(WORK, 'events'), { recursive: true });
  mkdirSync(join(WORK, 'notes/sources'), { recursive: true });
  writeFileSync(join(WORK, 'events', `${id}.json`), JSON.stringify(final, null, 2) + '\n');
  const status = fetchError && !final.length ? 'broken' : final.length < 3 ? 'thin' : 'ok';
  const dropNote = Object.entries(dropped).filter(([, n]) => n).map(([k, n]) => `${n} ${{ noUrl: 'without a url', otherCity: 'outside the cities', noCategory: 'with no matching category' }[k]}`).join(', ');
  writeFileSync(join(WORK, 'notes/sources', `${id}.md`), [
    `status: ${status}`,
    `Parsed by script (${how}): ${raw.length} in window, ${final.length} kept${dropNote ? `; dropped ${dropNote}` : ''}${triaged}.`,
    ...(fetchError ? [`Fetch problems: ${fetchError.slice(0, 500)}`] : []),
    '',
  ].join('\n'));
  return { id, how, count: final.length, triage: pending, note: [dropNote && `dropped ${dropNote}`, triaged.slice(2), fetchError && 'fetch problems'].filter(Boolean).join('; ') };
}

const clean = (o) => JSON.parse(JSON.stringify(o));

const HOODS = ['Allston', 'Back Bay', 'Beacon Hill', 'Brighton', 'Charlestown', 'Chinatown', 'Dorchester', 'Downtown', 'East Boston', 'Fenway', 'Financial District', 'Hyde Park', 'Jamaica Plain', 'Mattapan', 'Mission Hill', 'North End', 'Roslindale', 'Roxbury', 'Seaport', 'South Boston', 'South End', 'West End', 'West Roxbury'];

// data/venues.json: normalized venue name → one of the window's cities, or "outside".
// Venues that no location or table entry places are listed in work/venues-todo.txt for Claude.
let venueTable;
const venues = () => (venueTable ??= existsSync(join(ROOT, 'data/venues.json')) ? readJson(join(ROOT, 'data/venues.json')) : {});
const venueKey = (name) => name.toLowerCase().normalize('NFKD').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const unknownVenues = new Map();
function writeVenueTodo() {
  const rows = [...unknownVenues.entries()].sort((a, b) => b[1].count - a[1].count);
  const f = join(WORK, 'venues-todo.txt');
  if (!rows.length) return rmSync(f, { force: true });
  writeFileSync(f, ['# venue | area on the listing | events | an event title', ...rows.map(([v, u]) => `${v} | ${u.area || '-'} | ${u.count} | ${u.title ?? ''}`)].join('\n') + '\n');
}

// Do617 area names that are outside the window's cities.
const OUTSIDE = /^(worcester|north shore|south shore|metrowest|cape cod|providence|new hampshire|rhode island)$/i;

// The window city an event is in, or null when its location names a town outside the window.
// Location segments are read from the end ("Venue, 1 Main St, Cambridge, MA"), so a street named
// after a city ("Cambridge St, Boston") doesn't count.
function cityOf(location, source, window, venueName, title) {
  const allowed = source.cities === 'all' ? window.cities : source.cities;
  if (!location) return allowed[0];
  const segs = location.split(/[,/]/).map((s) => s.trim().replace(/\s+\d{5}(-\d{4})?$/, '')).filter(Boolean).reverse();
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (OUTSIDE.test(seg)) return null;
    const city = window.cities.find((c) => lower === c.toLowerCase());
    if (city) return allowed.includes(city) ? city : null;
    if (HOODS.some((h) => lower === h.toLowerCase())) return allowed.includes('Boston') ? 'Boston' : null;
  }
  // "…, Newton, MA": a town segment right before the state that isn't one of ours.
  const town = location.match(/,\s*([A-Z][A-Za-z .'-]+),\s*(MA|Massachusetts)\b/)?.[1]?.trim();
  if (town && !window.cities.includes(town) && !HOODS.includes(town)) return null;
  // The location names no city (Do617's "Greater Boston"): look the venue up in data/venues.json.
  if (allowed.length > 1 && venueName) {
    const known = venues()[venueKey(venueName)];
    if (known === 'outside') return null;
    if (known) return allowed.includes(known) ? known : null;
    const u = unknownVenues.get(venueName) ?? { area: location.split(',').slice(1).join(',').trim(), count: 0, title };
    u.count++;
    unknownVenues.set(venueName, u);
  }
  const words = window.cities.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(location) && allowed.includes(c));
  return words ?? allowed[0];
}

// Feed categories first (Do617's "comedy", Eventbrite's "Music / Concert"), then the title, then the
// source's default. The list runs from the most specific category to the broadest.
const CATEGORY_WORDS = [
  ['festivals & markets', /\b(festival|fest|markets?|bazaar|craft fair|fair|parade|tree lighting|holiday lights|pop.?up|seasonal)\b/i],
  ['family', /\b(kids?|family|families|children|child|storytime|story time|toddlers?|teens?|santa|puppet)\b/i],
  ['food & drink', /\b(food|drinks?|wine|beer|brew\w*|tasting|dinner|brunch|cocktails?|chef|cooking|coffee|supper|food.?drink|potluck|cookbook|happy hour)\b/i],
  ['arts & theater', /\b(theat(er|re)|exhibit\w*|gallery|art|arts|film|screening|movies?|comedy|stand.?up|improv|dance|ballet|play|museum|poetry|drag|cabaret|musical|arts.?culture|tango|salsa|bachata|swing|painting|paint|pottery|craft|crafts|nutcracker|show)\b/i],
  ['music', /\b(music|concerts?|jazz|symphon\w*|orchestra|choir|choral|recital|opera|quartet|band|dj|hip.?hop|karaoke|open mic|songwriter|bluegrass|folk|punk|rock|indie|edm|nightlife|club night|party|parties|afrobeats?|amapiano|soca|reggaeton|latin night|techno|house music|rave|messiah|nutcracker suite|carol\w*|caroling|live)\b/i],
  ['sports & outdoors', /\b(run|race|5k|10k|walk|hike|yoga|fitness|bike|cycling|skating|sports?|outdoors?|celtics|bruins|basketball|hockey|soccer|football|baseball|volleyball|vs|garden|nature|birding|skate|ride|rides|climb\w*|pickleball|tennis|ski|swim|santacon|pub crawl|wellness|health|meditation)\b/i],
  ['tech & talks', /\b(talks?|lecture|seminar|panel|workshop|conference|meetup|hackathon|ai|startup|book|reading|author|colloquium|symposium|discussion|networking|tech|games?|trivia|tournament|class|course|business|professional|science)\b/i],
];
function categoryOf(e, source, window) {
  const pick = (text) => CATEGORY_WORDS.find(([c, re]) => window.categories.includes(c) && re.test(text ?? ''))?.[0];
  return pick(e.feedCategories) ?? pick(e.title) ?? source.defaultCategory ?? pick(e.description);
}

// schema.org Event records embedded in a source's listing pages, in fetch-source's feed shape.
// A plain fetch only: pages that need a browser go to Claude through the markdown chunks instead.
async function jsonLdEvents(source, window) {
  const out = [];
  const raw = [];
  for (const url of source.urls.map((u) => expandUrl(u, window))) {
    let html;
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) continue;
      html = await res.text();
    } catch {
      continue;
    }
    for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      let data;
      try {
        data = JSON.parse(m[1].trim());
      } catch {
        continue;
      }
      raw.push(data);
      for (const ev of walk(data)) {
        const rec = fromSchema(ev, url);
        if (!rec) continue;
        // A run already on when the window opens counts from the window's first day, as in merge.mjs.
        if (rec.endDate && rec.date < window.start && rec.endDate >= window.start) rec.date = window.start;
        if (rec.date >= window.start && rec.date <= window.end) out.push(rec);
      }
    }
  }
  if (raw.length) writeFileSync(join(WORK, 'ground', source.id, 'jsonld.json'), JSON.stringify(raw, null, 2) + '\n');
  return out;
}

function* walk(node) {
  if (Array.isArray(node)) for (const n of node) yield* walk(n);
  else if (node && typeof node === 'object') {
    const types = [node['@type']].flat().filter(Boolean).map(String);
    if (types.some((t) => /Event$/.test(t))) yield node;
    else for (const k of ['@graph', 'itemListElement', 'item', 'event', 'events', 'subEvent']) if (node[k]) yield* walk(node[k]);
  }
}

function fromSchema(ev, pageUrl) {
  const start = localTime(ev.startDate);
  if (!ev.name || !start.date) return null;
  const end = localTime(ev.endDate);
  let url;
  try {
    url = ev.url ? new URL(ev.url, pageUrl).href : undefined;
  } catch {}
  const loc = [ev.location].flat()[0] ?? {};
  const addr = typeof loc.address === 'string' ? loc.address : [loc.address?.streetAddress, loc.address?.addressLocality, loc.address?.addressRegion].filter(Boolean).join(', ');
  const offer = [ev.offers].flat()[0];
  const price = offer?.price !== undefined && offer?.price !== '' ? (Number(offer.price) === 0 ? 'Free' : `$${offer.price}`) : undefined;
  return clean({
    title: text(ev.name),
    date: start.date,
    endDate: end.date && end.date > start.date ? end.date : undefined,
    startTime: start.time,
    endTime: end.date === start.date ? end.time : undefined,
    location: [text(loc.name), addr].filter(Boolean).join(', ') || undefined,
    url,
    price,
    description: text(ev.description).slice(0, 400) || undefined,
  });
}

// schema.org dates: "2026-12-05", "2026-12-05T19:30", or with an offset/Z. Offsets are converted to
// Boston time with Intl, never the machine's zone (a cloud VM runs in UTC).
function localTime(v) {
  const m = String(v ?? '').match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?/);
  if (!m) return {};
  const [, date, h, mi, zone] = m;
  if (!h) return { date };
  if (!zone) return { date, time: h === '00' && mi === '00' ? undefined : `${h}:${mi}` };
  const d = new Date(String(v));
  if (isNaN(d)) return { date };
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  const time = `${p.hour}:${p.minute}`;
  return { date: `${p.year}-${p.month}-${p.day}`, time: time === '00:00' ? undefined : time };
}

function text(s) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(quot|amp|lt|gt|nbsp|apos|#039);/g, (_, e) => ({ quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ', apos: "'", '#039': "'" })[e])
    .replace(/\s+/g, ' ')
    .trim();
}

// --- add: Claude's compact extraction format ----------------------------------------------
// One event per line on stdin, fields separated by " | " (trailing fields may be left off):
//   date[..endDate] | time[-endTime] | title | url | venue | city | category | price
// Dates: 2026-12-05 or "Dec 5"; times: 19:30, 7:30pm, 7pm, or empty. Empty city/category fall back
// to the source's only city / defaultCategory / title keywords. Lines starting with # are ignored.
//   node scripts/run.mjs add <id> < lines      appends to events/<id>.json, prints problems per line
//   node scripts/run.mjs status <id> ok|thin|broken [note]
function add(id) {
  const window = readJson(join(WORK, 'window.json'));
  const source = readJson(join(WORK, 'sources.json')).sources.find((s) => s.id === id);
  if (!source) return fail(`no source "${id}"`);
  const groundText = ['ground', 'raw'].map((d) => join(WORK, d, id)).filter(existsSync)
    .flatMap((d) => readdirSync(d).map((f) => readFileSync(join(d, f), 'utf8'))).join('\n');
  const file = join(WORK, 'events', `${id}.json`);
  mkdirSync(dirname(file), { recursive: true });
  const events = existsSync(file) ? readJson(file) : [];
  const keys = new Set(events.map((e) => `${e.title.toLowerCase()}|${e.date}|${e.city}`));
  const problems = [];
  let added = 0;
  const lines = readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  lines.forEach((line, i) => {
    const [dates = '', times = '', title = '', url = '', venue = '', city = '', category = '', price = ''] = line.split(/\s*\|\s*/);
    const bad = (why) => problems.push(`line ${i + 1} (${title || line.slice(0, 40)}): ${why}`);
    const [d1, d2] = dates.split('..').map((d) => parseDay(d, window));
    const [t1, t2] = times.split(/\s*[-–]\s*/).map(parseClock);
    if (!d1) return bad(`unreadable date "${dates}"`);
    if (!title) return bad('no title');
    if (!/^https?:\/\//.test(url)) return bad(`url must be a full link copied from the page, got "${url}"`);
    if (!groundText.includes(url.replace(/\/+$/, ''))) return bad(`url ${url} is not in the fetched page; copy it exactly`);
    let date = d1;
    if (d2 && date < window.start && d2 >= window.start) date = window.start;
    if (date < window.start || date > window.end) return; // outside the window: skip quietly
    const c = city ? window.cities.find((x) => x.toLowerCase() === city.toLowerCase()) : cityOf(venue, source, window);
    if (!c) return bad(`city "${city}" is not one of ${window.cities.join(', ')}`);
    const cat = category ? window.categories.find((x) => x.toLowerCase() === category.toLowerCase()) : categoryOf({ title }, source, window);
    if (!cat) return bad(`category "${category}" is not one of ${window.categories.join(', ')}`);
    const rec = clean({
      title, city: c, venue: venue || source.name, date,
      endDate: d2 && d2 > date ? d2 : undefined,
      startTime: t1 || undefined, endTime: t1 && t2 ? t2 : undefined,
      category: cat, url, price: price || undefined, source: source.name,
    });
    const k = `${title.toLowerCase()}|${date}|${c}`;
    if (keys.has(k)) return;
    keys.add(k);
    events.push(rec);
    added++;
  });
  writeFileSync(file, JSON.stringify(events, null, 2) + '\n');
  const notes = join(WORK, 'notes/sources', `${id}.md`);
  mkdirSync(dirname(notes), { recursive: true });
  if (!existsSync(notes) || readFileSync(notes, 'utf8').includes('Extracted by Claude'))
    writeFileSync(notes, `status: ${events.length < 3 ? 'thin' : 'ok'}\nExtracted by Claude: ${events.length} events.\n`);
  console.log(`${id}: +${added} (${events.length} total)${problems.length ? `; ${problems.length} line(s) rejected:\n- ${problems.join('\n- ')}` : ''}`);
}

// node scripts/run.mjs venues < lines   "venue | city" (or "venue | outside") → data/venues.json, then reparse.
async function addVenues() {
  const window = readJson(join(WORK, 'window.json'));
  const table = venues();
  const bad = [];
  let n = 0;
  for (const line of readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
    const parts = line.split(/\s*\|\s*/);
    const name = parts[0];
    const city = parts.at(-1);
    const c = city.toLowerCase() === 'outside' ? 'outside' : window.cities.find((x) => x.toLowerCase() === city.toLowerCase());
    if (!name || parts.length < 2 || !c) bad.push(line);
    else (table[venueKey(name)] = c), n++;
  }
  const sorted = Object.fromEntries(Object.entries(table).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(join(ROOT, 'data/venues.json'), JSON.stringify(sorted, null, 1) + '\n');
  venueTable = sorted;
  console.log(`data/venues.json: ${n} venue(s) saved${bad.length ? `; rejected (use "venue | <city> or outside"):\n- ${bad.join('\n- ')}` : ''}`);
  await reparse((s) => s.fetch !== 'page');
}

// node scripts/run.mjs triage <id> < lines   "drop 3 5 9" and "cat 12 music" for work/triage/<id>.txt.
// Every listed title is recorded in data/triage.json: dropped, recategorized, or kept as is.
async function triage(id) {
  const window = readJson(join(WORK, 'window.json'));
  const keys = readJson(join(WORK, 'triage', `${id}.map.json`));
  const decisions = keys.map(() => 'keep');
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    const [verb, ...rest] = line.trim().split(/\s+/);
    if (verb === 'drop') for (const n of rest) if (keys[+n - 1] !== undefined) decisions[+n - 1] = 'drop';
    if (verb === 'cat' && keys[+rest[0] - 1] !== undefined) {
      const cat = window.categories.find((c) => c === rest.slice(1).join(' '));
      if (cat) decisions[+rest[0] - 1] = `cat:${cat}`;
      else console.log(`unknown category "${rest.slice(1).join(' ')}" on ${rest[0]}`);
    }
  }
  const table = triageTable();
  table[id] ??= {};
  keys.forEach((k, i) => (table[id][k] = decisions[i]));
  saveSorted('data/triage.json', table);
  await reparse((s) => s.id === id);
}

let triageData;
const triageTable = () => (triageData ??= existsSync(join(ROOT, 'data/triage.json')) ? readJson(join(ROOT, 'data/triage.json')) : {});
const titleKey = (t) => t.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
function saveSorted(file, obj) {
  const sort = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sort(o[k])])) : o);
  writeFileSync(join(ROOT, file), JSON.stringify(sort(obj), null, 1) + '\n');
}

// Reparses fetched sources in place (Claude's page extractions are kept) and rewrites todo.md.
async function reparse(which) {
  const window = readJson(join(WORK, 'window.json'));
  const { sources } = readJson(join(WORK, 'sources.json'));
  const pending = new Set(latePending());
  unknownVenues.clear();
  const results = [];
  for (const s of sources.filter((x) => !pending.has(x.id))) {
    const r = await tier1(s, window, { fresh: false });
    results.push(r);
    if (which(s) && r.how !== 'claude') console.log(`${s.id}: ${r.count} events${r.note ? ` (${r.note})` : ''}`);
  }
  writeTodo(results, window);
}

function setStatus(id, status, note = '', quiet = false) {
  if (!['ok', 'thin', 'broken'].includes(status)) return fail('status must be ok, thin or broken');
  mkdirSync(join(WORK, 'notes/sources'), { recursive: true });
  writeFileSync(join(WORK, 'notes/sources', `${id}.md`), `status: ${status}\n${note}\n`);
  const file = join(WORK, 'events', `${id}.json`);
  if (!existsSync(file)) writeFileSync(file, '[]\n');
  if (!quiet) console.log(`${id}: status ${status}`);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// "2026-12-05", "Dec 5", "December 5, 2026", "12/5" → YYYY-MM-DD; a year-less date takes the window's year
// it falls in (so "Jan 2" in a Dec→Jan window is next year).
function parseDay(s, window) {
  s = (s ?? '').trim().toLowerCase().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s*/, '');
  if (!s) return undefined;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return s;
  let y, mo, d;
  if ((m = s.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?$/))) [mo, d, y] = [MONTHS.indexOf(m[1]) + 1, +m[2], m[3]];
  else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) [mo, d, y] = [+m[1], +m[2], m[3]];
  else return undefined;
  if (mo < 1 || d < 1 || d > 31) return undefined;
  const pad = (n) => String(n).padStart(2, '0');
  if (y) return `${String(y).length === 2 ? '20' + y : y}-${pad(mo)}-${pad(d)}`;
  const startYear = +window.start.slice(0, 4);
  const guess = `${startYear}-${pad(mo)}-${pad(d)}`;
  return guess < window.start ? `${startYear + 1}-${pad(mo)}-${pad(d)}` : guess;
}

function parseClock(s) {
  const m = (s ?? '').trim().toLowerCase().replace(/\./g, '').match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return undefined;
  let h = +m[1];
  if (m[3]?.startsWith('p') && h < 12) h += 12;
  if (m[3]?.startsWith('a') && h === 12) h = 0;
  return h > 23 ? undefined : `${String(h).padStart(2, '0')}:${m[2] ?? '00'}`;
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// --- gaps: chunks where the extraction used few of the page's event links -------------------
// node scripts/run.mjs gaps   → work/gaps.md, the chunks worth a second read, each with its unused links.
// node scripts/run.mjs gaps <id>   → the same for one source, printed: the extraction agent rereads its own gaps.
// A listing links each event once or more (title, image, tickets), so a low share alone is normal;
// a chunk is listed when it has at least GAP_MIN unused event-like links and used under GAP_SHARE of them.
const GAP_MIN = 6;
const GAP_SHARE = 0.4;
function gaps(only) {
  const { sources } = readJson(join(WORK, 'sources.json'));
  if (only && !sources.some((x) => x.id === only)) fail(`unknown source "${only}"`);
  const out = [];
  for (const s of sources.filter((x) => x.fetch === 'page' && (!only || x.id === only))) {
    const dir = join(WORK, 'chunks', s.id);
    const file = join(WORK, 'events', `${s.id}.json`);
    const note = existsSync(join(WORK, 'notes/sources', `${s.id}.md`)) ? readFileSync(join(WORK, 'notes/sources', `${s.id}.md`), 'utf8') : '';
    if (!existsSync(dir) || !existsSync(file) || note.startsWith('status: broken') || note.includes('Parsed by script')) continue;
    const used = new Set(readJson(file).map((e) => e.url));
    const host = new URL(s.urls[0]).hostname.replace(/^www\./, '');
    for (const f of readdirSync(dir).filter((x) => !x.startsWith('.')).sort((a, b) => parseInt(a.slice(5)) - parseInt(b.slice(5)))) {
      const text = readFileSync(join(dir, f), 'utf8');
      const links = new Map();
      for (const m of text.matchAll(/\[([^\]]{3,120})\]\((https?:\/\/[^)\s]+)\)/g)) {
        const [, label, url] = m;
        if (/facebook|instagram|twitter|x\.com|linkedin|youtube|tiktok|mailto|google\.|apple\.com|calendar\?|\/(login|account|cart|search|tags?|category|categories)\b/i.test(url)) continue;
        const u = new URL(url);
        // Event pages live on the source's own site, without query strings (those are filters and pages).
        if (u.hostname.replace(/^www\./, '') !== host || u.search || u.pathname.split('/').filter(Boolean).length < 2) continue;
        if (!links.has(url)) links.set(url, label.replace(/\s+/g, ' ').trim());
      }
      const unused = [...links].filter(([u]) => !used.has(u));
      const hit = links.size - unused.length;
      if (unused.length >= GAP_MIN && hit < links.size * GAP_SHARE) out.push({ id: s.id, chunk: `work/chunks/${s.id}/${f}`, hit, total: links.size, unused });
    }
  }
  const listing = (g) => [`## ${g.id}: ${g.chunk} (${g.hit} of ${g.total} links used)`, '', ...g.unused.slice(0, 40).map(([u, l]) => `- ${l}: ${u}`), ''];
  if (only) {
    console.log(out.length ? [`${out.length} chunk(s) of ${only} used few of their event links: reread each, and add any event in the window that was missed (already-saved events are ignored). Most unused links are not missed events.`, '', ...out.flatMap(listing)].join('\n') : `${only}: no gaps.`);
    return;
  }
  const lines = [
    '# Chunks to reread',
    '',
    out.length ? `${out.length} chunk(s) used few of their event links. Reread each and add any event that was missed.` : 'None.',
    '',
    ...out.flatMap(listing),
  ];
  writeFileSync(join(WORK, 'gaps.md'), lines.join('\n'));
  console.log(out.length ? out.map((g) => `${g.chunk}: ${g.hit}/${g.total} links used`).join('\n') + `\n${out.length} chunk(s) in work/gaps.md` : 'No gaps.');
}

// --- duplicates ----------------------------------------------------------------------------
// merge.mjs flags "possible duplicate" pairs (same day and city, overlapping titles). Pairs whose
// titles match once punctuation is gone, or where one title contains the other and the start times
// match, are merged by script. The rest go to work/dupes.txt; Claude answers with
// node scripts/run.mjs dupes <<< "same 3 8 12", saved to work/dupes.decisions (pairs by event id).
function duplicatePairs() {
  const events = new Map(readJson(join(WORK, 'events.json')).map((e) => [e.id, e]));
  const pairs = [];
  for (const f of readJson(join(WORK, 'flagged.json'))) {
    for (const r of f.reasons) {
      const id = r.match(/^possible duplicate of ([0-9a-f]+)/)?.[1];
      if (id && events.has(id) && events.has(f.id)) pairs.push([events.get(id), events.get(f.id)]);
    }
  }
  return pairs;
}
function autoSame(a, b) {
  const [ta, tb] = [titleKey(a.title).replace(/\s+/g, ''), titleKey(b.title).replace(/\s+/g, '')];
  if (ta === tb) return true;
  return (ta.includes(tb) || tb.includes(ta)) && !!a.startTime && a.startTime === b.startTime;
}
// Venues that share no distinctive word ("Seaport Common" and "Faneuil Hall") are different events.
const GENERIC = new Set(['boston', 'cambridge', 'somerville', 'brookline', 'medford', 'malden', 'center', 'centre', 'hall', 'theatre', 'theater', 'museum', 'gallery', 'church', 'library', 'house', 'room', 'street', 'square']);
function autoDifferent(a, b) {
  const words = (v) => new Set(titleKey(v ?? '').split(' ').filter((w) => w.length > 3 && !GENERIC.has(w)));
  const [va, vb] = [words(a.venue), words(b.venue)];
  return va.size > 0 && vb.size > 0 && ![...va].some((w) => vb.has(w));
}
function writeDupes() {
  const pairs = duplicatePairs().filter(([a, b]) => !autoSame(a, b) && !autoDifferent(a, b));
  const flat = (v) => String(v ?? '').replace(/\s*\|\s*/g, ' - ').replace(/\s+/g, ' ');
  const show = (e) => `${flat(e.title)} [${e.startTime ?? '-'}, ${flat(e.venue)}, ${e.sourceId}]`;
  writeFileSync(join(WORK, 'dupes.txt'), pairs.map(([a, b], i) => `${i + 1} | ${a.date} | ${show(a)} || ${show(b)}`).join('\n') + (pairs.length ? '\n' : ''));
  writeFileSync(join(WORK, 'dupes.map.json'), JSON.stringify(pairs.map(([a, b]) => [a.id, b.id])) + '\n');
  return pairs.length;
}
function dupes() {
  const map = readJson(join(WORK, 'dupes.map.json'));
  const same = [];
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    const [verb, ...rest] = line.trim().split(/\s+/);
    if (verb === 'same') for (const n of rest) if (map[+n - 1]) same.push(map[+n - 1].join(' '));
  }
  writeFileSync(join(WORK, 'dupes.decisions'), same.join('\n') + '\n');
  console.log(`${same.length} of ${map.length} pair(s) marked the same; run finish to merge them.`);
}
// Merges each duplicate pair into its more complete record, filling the other's missing fields.
function mergeDuplicates() {
  const decided = existsSync(join(WORK, 'dupes.decisions')) ? readFileSync(join(WORK, 'dupes.decisions'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')) : [];
  const auto = duplicatePairs().filter(([a, b]) => autoSame(a, b)).map(([a, b]) => [a.id, b.id]);
  const events = readJson(join(WORK, 'events.json'));
  const byId = new Map(events.map((e) => [e.id, e]));
  const gone = new Set();
  const filled = (e) => Object.values(e).filter((v) => v !== undefined && v !== '').length;
  for (const [x, y] of [...auto, ...decided]) {
    const [a, b] = [byId.get(x), byId.get(y)];
    if (!a || !b || gone.has(a.id) || gone.has(b.id)) continue;
    const [keep, drop] = filled(a) >= filled(b) ? [a, b] : [b, a];
    for (const [k, v] of Object.entries(drop)) if (keep[k] === undefined || keep[k] === '') keep[k] = v;
    gone.add(drop.id);
  }
  if (!gone.size) return;
  writeFileSync(join(WORK, 'events.json'), JSON.stringify(events.filter((e) => !gone.has(e.id)), null, 2) + '\n');
  const flagged = readJson(join(WORK, 'flagged.json')).filter((f) => !gone.has(f.id));
  writeFileSync(join(WORK, 'flagged.json'), JSON.stringify(flagged, null, 2) + '\n');
  console.log(`Merged ${gone.size} duplicate(s) (${auto.length} pairs by script, ${decided.length} decided by Claude).`);
}

// --- finish --------------------------------------------------------------------------------

// node scripts/run.mjs merge   checks and merges, then lists the duplicate pairs for Claude in work/dupes.txt.
function mergeStep() {
  checkAndMerge();
  const n = writeDupes();
  console.log(n ? `${n} possible duplicate pair(s) for Claude in work/dupes.txt` : 'No duplicate pairs need a look.');
}

function finish() {
  checkAndMerge();
  mergeDuplicates();
  const gate = node('gate.mjs');
  if (gate.status !== 0 && !flag('force')) {
    console.error('Not exported: the gate failed (pass --force to export anyway).');
    process.exit(1);
  }
  if (node('export.mjs').status !== 0) process.exit(1);
  if (flag('publish')) {
    const out = join(ROOT, 'app/data');
    for (const f of ['events.js', 'events.json', 'flagged.json', 'window.json']) cpSync(join(WORK, f), join(out, f));
    cpSync(join(WORK, 'notes'), join(out, 'notes'), { recursive: true });
    rmSync(join(out, 'ics'), { recursive: true, force: true });
    cpSync(join(WORK, 'ics'), join(out, 'ics'), { recursive: true });
    console.log(`Published to ${out}.`);
    // Everything worth keeping is now in app/data/ and data/; the fetched pages, chunks and logs
    // aren't. Keep them after a forced publish past a failed gate, or with --keep.
    if (gate.status === 0 && !flag('keep') && WORK !== ROOT && !ROOT.startsWith(WORK + '/')) {
      rmSync(WORK, { recursive: true, force: true });
      console.log(`Removed ${WORK}.`);
    }
  } else console.log(`Exported to ${WORK}/events.js (not published; pass --publish to copy to app/data).`);
}

function checkAndMerge() {
  if (!existsSync(join(WORK, 'window.json'))) {
    console.error(`No prepared run in ${WORK}; run prepare first.`);
    process.exit(1);
  }
  const pending = latePending();
  if (pending.length) fail(`Still fetching ${pending.join(', ')}: wait for \`prepare --late\` to finish (if it isn't running, start it again).`);
  const { sources } = readJson(join(WORK, 'sources.json'));
  const failed = [];
  for (const s of sources) {
    if (!existsSync(join(WORK, 'events', `${s.id}.json`))) continue;
    const r = node('check.mjs', [`events/${s.id}.json`], true);
    if (r.status !== 0) failed.push(`${s.id}: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 4).join(' | ')}`);
  }
  const missing = sources.filter((s) => !existsSync(join(WORK, 'events', `${s.id}.json`))).map((s) => s.id);
  if (failed.length) console.log(`check.mjs problems (merge drops invalid records; ungrounded ones stay):\n- ${failed.join('\n- ')}\n`);
  if (missing.length) console.log(`No events file for: ${missing.join(', ')}\n`);

  collapseClaudeRuns(sources);
  if (node('merge.mjs').status !== 0) process.exit(1);
  pruneDeadLinks();
}

// Feeds already turn a title repeated on 3+ days into one record with an endDate (fetch-source.mjs);
// this does the same for what Claude extracted (a daily "Face Painting" listed 15 times).
function collapseClaudeRuns(sources) {
  for (const s of sources) {
    const f = join(WORK, 'events', `${s.id}.json`);
    const note = join(WORK, 'notes/sources', `${s.id}.md`);
    if (!existsSync(f) || !existsSync(note) || !readFileSync(note, 'utf8').includes('Extracted by Claude')) continue;
    const events = readJson(f);
    const groups = new Map();
    for (const e of events) {
      const k = [titleKey(e.title), e.url, e.startTime ?? '', e.city].join('|');
      groups.set(k, [...(groups.get(k) ?? []), e]);
    }
    const out = [];
    for (const g of groups.values()) {
      if (g.length < 3) out.push(...g);
      else {
        const sorted = g.sort((a, b) => a.date.localeCompare(b.date));
        const last = sorted.map((e) => e.endDate ?? e.date).sort().at(-1);
        out.push({ ...sorted[0], endDate: last > sorted[0].date ? last : undefined });
      }
    }
    if (out.length < events.length) writeFileSync(f, JSON.stringify(out.map(clean).sort((a, b) => (a.date + (a.startTime ?? '')).localeCompare(b.date + (b.startTime ?? ''))), null, 2) + '\n');
  }
}

// Drops merged events whose link is gone (404, 410, or a
// host that doesn't resolve), and keeps the other flags in flagged.json for a person to look at.
function pruneDeadLinks() {
  const DEAD = /^url (returned HTTP (404|410)|unreachable \((ENOTFOUND|ECONNREFUSED|EAI_AGAIN)\))$/;
  const flagged = readJson(join(WORK, 'flagged.json'));
  const dead = new Set(flagged.filter((f) => f.reasons.some((r) => DEAD.test(r))).map((f) => f.id));
  if (!dead.size) return;
  const events = readJson(join(WORK, 'events.json'));
  writeFileSync(join(WORK, 'events.json'), JSON.stringify(events.filter((e) => !dead.has(e.id)), null, 2) + '\n');
  writeFileSync(join(WORK, 'flagged.json'), JSON.stringify(flagged.filter((f) => !dead.has(f.id)), null, 2) + '\n');
  const gone = flagged.filter((f) => dead.has(f.id));
  writeFileSync(join(WORK, 'notes/merge.md'), readFileSync(join(WORK, 'notes/merge.md'), 'utf8') + `\n## Dropped for dead links (${gone.length})\n\n${gone.map((f) => `- ${f.title} (${f.date}): ${f.url}`).join('\n')}\n`);
  console.log(`Dropped ${gone.length} event(s) with dead links.`);
}

// --- compare -------------------------------------------------------------------------------

function compare() {
  const win = readJson(join(WORK, 'window.json'));
  const prevWin = readJson(join(ROOT, 'app/data/window.json'));
  const from = win.start > prevWin.start ? win.start : prevWin.start;
  const to = win.end < prevWin.end ? win.end : prevWin.end;
  const inRange = (e) => e.date <= to && (e.endDate ?? e.date) >= from;
  const prev = readJson(join(ROOT, 'app/data/events.json')).filter(inRange);
  const { sources } = readJson(join(WORK, 'sources.json'));
  console.log(`Overlap ${from} → ${to} (this run ${win.start}→${win.end}, published ${prevWin.start}→${prevWin.end})\n`);
  console.log(`${'source'.padEnd(26)} ${'how'.padEnd(10)} ${'before'.padStart(6)} ${'now'.padStart(6)}`);
  let a = 0;
  let b = 0;
  for (const s of sources) {
    const f = join(WORK, 'events', `${s.id}.json`);
    const note = existsSync(join(WORK, 'notes/sources', `${s.id}.md`)) ? readFileSync(join(WORK, 'notes/sources', `${s.id}.md`), 'utf8') : '';
    const how = note.match(/Parsed by script \(([^)]+)\)/)?.[1] ?? (existsSync(f) ? 'claude' : 'pending');
    const now = existsSync(f) ? readJson(f).filter(inRange).length : undefined;
    const before = prev.filter((e) => e.sourceId === s.id).length;
    a += before;
    b += now ?? 0;
    console.log(`${s.id.padEnd(26)} ${how.padEnd(10)} ${String(before).padStart(6)} ${String(now ?? '-').padStart(6)}`);
  }
  console.log(`${'total'.padEnd(26)} ${''.padEnd(10)} ${String(a).padStart(6)} ${String(b).padStart(6)}`);
}

// Dispatch last: prepare awaits, and the constants above must exist first.
if (cmd === 'prepare') await prepare();
else if (cmd === 'finish') finish();
else if (cmd === 'compare') compare();
else if (cmd === 'add') add(args[1]);
else if (cmd === 'venues') await addVenues();
else if (cmd === 'gaps') gaps(args[1]?.startsWith('--') ? undefined : args[1]);
else if (cmd === 'merge') mergeStep();
else if (cmd === 'dupes') dupes();
else if (cmd === 'triage') await triage(args[1]);
else if (cmd === 'status') setStatus(args[1], args[2], args.slice(3).join(' '));
else {
  console.error('usage: node scripts/run.mjs prepare|add|status|venues|triage|gaps|merge|dupes|finish|compare [--only ids] [--publish] [--force] [--keep] [--work dir]');
  process.exit(1);
}
