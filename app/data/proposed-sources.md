# Proposed registry changes

## Summary

- Every city meets `minEventsPerCity` (3): Boston 1016, Cambridge 347, Brookline 130, Somerville 121, Medford 28, Malden 16. The weakest areas are Medford and Malden (all categories thin), plus sports & outdoors (Brookline 0, Malden 0, Cambridge 4) and family in Medford (0).
- The main finding is truncation. Tribe Events ICS feeds return only 30 events per request, so `cambridge-tourism` covered only Nov 21–25 and the CACHE in Medford feed covers only Nov 21–Dec 1. Adding `tribe-bar-date` URLs fixes both (I tested them).
- Three civic page sources only saw a few days of the window because they paginate (`somerville-city`, `boston-gov`). `?page=N` works for both.
- Add 4 new sources: CACHE in Medford (ICS), Granite Ave Beer Hall (Medford), Boston Landing (Brighton) and GBH Events (Brighton). No removals.

## Add

1. **CACHE in Medford** fills Medford (arts, music, family, workshops) and has a real iCal feed. A single feed URL returns only 30 events, so the URLs step through the window with `tribe-bar-date`. I tested each and they overlap, so dedupe is needed. All locations are in Medford.

```json
{ "id": "cache-medford", "name": "CACHE in Medford", "type": "venue", "fetch": "ics", "urls": ["https://www.cacheinmedford.org/event-calendar/list/?ical=1", "https://www.cacheinmedford.org/event-calendar/list/?ical=1&tribe-bar-date=2026-12-02", "https://www.cacheinmedford.org/event-calendar/list/?ical=1&tribe-bar-date=2026-12-09", "https://www.cacheinmedford.org/event-calendar/list/?ical=1&tribe-bar-date=2026-12-16"], "cities": ["Medford"], "defaultCategory": "arts & theater", "notes": "Medford arts and culture calendar (Arts Collaborative Medford, Deep Cuts Brewery, Medford Public Library, Great American Beer Hall, Harris Park). Feed returns 30 events per request, so the URLs start at different dates and overlap; keep each event once. Skip Zoom/online programs and kids' classes that are drop-off enrolment only; keep concerts, shows, markets, family and library programs. Category from title: music for concerts, family for kids' programs." }
```

2. **Granite Ave Beer Hall (GABH), Medford.** It fills Medford music, sports watch parties and community nights, with 8+ days in the window and a server-rendered list with per-event pages.

```json
{ "id": "gabh-medford", "name": "Granite Ave Beer Hall (Medford)", "type": "venue", "fetch": "page", "urls": ["https://gabhall.com/whats-on"], "cities": ["Medford"], "defaultCategory": "music", "notes": "Medford beer hall (142 Mystic Ave). Each event links to its own page (gabhall.com/events/...). Calendar tags: Entertainment = music, Community = festivals & markets, Sports = sports & outdoors (watch parties for Celtics/Bruins/Patriots games), Special events = pick by title. Skip private events and 'Paint Nite' style ticketed classes. Times are shown as '6 PM' or '11 AM–5 PM'; omit when 'Time to be announced'." }
```

3. **Boston Landing (Brighton).** It adds Roadrunner concerts, the holiday tree lighting and sports/wellness events, with 5+ days in the window. It renders with the headless browser, which page.mjs handles. Detail pages are at /calendar/<slug>.

```json
{ "id": "boston-landing", "name": "Boston Landing", "type": "venue", "fetch": "page", "urls": ["https://www.bostonlanding.co/calendar"], "cities": ["Boston"], "defaultCategory": "music", "notes": "Brighton district calendar with a 'View All' list below the month grid; each event has a detail page. Roadrunner shows are music; Community/Shopping items such as tree lighting go under festivals & markets; Sports & Wellness under sports & outdoors; Food & Drink under food & drink. The page has pagination ('Next'); only events dated 2026-11-21 to 2026-12-21 matter." }
```

4. **GBH Events (Brighton).** It adds in-person talks, storytelling and music recordings at GBH Studios (One Guest St, Boston), with 7 days in the window. It is a server-rendered list with a page per event.

