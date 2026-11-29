# Changelog

All notable changes to Naventra are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/), and the project aims to follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Landing direction: 13L or 22L?
- After the parallel fix, most remaining JFK runway misses were the wrong landing
  direction, and most of those came from JFK landing two ways at once: 13L (the curving
  Canarsie approach, flown by traffic from the south and south-west) and 22L (traffic
  from the north-east). Geometry was right 43% of the time in those periods: a flight
  15 nm south-west of the field sits near 22L's centre line extended past the runway, and
  13L only counted as in use once someone was lined up with it.
- New `src/engine/directions.js`: the directions in use are read off the last 20
  minutes of touchdowns, and for each part of the sky the tracker learns which way
  flights there landed while each direction was in use (99% of those south-west of the
  field landed 13L). The parallel chooser then picks within that direction.
- Same safeguards: seeded from the replayed history (`worker/data/runway-seed.json`,
  regenerated with `scripts/seed-runways.mjs`, replacing `parallel-seed.json`), in charge
  only while ahead of geometry after 30 live calls with a real choice (`/api/health` →
  `dir`), never for a flight established on a final. The model now carries the recent
  touchdowns (`flow`) so the browser console knows what is in use. Training rows' `rwy_by`
  says which learned calls were in charge.
- Replayed in time order over 20 Oct – 28 Nov: landing direction 94.9% → 99.3%; arrival
  runway 79.9% (geometry) → 87.7% (parallels) → 91.9% (both).
- The aircraft card explains the call ("Landing 13L: JFK is landing on 13 and 22 — 98% of
  the 40 flights seen here while 13 was in use landed that way").

### Helicopters are not arrivals
- A Bell 407 shuttling between Manhattan and JFK arrived without an ADS-B emitter
  category, so it was sequenced as an arrival and graded on "13R" — 173 times from 20 Oct
  to 28 Nov, every one a miss. Rotorcraft are now also known by ICAO type
  (`isRotorcraft` in `src/engine/wake.js`): never sequenced, given a runway or graded, and
  the trainer leaves their rows out (`rotorcraft` reject reason).

### Parallel runways: 31L or 31R?
- Most of JFK's arrival-runway misses were the wrong one of two parallels (31L/31R,
  04L/04R, 22L/22R). At lock, 12–16 nm out, the engine took the nearer extended
  centreline; in north-west flow that meant 31L for nearly everything south-west of the
  field, and most of those flights landed on 31R — right 64% of the time with both in use.
- The graded landings show what separates them: height at lock (31L arrivals are held
  about 1,000 ft lower), side and distance, and the airline (Delta landed on 31L 44% of
  the time, JetBlue 3%).
- New `src/engine/parallels.js`: per set of parallels, learned counts of where flights in
  each part of the approach (side × distance × height) came down, plus each airline's
  lean beyond what its position says. The tracker learns it from every graded landing,
  starting from the graded history (`worker/data/parallel-seed.json`, regenerated with
  `scripts/seed-parallels.mjs`).
- It earns its place per direction: every lock records the learned and the geometric
  pick, and the learned one is used only while it is ahead on live landings (`/api/health`
  → `par`). A flight established on a final inside 8 nm keeps that runway.
- Replayed in time order over the last 40 days: arrival runway 79.2% → 87.0%; with 31L
  and 31R both active, 64% → 88%.
