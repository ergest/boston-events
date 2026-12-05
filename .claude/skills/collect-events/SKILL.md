---
name: collect-events
description: Collect the next 30 days of Greater Boston events into app/data (the events app's data). Use when asked to run, refresh or update the events, or when started as the scheduled events job. Works the same locally and in a Claude cloud session.
---

# Collect events

Scripts do all fetching, parsing, checking, merging and deduping. Claude only does what a script
can't: read listing pages that have no machine-readable data, judge new feed titles and venues,
reread pages where events were likely missed, and decide unclear duplicates. Every answer is one
short line. Keep your own reasoning and output minimal. Run every command from the repository
root. Steps 2–4 don't depend on each other: start the subagents for step 4, then do 2 and 3 while
they run.

## 1. Prepare (script, ~7–11 min)

```sh
node scripts/run.mjs prepare
```

It fetches every source in `data/sources.json` into `work/`, turns calendar feeds, Do617, Eventbrite
and pages with JSON-LD into events, applies the saved venue and triage decisions, and writes
`work/todo.md`: page sources to extract, new feed titles to triage, new venues to place. It takes
longer than a foreground command may run, so start it in the background and wait for its
completion notice; never start a second copy while it runs. Don't read `work/logs/` unless it fails.

## 2. Place new venues (you)

If `work/todo.md` lists venues, read `work/venues-todo.txt` (venue | area on the listing | events |
an event title) and answer with one command. A venue in none of the window's cities (Worcester,
Salem, Woburn, Providence…) is `outside`; so is a line that isn't a place (a show title). Leave out
lines you can't place with confidence (they default to Boston). Answers are saved to
`data/venues.json`, so a venue is asked about only once.

```sh
node scripts/run.mjs venues <<'EOF'
DCU Center | outside
Pazza on Porter | Somerville
EOF
```

## 3. Triage new feed titles (you)

For each feed under "Feeds to triage" in `work/todo.md`, read `work/triage/<id>.txt` (n | date |
title | category | venue) and the source's `notes` in `work/sources.json`. Drop what the notes
exclude: talks for specialists (research seminars, dissertation defenses, colloquia), office hours,
internal staff, student or course events, religious services, meetings, services such as tutoring
or distribution days. Keep anything a member of the public would go to. Fix a category only when
it is clearly wrong. Unlisted lines are kept; answers are saved to `data/triage.json` by title.

```sh
node scripts/run.mjs triage <id> <<'EOF'
drop 3 5 9 14
cat 7 music
EOF
```

## 4. Extract the page sources in `work/todo.md` (subagents)

Give the sources marked `(heavy)` to one subagent with `model: "sonnet"`; split the rest into 3
groups of similar total chunk count, each to a subagent with `model: "haiku"`. Run them all in
parallel. Give each one this task, with its source ids filled in:

> Work from the repository root. Your sources: <ids>. Read `work/sources.json` for each source's entry
> (`cities`, `defaultCategory`, `notes`; follow its notes) and `work/window.json` for the dates.
> For each chunk file listed for it in `work/todo.md`, read the chunk, then save its events with
> one command, before reading the next chunk:
>
> ```sh
> node scripts/run.mjs add <id> <<'EOF'
> 2026-12-05 | 7:30pm | Title exactly as listed | https://full.link/from/the/page | Venue | City | category
> Dec 6..Jan 10 | | An exhibition running over a range | https://… | Venue
> EOF
> ```
>
> Fields: `date[..endDate] | time[-endTime] | title | url | venue | city | category | price`.
> A `|` inside a title becomes ` - `.
> Leave trailing fields off when the page doesn't say or the source's defaults fit (city defaults to
> the source's city, category to its defaultCategory or a guess from the title). City must be one of
> the window's cities; category one of its categories. Copy the url character for character from
> the chunk: never build one. Save every event in the window, not a selection: a long listing means
> many lines. Skip events outside the window or cities, and things that aren't public events
> (meetings, hearings, notices, signup forms, permanent collection galleries). A run (exhibition,
> festival) is one line with a date range. The command prints any rejected lines with the reason:
> fix and resend only those. If a source's chunks have no events or the page is broken/blocked, run
> `node scripts/run.mjs status <id> broken "<one-line reason>"` (or `thin`).
> Reply with only one line per source: `<id>: <count> events` or `<id>: broken (<reason>)`.

If you can't start subagents, do the same yourself, one source at a time.

## 5. Reread likely gaps (subagent, after step 4)

```sh
node scripts/run.mjs gaps
```

It lists in `work/gaps.md` the chunks whose event links were mostly unused, with those links. If
there are any, give the whole list to one subagent with `model: "sonnet"`:

> Work from the repository root. For each chunk in `work/gaps.md`, read the chunk and the unused
> links listed under it, and save any event in the window that was missed, with
> `node scripts/run.mjs add <id>` in the format shown in `.claude/skills/collect-events/SKILL.md`
> step 4 (already-saved events are ignored, so repeats are harmless). Many unused links are not
> missed events (outside the window, galleries, ticket links, navigation): skip those.
> Reply with one line per source: `<id>: +<added>`.

## 6. Merge and decide duplicates (script, then subagent)

```sh
node scripts/run.mjs merge
```

It checks every source, merges, drops dead links, merges obvious duplicates and writes the unclear
pairs to `work/dupes.txt` (n | date | event A || event B, each with time, venue and source). If
there are any, give them to one subagent with `model: "sonnet"`:

> Work from the repository root. Read `work/dupes.txt`. Each line is two listings on the same day.
> They are the same when they describe one event (the same show, market or exhibition at the same
> place), even if titles differ in wording or dates in the title, or times differ slightly. They are
> different when the venue, the act, or the kind of event differs. Answer with one command listing
> only the numbers that are the same: `node scripts/run.mjs dupes <<< "same 2 5 9"` (or
> `"same"` if none). Reply with one line: `<n> same of <total>`.

## 7. Finish (script)

```sh
node scripts/run.mjs finish --publish
```

It merges again, applies the duplicate decisions, runs the gate (which refuses to publish if many
sources failed or the event count fell below 70% of the last run), copies the result to
`app/data/`, and then deletes `work/`, so take any numbers for the report from its output first. If the gate fails, don't pass `--force`: report `work/notes/gate.md` and stop.

## 8. Commit

Commit `app/data/`, `data/venues.json` and `data/triage.json` with the message
`Update events <window start>–<window end>` and push. In a cloud session, push to the session's
branch and open a pull request into `main`. Report in at most five lines: total events, sources
parsed by script vs. by Claude, events added by the gap reread, duplicates merged, broken sources
and gate warnings.