```json
{ "id": "gbh-events", "name": "GBH Events", "type": "venue", "fetch": "page", "urls": ["https://www.wgbh.org/events"], "cities": ["Boston"], "defaultCategory": "tech & talks", "notes": "GBH Studios, One Guest St, Brighton (Boston). Each card is tagged 'In Person' or virtual; skip virtual events (such as the online book club). Author conversations and storytelling = tech & talks (use arts & theater for storytelling/performance); music recordings = music." }
```

Not proposed:
- Cambridge Calendar (cambridgecalendar.com) lists only one day and then "637 more on the full calendar". No feed or page parameter exposes later days, and the sitemap has only opaque event hashes. Skip.
- Malden's city calendar ICS (`cityofmalden.org/common/modules/iCalendar/...`) holds board and council meetings (Food Policy Council and similar), so it adds nothing.
- MTLC (mtlc.co) points to a Luma calendar. Its events are mostly tech networking, and Luma is already covered.

## Fix

**cambridge-tourism**: the ICS feed returns only 30 events per request, so the run saw only Nov 21–25. Adding `tribe-bar-date` URLs (tested: each reaches 3–4 days further) covers the whole window. Also, the `/events/list/?ical=1` form honours the date parameter, while `/events/?ical=1` ignores it. The overlap is intended.

```json
{ "id": "cambridge-tourism", "name": "Cambridge Office for Tourism", "type": "civic", "fetch": "ics", "urls": ["https://cambridgeusa.org/events/?ical=1", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-11-25", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-11-29", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-03", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-06", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-09", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-12", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-15", "https://cambridgeusa.org/events/list/?ical=1&tribe-bar-date=2026-12-18"], "cities": ["Cambridge"], "defaultCategory": "arts & theater", "notes": "Tourism events feed (Harvard Sq, Central Sq, Kendall and so on). Each URL returns at most 30 events starting from its date, so the URLs overlap; keep each event once. Exhibitions repeat daily and are also carried in older entries: one record on the first in-window date with the full run in the description. Skip events already in the harvard or mit feeds if duplicated." }
```

**somerville-city**: the listing is paginated (about 20 items per page, in date order) and the run saw only Nov 23–24. `?page=0` to `?page=7` runs through Dec 22 (tested). Most items are Council on Aging classes and meetings, so expect few new qualifying events, but this lifts Somerville's coverage of the rest of the window.

```json
{ "id": "somerville-city", "name": "City of Somerville events", "type": "civic", "fetch": "page", "urls": ["https://www.somervillema.gov/events", "https://www.somervillema.gov/events?page=1", "https://www.somervillema.gov/events?page=2", "https://www.somervillema.gov/events?page=3", "https://www.somervillema.gov/events?page=4", "https://www.somervillema.gov/events?page=5", "https://www.somervillema.gov/events?page=6", "https://www.somervillema.gov/events?page=7"], "cities": ["Somerville"], "notes": "Skip board/commission meetings and hearings, virtual classes, and recurring Council on Aging classes unless they fit a category. Listing is date-ordered across pages; pages 0-7 cover Nov 23 to Dec 22. Event URLs contain the date (/events/2026/12/10/...)." }
```

**boston-gov**: the run saw only Nov 23–Dec 2 from page 0. Page 1 starts Dec 2 and page 2 covers Dec 15–21 (page 3 is already January). Adding them picks up the rest of the window, including the Dec 3 Boston Common tree lighting detail.

```json
{ "id": "boston-gov", "name": "City of Boston events", "type": "civic", "fetch": "page", "urls": ["https://www.boston.gov/events", "https://www.boston.gov/events?page=1", "https://www.boston.gov/events?page=2"], "cities": ["Boston"], "notes": "Pages 0-2 cover Nov 23 to Dec 21; page 3 onward is 2027. Skip zoning/abutter hearings, virtual sessions, office hours, and cancelled items." }
```

**open-newbury** (status thin): no better source found. The page lists a single in-window item (Holiday Stroll, Dec 6). I would keep it, since it is a real public event and cheap to fetch, and drop it only if run time matters.

**artsboston** (6 events): the page lists only Nov 21 events under a JavaScript "Load More" button, and I found no feed or date parameter. No fix proposed; this is low value because Boston is well over target.

## Remove

None. Every `ok` source produced events, and the one thin source (`open-newbury`) is kept above.