- The aircraft card explains a learned call ("Runway 31R over 31L: 91% likely from its
  position and height — learned from 2,201 landings in this direction"). Training rows
  record the geometric pick (`rwy_geo`), which call was used (`rwy_by`) and the track at
  lock (`trk`).

### Learned airspace: whose traffic is it?
- On a downwind leg past JFK, a LaGuardia arrival looks like any other inbound, so it sat
  in JFK's sequence until it turned onto LaGuardia's final. Backtested on the tracker's
  history, the part of the sky a flight is in (30° × 4 nm × 1,500 ft) tells them apart:
  92% of the flights that later landed elsewhere were in regions that almost never feed
  JFK, against 0.09% of JFK's own arrivals.
- The 24/7 tracker now learns this online from clean outcomes — per region, where the
  flights it followed through it came down — and the engine leaves a flight out of the
  sequence while it is in a region that almost never feeds the airport. Excluded flights
  are still locked and followed to touchdown, so the counts stay honest and correct
  themselves after a configuration change.
- It has to earn its switch: the exclusion is on only while fewer than 1 in 200 of the
  flights that really landed here would have been left out (scored continuously, shown in
  `/api/health`). It starts from nothing, so it switches itself on once it has seen enough.

### Only this airport's landings are graded
- Found in the data: about half of the "JFK landings" the tracker graded were really at
  Newark, LaGuardia or Teterboro. Their arrivals descend through JFK's approach airspace,
  were locked as JFK arrivals, and any touchdown in radar range counted. Runway grades were
  unaffected (their runway never matched one of JFK's); ETA and landing-order grades were
  not — on confirmed JFK landings ETA was 75% and landing order 82% all-time, not 59% / 47%.
- The engine now knows the airports around each hub (runway geometry for every airport
  within 45 nm, from OurAirports) and recognises their traffic: established on one of their
  finals, low over the field, or lifting off one of their runways. That traffic is no longer
  sequenced, counted or given a JFK runway; its detail card shows `→ LGA` and says
  "LaGuardia traffic — on final for runway 22". Both radar views draw the neighbouring
  airports, muted.
- A prediction is graded only if the flight touches down on the airport's own runways;
  anything else voids it. Training rows now carry `at_field: 1`.
- Landing order is judged the way a polled tracker can: at the last look before touchdown,
  were the flights we had ahead of it down first, and did nothing else land on that runway
  in between? The old rule ("it was #1 at the last look") called a flight wrong whenever
  the one ahead landed between two polls.
- The trainer learns ETA, trends and drift only from landings confirmed at the airport
  (58,780 of 143,341 rows dropped); the all-time ETA and landing-order counters were
  rebuilt from the confirmed landings.

### Inside adsb.lol's new free limits
- adsb.lol now meters its API (500 requests/day per IP without a key, 1,000/day with the
  free key, 7,200/day for feeders); the tracker had been making ~4,300 a day. It now polls
  New York JFK every two minutes (~720/day) with the free key (`ADSBLOL_API_KEY`, a Worker
  secret) and a daily budget guard. LAX and London Heathrow keep their Jul–Nov 2026
  history; hubs and cadence are two settings in `wrangler.toml` for when a feeder key
  allows more.
- Slower polling, same precision: touchdown time is estimated from the last airborne
  sample (not "first seen on the ground"), and locked departures are also caught on their
  takeoff roll.
- The browser console now asks adsb.fi first (a per-second rate limit, not a daily count)
  and polls every 10 s; the homepage mini-radar every 15 s, and only while it's on screen.
- Removed the public `/api/tick` endpoint — anyone could have spent the request budget.
- Copy says what's true: JFK graded 24/7; visitors still need no sign-up or key.

### Where flights come from and go — shown when it's real
- Only 4% of JFK's strips showed an origin or destination. Measured on live traffic, the
  reasons were: private/GA flights (no published routes), stale routes for reused flight
  numbers, flights to LaGuardia/Newark/Teterboro hidden by a JFK-only check, and taxiing
  departures treated as arrivals.
- A published route (adsbdb) is now shown only when it fits where the aircraft is: on the
  ground at one of its airports; climbing with its origin within reach of its altitude,
  descending with its destination within reach; at cruise inside a corridor around the
  great circle, heading the right way. What the engine already knows wins (on this field,
  on final here, seen climbing off our runway). Multi-leg routes pick the right leg.
- When no route fits, the end the track shows is still given (`→ JFK` on final, `JFK →`
  after watching it take off, `LGA →` climbing out over LaGuardia), and the detail card
  says plainly why the rest is missing. Neighbouring-airport traffic reads as such
  (`SDF → LGA`) and no longer gets a JFK runway, stand or sequence on its strip.
- Strips now show the full route (`BOS → JFK`); routes are prefetched for everything on
  the strips, nearest first. JFK 4% → ~23–28% of strips, Heathrow ~64–72%; the rest is
  mostly private/GA traffic, which has no published routes.
- The Ground tab and KPI count only this airport's surface (not aircraft parked at
  neighbouring fields), using each airport's real runway extent — Amsterdam's Polderbaan
  ends 3.8 nm out. A descending aircraft moving away from the field (an arrival on its
  downwind leg) is no longer called a departure.
- Route data is credited to its authors and only displayed — never stored in the
  tracker or the dataset, per adsbdb's terms.

### Tracker stays inside D1's free write limit
- On 2026-10-24 the tracker — now fed live data every minute — wrote 102k rows in a day
  and hit D1's free 100k/day limit (shared by the whole Cloudflare account), pausing it
  until midnight UTC. Each hub's open predictions now live in one state row (one write
  per hub per minute, at most) instead of one row per flight, which also removes an
  arrival-refresh throttle that never throttled (it compared object identity). Two
  unused `samples` indexes are dropped (migration 004). About 40k rows written/day.
