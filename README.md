# Naventra — AI Air Traffic Command

An AI-native air traffic control console that works **real, live air traffic** — and
**grades its own AI against reality, 24/7.** It ingests live ADS-B transponder returns
around 15 of the world's busiest airports, pulls live weather, and runs an autonomous ATC
decision core that does the controller's job — then locks each prediction and measures it
against what actually happened.

[![CI](https://github.com/Rian-Fernando/Naventra/actions/workflows/ci.yml/badge.svg)](https://github.com/Rian-Fernando/Naventra/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Rian-Fernando/Naventra/actions/workflows/codeql.yml/badge.svg)](https://github.com/Rian-Fernando/Naventra/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cost: $0](https://img.shields.io/badge/cost-%240-3ddc97)](#data-sources-all-free)
[![Live](https://img.shields.io/badge/live-naventra.rianfernando.com-4cc9f0)](https://naventra.rianfernando.com/live)

**▶ Live: [naventra.rianfernando.com](https://naventra.rianfernando.com)** · [Live console](https://naventra.rianfernando.com/live) · [Operator's Guide](https://naventra.rianfernando.com/guide)

<!-- Tip: drop a short screen-capture GIF of the live radar at docs/demo.gif and
     swap the image below to ![Naventra](docs/demo.gif) — a moving hero is the
     single biggest driver of stars for a project like this. -->
![Naventra](public/og.png)

## Why it's different

Most "AI" demos never check themselves. Naventra does: when an inbound flight commits to
final, the engine **locks** its plan — arrival runway, touchdown ETA, landing order, active
configuration — and when the flight lands, ground truth is derived purely from the observed
track and every locked item is graded ✓/✗. The all-time and trailing-24h accuracy is shown
live, per category, with a rolling log. **It's an AI that publishes its own report card.**

Kept honest: the console runs on live data only — no simulated traffic, no invented weather,
no made-up confidence scores; go-arounds void their predictions, and so do flights that turn
out to be landing at a neighbouring airport (LaGuardia, Newark); unclassifiable landings
are discarded rather than guessed; conflict advisories aren't graded — a controller resolving
a predicted conflict is not a miss.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Free · keyless sources"]
    A["ADS-B<br/>adsb.lol · adsb.fi"]
    W["Weather<br/>NOAA/NWS METAR · TAF"]
    O[("OurAirports<br/>public domain")]
  end
  subgraph Browser["Browser · React + three.js"]
    E["Decision engine<br/>allocation · sequencing · CPA"]
    S["Self-grading scorecard"]
    R["3D / 2D radar"]
  end
  subgraph Cloud["Always-on · Cloudflare"]
    K["Worker · 1-min cron"]
    D[("D1 database<br/>model + training rows")]
  end
  A --> E
  W --> E
  O -. build time .-> E
  E --> S --> R
  A --> K --> D
  D -->|"global scorecard + model"| S
  D -->|"/api/dataset.jsonl"| ML["Offline ML training"]
```

The entire decision engine runs client-side. The Cloudflare Worker is an optional backend
that runs the **same** engine 24/7 so the score keeps improving with no browser open.

## What the console does

- **Runway configuration** — head/crosswind for every runway end from the live METAR, then
  overridden by what traffic shows: aircraft on final set the arrival runways, climb-outs the
  departure runways, and runways nobody is using go IDLE. Flags crosswind advisories.
- **Departure runways** — every taxiing flight gets a planned runway from three competing
  predictors (the departure flow in use, the nearest strip, a learned per-spot habit); each
  airport uses whichever has the best recent graded record.
- **Weather Outlook** — pulls the live **TAF** and projects when the wind will flip the runways,
  plus a transparent disruption-risk estimate per forecast period.
- **Arrival sequencing** — classifies each track by phase (enroute → arrival → approach → final
  → ground), orders arrivals by ETA and distributes them across active parallel runways. Which
  way a flight lands when the airport lands two ways at once (JFK: 13L from the south-west,
  22L from the north-east) and which of two parallels it gets (31L or 31R) are learned from
  graded landings — the directions in use from recent touchdowns; position, height and airline
  at lock — and used only where they beat geometry on live landings. Helicopters (known by
  type, not just emitter category) are never sequenced.
- **Separation monitoring** — pairwise closest-point-of-approach with a 150 s lookahead against
  3 nm / 1,000 ft minima; VFR, rotorcraft and slow low-level traffic excluded like real STCA.
- **Emergency detection** — squawk 7500 / 7600 / 7700 and ADS-B emergency flags surface as
  priority alerts on the scope and strips.
- **Ground logistics** — arrivals get a real terminal + stand from the airport's gate layout.
- **Radio comms** — decisions voiced as realistic VHF phraseology on the facility's real
  frequencies, with airline telephony ("Speedbird", "Cathay", …) and pilot readbacks.
- **The scope** — a 3D TRACON view (drag to orbit, scroll to zoom, true-altitude stems, history
  trails) with a 2D top-down toggle; deep zoom (2–5 nm) draws real runways, thresholds and a
  schematic terminal layout. On a phone the console opens on the radar, with a swipeable
  control bar.

## Always-on learning & the open dataset

A companion Cloudflare Worker (`worker/`) runs the engine every two minutes against JFK (it also
covered LAX and London Heathrow, Jul–Nov 2026), grading real landings and departures and banking
the learned model into a free **D1** database. The cadence fits adsb.lol's free API key (1,000
requests a day); with a feeder key it goes back to every minute at all three hubs. Set
`VITE_TRACKER_URL` and the frontend shows one continuously-improving global score; unset, it
runs fully client-side with per-browser learning.

Every graded operation is logged as a **labeled training row** — ~25 factors captured at lock
time (approach geometry, aircraft type + wake category, live wind components, ceiling, flight
category, time of day, runway config, traffic density, sequence) plus the observed outcome —
and exported as JSONL from `/api/dataset.jsonl` (paged through the full history). That turns
the tracker into a growing dataset you can train a full ML model on offline (free, keyless) and
serve back as pure-JS inference.

A weekly GitHub Action retrains on **every** row with recency weighting, adopts a model only if
it beats what's live on the most recent three weeks, and reports month-by-month trends so
seasonal drift is visible ([`docs/model-report.md`](docs/model-report.md),
[`docs/model-methodology.md`](docs/model-methodology.md)). The worker reloads the new model from
GitHub within the hour and emails (free, via Resend) if live data stalls or the retrain stops;
an hourly GitHub watchdog covers the worker itself. See [`worker/README.md`](worker/README.md)
for the schema, alerts setup, deploy steps and a training recipe.

## Data sources (all free)

| Feed | Source | Notes |
|---|---|---|
| Live traffic — console | [adsb.fi](https://adsb.fi), then [adsb.lol](https://adsb.lol) | adsb.fi: 1 req/s, personal non-commercial use. Both via the `/proxy` relay (neither sends CORS headers); no key needed in the browser |
| Live traffic — tracker | [adsb.lol](https://adsb.lol) | free API key (1,000 requests/day, a Worker secret); data under ODbL 1.0 |
| Weather | [NOAA / NWS](https://aviationweather.gov) METAR + TAF | real observations & forecasts |
| Flight routes | [adsbdb.com](https://adsbdb.com) | callsign → origin/destination, shown only when it fits the aircraft's position (flight numbers get reused); displayed live, never stored — route data © David Taylor & Jim Mason |
| Airports & runways | [OurAirports](https://ourairports.com/data/) | public domain, generated at build time |

**Live data only.** If every live source is unreachable the console says so (RECONNECTING),
retries with backoff and clears the scope after 30 s — it never substitutes simulated traffic,
and if no real METAR is available the weather panel says UNAVAILABLE rather than inventing one.
The controller phraseology panel is clearly labelled as generated by the engine (it is not
recorded radio). `npm test` includes a data-integrity suite that fails the build if a synthetic
fallback is ever reintroduced. See [`NOTICE.md`](NOTICE.md) for full attribution.

## Airports

JFK · LAX · ATL · ORD · SFO · SEA · DFW · LHR · CDG · FRA · AMS · HND · HKG · SYD · DXB —
each with real runway lengths/headings, ILS coverage, tower/ground/approach/ATIS frequencies,
field elevation, terminals and gates.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
```

The Vite dev server proxies the non-CORS APIs (see `vite.config.js`). Deploy config for
**Vercel** (`vercel.json`) and **Netlify** (`netlify.toml`) is preconfigured — `npm run build`
and deploy as-is. Regenerate airport data with `node scripts/gen-airports.mjs`.

### Feedback widget (Feedex)

The [Feedex](https://feedex.rianfernando.com) feedback launcher is injected at build time
by a Vite plugin (`vite/feedex.js`) — **only when a publishable key is set**, so local dev
never posts into the real inbox. Set `VITE_FEEDEX_KEY` (or `NEXT_PUBLIC_FEEDEX_KEY`, which
Vercel uses — see the env-var note in `.env.example`) to a `pk_fdx_…` key. Appearance is
pinned on the tag to match the brand (cyan accent, dark, bottom-right). A report carries
only **non-sensitive context** — the current route and the app version/build — never live
traffic, aircraft, user content or keys; Naventra has no accounts, so no email is attached.
Tests: `npm run test:feedex`.

## Project structure

```
src/
  data/airports.js       generated airport DB (runways, freqs, gates, carriers)
  lib/                   geo/CPA math, ADS-B ingestion, weather, TAF forecast (sim.js: tests only)
  engine/                pure decision core, grading, learning, forecast (shared with worker)
  hooks/useAtcSystem.js  orchestration: polling, failover, engine ticks, event diffing
  components/            Radar3D + RadarScope + console panels + landing scene
  pages/                 Landing, Guide, About / Data / Privacy
worker/                  optional Cloudflare Worker + D1: 24/7 tracker & dataset
scripts/                 airport-data generator, CI engine-regression suite
```

## License

[MIT](LICENSE) © Rian Fernando. Independent project — **not affiliated with any aviation
authority and not for operational use.**
