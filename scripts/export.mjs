// Wraps events.json as events.js so app/index.html can load it from file:// without a server.
// events.js is the app's download, so it is compact: no indentation, no fields the app doesn't use,
// and descriptions cut to a short teaser (the event page has the rest). events.json keeps everything.
// It also writes ics/<id>.ics, one calendar file per event: served from a real URL, iPhone and Mac
// Safari open it straight into Calendar instead of downloading a file the app made in the browser.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const DESCRIPTION_MAX = 240;
const window = JSON.parse(readFileSync('window.json', 'utf8'));
const events = JSON.parse(readFileSync('events.json', 'utf8'));
const teaser = (s) => {
  if (!s || s.length <= DESCRIPTION_MAX) return s;
  const cut = s.slice(0, DESCRIPTION_MAX);
  return cut.slice(0, cut.lastIndexOf(' ') > DESCRIPTION_MAX * 0.6 ? cut.lastIndexOf(' ') : DESCRIPTION_MAX).replace(/[\s,;:.-]+$/, '') + '…';
};
const slim = events.map(({ sourceId, ...e }) => ({ ...e, description: teaser(e.description) }));

// Calendar files. Ids can repeat (the same listing in two runs of one source): later ones get a
// suffix, and their file name goes into events.js as `ics`.
const TZ = 'America/New_York';
const VTIMEZONE = ['BEGIN:VTIMEZONE', `TZID:${TZ}`,
  'BEGIN:DAYLIGHT', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'END:STANDARD',
  'END:VTIMEZONE'];
const compact = (date, time) => date.replace(/-/g, '') + (time ? 'T' + time.replace(':', '') + '00' : '');
const addDay = (d) => new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
const plus2h = (t) => { const h = +t.slice(0, 2) + 2; return h > 23 ? '23:59' : String(h).padStart(2, '0') + t.slice(2); };
const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/[,;]/g, (c) => '\\' + c).replace(/\r?\n/g, '\\n');
// Lines over 75 octets are folded (RFC 5545), without splitting a character.
function fold(line) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += b;
  }
  return [...out, cur].join('\r\n ');
}
function icsFile(e) {
  const end = e.endTime && e.endTime > e.startTime ? e.endTime : e.startTime && plus2h(e.startTime);
  const when = e.startTime
    ? [`DTSTART;TZID=${TZ}:${compact(e.date, e.startTime)}`, `DTEND;TZID=${TZ}:${compact(e.date, end)}`]
    : [`DTSTART;VALUE=DATE:${compact(e.date)}`, `DTEND;VALUE=DATE:${compact(addDay(e.endDate || e.date))}`];
  // DTSTAMP is the event's date, not now, so a file changes only when its event does.
  const where = [e.venue, e.address, !e.address?.includes(e.city) && e.city + ', MA'].filter(Boolean).join(', ');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//boston-events//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    ...(e.startTime ? VTIMEZONE : []), 'BEGIN:VEVENT', `UID:${e.id}@boston-events`, `DTSTAMP:${compact(e.date)}T000000Z`, ...when,
    `SUMMARY:${esc(e.title)}`, `LOCATION:${esc(where)}`, `URL:${e.registerUrl || e.url}`,
    `DESCRIPTION:${esc([e.description, e.registerUrl || e.url].filter(Boolean).join('\n\n'))}`, 'END:VEVENT', 'END:VCALENDAR']
    .map(fold).join('\r\n') + '\r\n';
}
rmSync('ics', { recursive: true, force: true });
mkdirSync('ics');
const used = new Set();
events.forEach((e, i) => {
  let name = e.id;
  for (let n = 2; used.has(name); n++) name = `${e.id}-${n}`;
  used.add(name);
  if (name !== e.id) slim[i].ics = name;
  writeFileSync(`ics/${name}.ics`, icsFile(e));
});
const payload = { generatedAt: new Date().toISOString(), window, events: slim };

writeFileSync('events.js', `window.EVENTS_DATA = ${JSON.stringify(payload)};\n`);
console.log(`Wrote events.js and ${events.length} calendar files in ics/.`);