- A `[Naventra] DATABASE` alert goes out at once (max one a day) if D1 refuses writes.

### Alerts: one sender per project
- Alerts now come from `Naventra Alerts <naventra-alerts@rianfernando.com>` with subjects
  `[Naventra] STATUS — detail` (ALERTS ON, DOWN, STILL DOWN, RECOVERED, DATABASE,
  STALE MODEL) — a format other projects can reuse so one inbox filter per sender works.
- Closed four Dependabot PRs that main had already superseded.

### Departure runways — read off traffic, chosen by results
- Departures were dealt round-robin across every runway arrivals weren't using (JFK 26%,
  LAX 38% correct). Three predictors now name a runway for every taxiing flight — the
  departure flow actually in use, the nearest strip, and a learned per-spot habit — and
  each airport uses whichever has the best recent record (`src/engine/departures.js`).
  Replaying 18,880 real graded departures with an honest taxi lag: JFK ~81%, Heathrow ~89%.
- Runway Allocation shows only runways traffic is using: unused runways go **IDLE** instead
  of being counted as departure runways (JFK south-west flow showed three), and the badge
  says whether the configuration came from live traffic or the wind.
- Ground traffic at other airports in range (Newark, Teterboro, Long Beach…) no longer gets
  a runway or a departure prediction, and a flight we just saw land isn't mistaken for a
  departure. Departure records refresh at most every 2.5 min; long hold-short queues are no
  longer dropped after 10 minutes.

### Seasons — the model keeps up as they change
- The weekly retrain walks the **whole** dataset (it had silently used only the newest
  20,000 rows), weights recent rows more with a half-life validated per airport, and only
  adopts a model that wins on the most recent 21 days.
- The ETA model must beat the ETA that is actually live (not the raw estimate) and now also
  learns from landings whose runway couldn't be classified.
- Day-of-year inputs are wired through training and serving but stay off until the data
  spans ~a year. The report tracks every month — accuracy, ETA bias, IFR share, wind, the
  runway used most — and flags shifts between the last two 30-day windows.
- The tracker's learned priors forget gradually (counts halve past a cap), and it reloads
  `model.json` from GitHub hourly, so a retrain goes live without a redeploy.

### Alerts & monitoring (free)
- Email alerts through Resend when live data stalls for 2 h, when it recovers, and when the
  weekly retrain stops — plus a one-time confirmation. State-change only, idempotent, and
  off until `RESEND_API_KEY` + `ALERT_TO` are set (see `worker/README.md`).
- An hourly GitHub Actions watchdog checks `/api/health` from outside and fails (GitHub
  emails the owner) if the worker is unreachable or its cron stops.
- GitHub had silently stopped running the weekly retrain and CodeQL schedules after 7 Sep;
  both re-registered. Optional `GITHUB_DISPATCH_TOKEN` lets a stale model re-run the
  retrain itself. `/api/health` now reports each hub's observed configuration and the
  model in use; `/api/dataset.jsonl` pages through the full history (`X-Next-Before`).

### Phones
- On phones the console opens on the radar (it was below three panels, ~1,100 px down),
  followed by the AI scorecard and decision feed. The radar keeps its height (a flex rule
  had collapsed it to 380 px), its controls become one swipeable toolbar and the legend a
  single row, and the header lost a row. Lighthouse mobile on /live: performance 37 → 80,
  layout shift 0.62 → 0.005.

