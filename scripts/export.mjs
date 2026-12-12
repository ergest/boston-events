// Wraps events.json as events.js so app/index.html can load it from file:// without a server.
// events.js is the app's download, so it is compact: no indentation, no fields the app doesn't use,
// and descriptions cut to a short teaser (the event page has the rest). events.json keeps everything.
import { readFileSync, writeFileSync } from 'node:fs';

const DESCRIPTION_MAX = 240;
const window = JSON.parse(readFileSync('window.json', 'utf8'));
const events = JSON.parse(readFileSync('events.json', 'utf8'));
const teaser = (s) => {
  if (!s || s.length <= DESCRIPTION_MAX) return s;
  const cut = s.slice(0, DESCRIPTION_MAX);
  return cut.slice(0, cut.lastIndexOf(' ') > DESCRIPTION_MAX * 0.6 ? cut.lastIndexOf(' ') : DESCRIPTION_MAX).replace(/[\s,;:.-]+$/, '') + '…';
};
const slim = events.map(({ sourceId, ...e }) => ({ ...e, description: teaser(e.description) }));
const payload = { generatedAt: new Date().toISOString(), window, events: slim };

writeFileSync('events.js', `window.EVENTS_DATA = ${JSON.stringify(payload)};\n`);
console.log(`Wrote events.js with ${events.length} events.`);
