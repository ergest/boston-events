# Proposed registry changes

## Summary

- Every city meets the minimum of 3. Boston (1083) and Cambridge (423) are strong. Medford (37) and Malden (21) are the weakest. Malden, Medford and Somerville are thin in several categories (family, tech & talks, sports & outdoors).
- Two sources are `thin`: `somerville-arts-council` (0 events, its only listing falls after the window) and `open-newbury` (1 event). Both are seasonal and low value.
- Best addition: the Cambridge Public Library LibCal feed. I confirmed it works, with 151 VEVENTs in the window (candidate notes said 2 days because the browser view was truncated). It is a free `ics` feed that adds family and talks events.
- Four other candidates are page sources with few in-window days. Of these, only Boston Landing and the Brookline town calendar are worth adding.

## Add

### 1. Cambridge Public Library Public Events
Verified ICS feed, 151 events in the window, all free. It fills Cambridge family, tech & talks and arts. The existing `cambridge-city` feed covers only some library branches, so expect overlap that the merge step will dedupe.

```json
{ "id": "cambridge-library", "name": "Cambridge Public Library Public Events", "type": "civic", "fetch": "ics", "urls": ["https://cambridgepl.libcal.com/ical_subscribe.php?src=p&cid=7052"], "cities": ["Cambridge"], "defaultCategory": "family", "notes": "LibCal feed. LOCATION is the branch name (Collins, Main, etc.); all branches are in Cambridge. Keep public programs; skip ongoing classes, ESOL, tech help appointments and anything marked cancelled or full. Pick category from CATEGORIES and the title (story times are family, author talks are tech & talks)." }
```

### 2. Boston Landing Events
Brighton venue and district calendar with concerts, a tree lighting (2 Dec) and community events. It is a fixed `page` calendar with detail links, and it adds Boston music and sports & outdoors.

```json
{ "id": "boston-landing", "name": "Boston Landing", "type": "venue", "fetch": "page", "urls": ["https://www.bostonlanding.co/calendar"], "cities": ["Boston"], "defaultCategory": "music", "notes": "List view shows date, time, title and a detail path (/calendar/<slug>); use the detail page as url. Tags: Entertainment = music, Community = family or festivals & markets. All venues are in Brighton, Boston. Events run from late October, so skip anything before the window." }
```

### 3. Town of Brookline Calendar (Non-Board Events)
Town-run public events. It lists 5 days in the window and fills Brookline's weak sports & outdoors and festivals & markets categories. It is a CivicPlus calendar with no public feed.

```json
{ "id": "brookline-town", "name": "Town of Brookline Calendar", "type": "civic", "fetch": "page", "urls": ["https://www.brooklinema.gov/calendar.aspx"], "cities": ["Brookline"], "notes": "Non-board events only. Skip meetings, hearings, closures, and recurring classes. Month-grid view: open the detail page for venue and time." }
```

### 4. Meet Boston Festivals & Annual Events
Official tourism listing of festivals and annual events (6 days in the window). It helps the Boston festivals & markets category, but items are often date ranges, so it is lower priority.

```json
{ "id": "meetboston-festivals", "name": "Meet Boston Festivals & Annual Events", "type": "aggregator", "fetch": "page", "urls": ["https://www.meetboston.com/events/festivals-and-annual-events/"], "cities": ["Boston", "Cambridge"], "defaultCategory": "festivals & markets", "notes": "Tourism listing. Keep only in-person events dated in the window, one record on the first in-window date for multi-day runs. Skip generic attraction descriptions without dates." }
```

### Not proposed
- Cambridge Day, Brookline Rec, Malden library and Malden Bridge: 0 days in the window.
- `cityofmalden.org/calendar.aspx` (12 days in the window): it is a CivicPlus calendar with no feed, and Malden is among the weakest cities, so worth a trial if you want more Malden events. Not included because the candidate step did not keep it and I could not confirm that its entries are events rather than meetings.
- Go Terriers: only 1 day in the window.

## Fix

### somerville-arts-council (thin)
The page loads but lists one event (Lantern Parade, 2026-12-17) that falls after the window. The `?ical=1` feed (WP Events Manager) returns only old events (2010–2011), with none in 2026, so it is not a usable feed. The listing is probably seasonal and fills in later. I propose keeping it but noting this, and removing it if it stays empty next run.

```json
{ "id": "somerville-arts-council", "name": "Somerville Arts Council", "type": "civic", "fetch": "page", "urls": ["https://somervilleartscouncil.org/events/"], "cities": ["Somerville"], "defaultCategory": "arts & theater", "notes": "Thin: often lists only 1 upcoming event. The ?ical=1 feed only returns 2010-2011 events, so it is not usable. Use the category links (Music and so on) to pick the category. Skip grant announcements and calls for artists." }
```

## Remove

- `open-newbury`: seasonal program page; only one in-window item (Holiday Stroll, 2026-12-06), and it has no event page of its own. `boston-gov` and the aggregators already cover it.