### Live data only — nothing invented
- **Removed the simulation fallback.** The console no longer switches to synthetic traffic
  when the ADS-B feeds fail (or via a SIM button). It retries with backoff, shows
  RECONNECTING, logs the interruption, and clears the scope after 30 s rather than show
  positions that have stopped updating.
- **Removed synthetic weather.** When both METAR sources failed, a fake METAR was generated
  — and predictions locked against it were graded and banked. Now weather is a real report
  (with its observation time), the last real report marked STALE, or UNAVAILABLE. The US
  fallback derives its flight category from the reported ceiling/visibility instead of
  assuming VFR. Switching airports no longer briefly applies the previous airport's weather.
- **Removed invented numbers.** Decision "confidence" scores were a hash of the title; graded
  decisions now show their category's real verified accuracy and sample size (from the
  scorecard), and alerts show none. The ATIS information letter was made up from the clock and
  is gone. The landing page shows "—" until real stats arrive instead of animating to 0.
- **Honest labels.** The comms panel is "Controller Phraseology · GENERATED" (engine-written
  ICAO/FAA phraseology, not recorded radio). Stands are marked as engine-proposed (real gate
  assignments aren't public). Landing/Guide/Tour copy no longer mentions a simulation or
  claims every airport is tracked every minute.
- **Fewer false conflict alerts.** Unidentified TIS-B tracks ('~' hex — radar rebroadcasts
  without ADS-B identity, usually VFR or duplicates) are excluded like VFR; diverging
  simultaneous departures (≥15° apart, opening) and a departure beside an arrival on final
  for a different runway are no longer flagged as losses of separation.
- **Realistic departure rate.** ADR no longer counts every departure runway as an
  independent stream at the 60 s wake minimum (JFK showed ~144/hr); it now uses a ~90 s
  sustained interval with diminishing returns per extra runway (JFK ~50/hr).

### Reliability & monitoring
- `/api/health` reports each hub's last successful tick and returns **503 when any hub is
  stale** (>10 min), so a free uptime monitor can alert on a stalled feed.
- Header shows the feed source and data age ("LIVE · adsb.lol · 4s ago"), amber when lagging.
- Landing stats retry after 8 s on a failed fetch instead of waiting 45 s; the landing
  mini-radar clears stale blips and says "feed reconnecting".

### UI & performance
- Landing: the WebGL backdrop loads after first paint (entry JS 893 kB → 280 kB) and runs a
  lite mode on phones / low-power devices (no bloom, 1×, 30 fps). Lighthouse: desktop
  100/100/96/100, mobile performance 61 → 93.
- Console: flight strips and the AI feed have bounded default heights (they had grown to
  ~2,800 px, burying Runway Allocation, Tower Ops and METAR); the Separation Monitor keeps
  one height instead of jumping 92↔220 px; the scorecard reserves its tracker strip.
- Accessibility 90 → 100 on the console: WCAG-AA contrast for muted text, 24 px legend
  targets, a `<main>` landmark; landing footer heading order fixed.

### Dependencies & tooling
- React 19.3, lucide-react 1.61 (local GitHub icon — brand icons were removed), three 0.186,
  Vite 8.3.5, @vitejs/plugin-react 6.1, wrangler 4.151 — 0 known vulnerabilities.
- `npm test` runs every suite; new `scripts/test-integrity.mjs` (18 checks) locks in "no
  synthetic data". Python trainer deps pinned (`scripts/requirements.txt`); Node version
  pinned via `.nvmrc` + `engines` and used by CI; setup-python v7; Dependabot groups
  react + react-dom; public source maps.

### Fixed
- **24/7 tracker starved of live data (Aug–Sep 2026).** Every cron tick was failing with
  `adsb 429`, cutting graded landings from ~1,000/day to ~40/day. Causes: airplanes.live
  closed its public API to non-feeders (403), the adsb.fi call used a non-existent
  `/v2/point` path (400), and adsb.lol rate-limits Cloudflare's shared egress IPs. The
  worker now uses adsb.fi's documented `/api/v3/lat/…/lon/…/dist/…` endpoint with adsb.lol
  failover, and logs every source's status when a tick fails.

### Changed
- **Provider terms compliance.** Removed airplanes.live everywhere (worker, browser, copy).
  Worker requests to each ADS-B host are paced ≥1.1s apart (adsb.fi allows 1 req/s), a
  429 cools that host down per `Retry-After`, and all requests — including METAR, which
  aviationweather.gov asks for — carry an identifying User-Agent. The browser console no
  longer polls from background tabs.
- **Attribution & licensing.** Data & Sources now links adsb.fi (required by its terms),
  credits adsb.lol's ODbL 1.0 license, and states that the downloadable training dataset —
  an adapted database of that data — is offered under ODbL 1.0 (code stays MIT);
  `/api/dataset.jsonl` declares this via `Link: rel="license"` and `X-Data-License`.
- **Privacy page accuracy.** It claimed there was no form on the site; the Feedex feedback
  button is one, so the page now says exactly what a report carries. It also now explains
  that traffic/weather go through Naventra's relay while route lookups go direct.
- Dependencies: `npm audit fix` (nanoid, postcss), Vite 8.3, wrangler 4.138 — 0 known
  vulnerabilities in either package.

### Added
- **Feedback widget (Feedex).** The feedback launcher is injected at build time by a
  Vite plugin (`vite/feedex.js`) — only when a `pk_fdx_…` key is configured, so local
  dev never posts to the real inbox. Reads `VITE_FEEDEX_KEY` or `NEXT_PUBLIC_FEEDEX_KEY`
  (Node/build-time, sidestepping Vite's `VITE_`-only client exposure). Appearance pinned
  on the tag to match the brand (cyan `#4cc9f0`, dark, bottom-right — clear of the landing
  hero's bottom-left scroll hint). Reports carry only non-sensitive context (route +
  version/build); no accounts, so no email is attached. Tests: `npm run test:feedex`.

## [1.0.0] — 2026-07-22

First tagged release. Naventra is a live, AI-native air-traffic-control console
that works real ADS-B traffic and grades its own predictions against reality.

### Console
- Live 3D TRACON scope (three.js) with a 2D fallback, dead-reckoned motion,
  type-accurate aircraft icons, spinning helicopter rotors, pitch attitude and
  click-to-inspect.
- Deep zoom (2/5 nm) rendering real runway ribbons, threshold designators and a
  schematic terminal/apron layer.
- Resizable & collapsible panels with draggable column and comms-footer gutters;
  layouts persist per browser.
- Aircraft search (callsign / registration / type / hex).
- Tower Ops panel (movements/hr, arrival & departure rates, busiest runway).

### AI & scoring
- Deterministic expert-system decision core: runway allocation from live wind,
  arrival sequencing, separation monitoring (CPA, 150 s lookahead), gate
  assignment and VHF phraseology.
- Self-grading scorecard: predictions (arrival runway, active config, touchdown
  ETA, landing order, departure runway) are locked before the outcome and graded
  against observation. Trailing-24 h accuracy shown alongside the all-time score.
- Online learning layer: per-airport runway priors and ETA bias, updated from
  live landings only.

### Always-on backend
- Cloudflare Worker + D1 running the same engine 24/7 on a 1-minute cron across
  JFK / LAX / LHR, banking a shared model and logging every graded operation as a
  labeled training row exported at `/api/dataset.jsonl`.
- Rotating multi-source ADS-B fallback (airplanes.live → adsb.lol → adsb.fi) so a
  single source rate-limiting the worker can't starve the model.

### Weather
- Live METAR decode driving runway allocation.
- TAF-driven Weather Outlook: projects the runway configuration and a
  disruption-risk estimate for each forecast period.

### Site
- Scroll-driven 3D marketing landing page with a live mini-radar of real traffic.
- Operator's Guide, plus About / Data & Sources / Privacy pages.
- SEO: sitemap, robots, canonical, Open Graph, JSON-LD; SPA route rewrites.

### Engineering
- Shared pure engine modules imported by both browser and worker.
- Build-time airport-data generation from the OurAirports public-domain dataset.
- CI on every push: build, worker syntax check, and a multi-airport engine
  regression suite.

[1.0.0]: https://github.com/Rian-Fernando/Naventra/releases/tag/v1.0.0
