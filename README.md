# Greater Boston Events

Collects the next 30 days of events in Boston and nearby cities, and a small static app to browse them, register, and add them to your calendar.

**Live demo:** https://ergest.github.io/boston-events/ (a snapshot from one run; it is not updated automatically)

![The events app: a day strip, filter chips and an agenda list](docs/screenshot.png)

Scripts do the fetching, parsing, checking, merging and deduping. Claude (the `collect-events` skill in `.claude/skills/`) does only what a script can't: read listing pages that have no machine-readable data, place new venues, triage new feed titles, reread pages where events were likely missed, and decide unclear duplicates. Every URL, date and time Claude saves has to appear in the fetched page.

The app is a single HTML file with no build step. Open `app/index.html` locally, or serve the repository with GitHub Pages.

## How it works

```mermaid
flowchart LR
  S[(sources.json)] --> P[prepare<br/>fetch + parse]
  S --> L[prepare --late<br/>Eventbrite, in background]
  P --> C{{Claude<br/>venues · triage · extract pages + gaps}}
  C --> M[merge<br/>check · dedupe · dead links]
  L --> M
  M --> D{{Claude<br/>unclear duplicates}}
  D --> F[finish<br/>gate · export]
  F --> A[(app/data)]
```

Square boxes are scripts (`node scripts/run.mjs <step>`); hexagons are Claude.

| Step | Who | What it does |
|---|---|---|
| `prepare` | script | Fetches every source but Eventbrite into `work/` (about a minute). Feeds, Do617 and JSON-LD pages become events directly; the rest are split into chunks listed in `work/todo.md`. |
| `prepare --late` | script | Fetches Eventbrite (about one request a second, ~5 min; slower if it answers 429) in the background while Claude works; `merge` waits for it. |
| `venues`, `triage`, `add` | Claude | Places new venues, drops off-topic feed titles, and extracts events from page chunks (Haiku subagents; Sonnet for `heavy` sources). |
| `gaps <id>` | script, then Claude | Lists a source's chunks whose event links were mostly unused; the subagent that extracted the source rereads them for missed events. |
| `merge` | script | Checks every record against the fetched page, merges, drops dead links, and lists unclear duplicate pairs. |
| `dupes` | Claude | Decides which of those pairs are the same event (itself for up to 25 pairs, a Sonnet subagent beyond that). |
| `finish --publish` | script | Runs the gate, exports to `app/data/`, then deletes `work/`. |

Venue and triage answers are saved in `data/venues.json` and `data/triage.json`, so each venue or feed title is asked about only once. Each run replaces the previous data.

## Run it

In Claude Code, from the repository root, ask to refresh the events (or run `/collect-events`). The skill runs every step above, then commits `app/data/`, `data/venues.json` and `data/triage.json`. It works the same locally and in a Claude cloud session. `prepare` takes about a minute and `prepare --late` about 5 more in the background; the rest depends on how many page sources need extracting.

The script steps also run on their own, for example to test one source before a full run:

```sh
node scripts/run.mjs prepare --only mit,ica   # fetch and parse just these (keeps the rest of work/)
node scripts/run.mjs prepare --reparse        # redo the parsing on what was already fetched
node scripts/run.mjs compare                  # per-source counts against app/data
node scripts/run.mjs finish                   # export to work/ without publishing
node scripts/run.mjs finish --publish --keep  # publish, but keep work/ (removed by default on success)
open app/index.html
```

Requires Node and Brave, Chrome or Chromium (or `BROWSER=/path/to/binary`), for pages that need JavaScript: `scripts/page.mjs` fetches with `curl` first and renders the page headlessly only when `curl` is blocked or gets a JavaScript shell.

`finish` runs `scripts/gate.mjs`, which refuses to publish if over 10% of the registry's sources never ran or the merged event count fell under 70% of the last published run, so `app/data` keeps the last good data. It also warns, in `app/data/notes/gate.md`, about any source that had 20+ events last run and now has under half (a blocked or restructured site). A `dostuff` or `eventbrite` day page whose listing data can't be parsed (the site changed its markup) is recorded in `work/raw/<id>/FETCH_ERROR.txt`, so the source shows up as broken instead of empty.

After a publish that passed the gate, `finish` deletes `work/` (the fetched pages, chunks and logs): everything worth keeping is in `app/data/` and `data/` by then. `work/` stays when the gate failed (even with `--force`, so you can see why) or with `--keep`. `gaps` and `compare` need `work/`, so run them before publishing.

To add new or fixed sources to the current data without a full run, prepare and extract just those in a separate work dir, then append their events (each replaces that source's old events; the rest stays as it is):

```sh
node scripts/run.mjs prepare --only assembly-row,malden-events --work /tmp/extra
# extract their chunks with node scripts/run.mjs add <id> --work /tmp/extra, as in the skill
node scripts/add-sources.mjs /tmp/extra
```

## Configure

- `data/config.json`: cities, `daysAhead` (30; the script defaults to 14 if unset), categories, and `minEventsPerCity` (the per-city target shown in `notes/coverage.md`).
- `data/sources.json`: one entry per source.

  ```json
  { "id": "ica", "name": "Institute of Contemporary Art", "type": "venue", "fetch": "page",
    "urls": ["https://www.icaboston.org/events/"], "cities": ["Boston"],
    "defaultCategory": "arts & theater", "notes": "optional instructions for Claude when extracting this source" }
  ```

  `type` is one of aggregator, civic, university or venue (descriptive only). `fetch` is one of: `ics`, a calendar feed parsed by script; `dostuff` or `eventbrite`, day listings parsed by script (with `days: [first, last]` offsets to split a site into slices); or `page`, listing page(s) fetched as markdown by `page.mjs`. A `page` with enough JSON-LD events is parsed by script; otherwise Claude extracts it. Prefer a feed when a site has one: many calendars that look JavaScript-only (Trumba, LibCal, Localist) publish an ICS link. Big feeds can add an `exclude` rule (`requireLocation`, `categories`, `titles`) that drops noise before triage. A feed event repeated on 3+ days (an exhibition) becomes one record with an `endDate`. URLs can carry the run's dates, e.g. `?start={start:YYYYMMDD}` or `{start+7:YYYY-MM-DD}` (also `end`), for calendars that take a date range. A `page` source with long descriptions can set `trimParagraphs` (e.g. 150) to keep only that many characters of text per listing item. A big `page` source can set `"heavy": true` to be extracted by a Sonnet subagent instead of Haiku: in a trial, Haiku wrote one 10-event part per chunk on The Boston Calendar and kept 68 events to Sonnet 5.5's 94.

## License

MIT; see [LICENSE](LICENSE). Event listings in `app/data/` belong to their original publishers; each event links back to its source.
