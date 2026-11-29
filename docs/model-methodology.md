# Modeling methodology — data, seasonality & safeguards

This documents *why* the training pipeline is built the way it is, and — importantly
— **why we do not freeze-and-deploy a model from a single week of data.** It answers
three questions directly: is a week enough, should we wait a year, and could we use
an existing online dataset instead.

## 1. What the model does (and doesn't) learn

The model predicts the **arrival runway** from features captured at *lock time* (when a
flight commits to final). It is a per-airport multinomial-softmax classifier — linear,
auditable, and serveable as plain JS.

Features (all validated, nulls handled explicitly):

- **Weather** — wind direction (with an explicit VRB/calm flag so variable wind is
  never misread as north), wind speed, head/crosswind components, gusts, visibility,
  ceiling (with a no-ceiling flag for clear skies), flight category, temperature.
- **Geometry/time** — approach octant, bearing to the field, local hour (diurnal).
- **Traffic** — arrival rate, inbound count, sector count (congestion density).

**Conflicts are deliberately *not* a feature.** A conflict is a real-time safety output
(closest-point-of-approach between two aircraft); it does not determine which runway a
flight is assigned. The *congestion* that produces conflicts is captured by the traffic
-density inputs. Learning "runway from conflicts" would be learning a non-causal
correlation — exactly the kind of incorrect signal we exclude.

## 2. Data quality — nothing incorrect or insufficient is learned

Every row is validated before training (`scripts/train_model.py::validate`, covered by
`scripts/test_train.py`). Rejected and never learned from:

- rows with no observed runway (departures / unclassifiable landings),
- missing or out-of-range approach octant,
- impossible altitude (bad barometric reading) or below-ground AGL artifacts,
- groundspeed outside a plausible approach range.

The weekly report (`docs/model-report.md`) lists how many rows each check rejected.
Labels are internally consistent (`runway_ok` always agrees with actual-vs-predicted).
The ETA model has its own validator (`validate_eta`): it needs a usable touchdown time and
a touchdown **confirmed at the airport itself** (`landed_here`).

**The neighbouring-airport finding (Nov 2026).** Until then the tracker graded any
touchdown inside its radar range. New York's airports sit 9–18 nm apart, so Newark,
LaGuardia and Teterboro arrivals descending through JFK's approach airspace were locked as
JFK arrivals and graded when they landed at home — about half of all "JFK landings"
(LAX's neighbours did the same; Heathrow's are further away). Their runway never matched
one of JFK's, so the runway grades and the runway model were unaffected, but ETA and
landing-order grades were not, and those landings were half of the ETA model's training
data. Since then:

- the engine recognises another airport's traffic (`src/engine/neighbors.js`: on its
  final, low over it, or lifting off it — with runway geometry for every airport within
  45 nm, from OurAirports), and never sequences, counts or grades it;
- a prediction is graded only if the flight touches down on the airport's own runways —
  anything else voids it — and new rows carry `at_field: 1`;
- older rows count only when the landing runway was identified (the only record of a
  touchdown at the hub itself), so the trainer drops 58,780 of 143,341 rows for the ETA
  model, trends and drift; the scorecard's all-time ETA and landing-order counters were
  rebuilt from the same confirmed landings.

On confirmed JFK landings, ETAs were within ±2.5 min ~90% of the time over the last
trained window (97% in the last week) — not the ~65% the mixed data suggested. One input
shifts with the fix: `arr_rate_1h` now counts only landings at the airport (it counted the
neighbours' too), which the recency weighting absorbs as new rows arrive.

## 3. Is one week enough? Do we wait a year for four seasons?

**We neither wait a year nor freeze a week-old model. We deploy the *pipeline*, gated.**
The reasoning:

1. **The features are causal and season-independent.** "Aircraft land into the wind" is
   physics, not a summer artifact. The model learns *runway given wind* — a relationship
   that holds year-round. Seasons change *how often* each wind regime occurs, i.e. the
   **coverage** of the feature space, not the validity of the mapping.

2. **A week only covers summer wind regimes.** Winter regimes a July week never sees
   (e.g. sustained easterlies) are simply absent, so a July-only model would extrapolate
   there. This is a coverage gap, and it is exactly what the evaluation exposes: LHR and
   LAX collapse on the *time-split* (the recent test week runs a config the training
   portion barely saw) while scoring 85% / 59% on a *random* split.

3. **The weekly auto-retrain accumulates all four seasons on its own.** We do not "wait
   then train once" — `.github/workflows/train.yml` retrains every Monday on the full,
   growing dataset, walking every page of `/api/dataset.jsonl`. (Until October 2026 it
   silently trained on only the newest 20,000 rows — the API's per-request cap — so older
   seasons fell out of the window. Fixed; see §5.)

4. **The adopt-gate makes seasonality self-correcting.** A model is only flagged for use
   at an airport where it beats the engine on a **held-out time-split**. If a new season
   brings a regime the model hasn't learned, the time-split accuracy drops and the gate
   flips the model *off* — the expert engine (which *observes* the active config from
   live traffic and is therefore regime-agnostic) takes over automatically. The system
   cannot silently degrade in winter.

5. **For most airports seasonality is moot.** Where the engine already wins (LHR, LAX at
   ~86–92%), it does so by observing the live config, so more seasons wouldn't change the
   verdict — the model is redundant there regardless of data volume.

**Conclusion:** a week is enough to *stand up and validate the pipeline* and to find a
real, robust win at JFK (+6.8 pts, stable across both splits). It is **not** enough to
justify wiring a frozen model into the live control loop. Live adoption should wait until
the JFK `adopt` flag stays green across several weekly retrains spanning multiple wind
regimes (a few months). The weekly report is the readiness signal.

## 4. Could we use an existing online dataset instead?

Relevant free sources exist, but none match this system's schema, so none is a shortcut:

- **OpenSky Network** — years of historical ADS-B. But it is raw positions, not our
  lock-time feature vectors and not the engine's baseline, and its terms require a written
  license for use in a live product or automated system. Not used.
- **METAR archives** (NOAA / Iowa Mesonet) — decades of free weather, but only the weather
  half; the traffic + runway labels still have to be paired to it.
- **FAA ASPM / OPSNET** — historical runway usage, but not free/keyless (licensing).

No off-the-shelf dataset contains *(our features + observed-runway + engine prediction)*.
Our own continuously-collected dataset is the correct, matched source, and it grows into
every season by itself.

## 5. Staying right as the seasons turn

What changes between seasons is the wind regime (so the runway configuration), the
weather (IFR days, de-icing, convective holds) and traffic — all of which move the ETA
bias. The pipeline is built so a model trained in one season can't quietly misbehave in
the next:

- **Every season stays in the data.** Training walks the whole history page by page;
  nothing ages out.
- **Recency weighting, chosen honestly.** Older rows count less, with a half-life picked
  per airport from {no decay, 60, 30, 14 days} on an *inner* validation slice of the
  training data — never on the test window. A decay must beat "no decay" by ≥0.5 pts to
  be used, so it only kicks in when the recent regime really differs.
- **Adoption is judged on the season we're in.** The test window is the most recent 21
  days, trained only on what came before. A model that learned summer and fails in autumn
  is switched off by the next weekly run.
- **The ETA baseline is what's live.** The ETA model must beat the ETA that was actually
  graded (raw + the tracker's online bias), not the weaker raw estimate, by ≥2 pts.
- **Day-of-year features wait for a full year.** They exist in the feature vector (and in
  the JS server) from day one but stay at zero until the data spans 330 days: a seasonal
  curve fitted to part of a year would be a guess.
- **Trends are tracked.** The report tables every month per airport — engine runway
  accuracy, ETA hits, median ETA error, IFR share, wind, the runway used most — and flags
  any shift between the last 30 days and the 30 before. `model.json` carries the same
  monthly series (`trends`) for the UI.
- **Online priors forget.** The tracker's live learned priors (runway-per-approach-octant
  counts, departure cells) halve once they pass a cap, so they follow the last few hundred
  movements rather than being outvoted by months of old data.
- **The live tracker always runs the newest model** — it refreshes `model.json` from GitHub
  hourly — and emails if the weekly retrain stops (GitHub skips scheduled runs without
  notice; ours stopped silently after 7 Sep 2026).

## 6. Departure runways — experts chosen by results

Departure runways were the weakest category (JFK 26%, LAX 38%) because the engine dealt
departures round-robin across every runway arrivals weren't using. Replaying 18,880 graded
departures (Jul–Oct 2026) with an honest 25-minute taxi lag showed that simply following
the departure flow the airport is visibly using scores JFK ~81%, Heathrow ~89%, LAX ~43%
(LAX runs two departure runways at once, so it needs the aircraft's position).

So three predictors now name a runway for every taxiing flight
(`src/engine/departures.js`): **flow** (the departure runway in use, from recent
climb-outs), **near** (of those, the strip nearest the aircraft) and **learned** (of
those, the one flights from that spot on the field have used — counts per 0.3-nm cell).
Every graded departure scores all three, per airport and per situation, and the live call
comes from whichever has the best recent record there (with a minimum of 25 graded calls
and a 2-point margin before it takes over). In the regression simulator the planner
hands over from flow to the better expert and departure accuracy rises from ~45% to ~90%
within two simulated hours.

## 7. Whose traffic is it — learned airspace

Geometry (`src/engine/neighbors.js`) recognises another airport's traffic once it is on
that airport's final, low over it, or lifting off it. Before that — a LaGuardia arrival on
a downwind leg past JFK — it looks like any other inbound, and it sat in JFK's sequence.
Terminal flows are fixed, though: in a backtest over the tracker's history (trained on the
weeks before 6 Nov 2026, tested on the two weeks after), 92% of the flights locked as JFK
arrivals that then landed elsewhere were, at lock, in a part of the sky (30° of bearing ×
4 nm × 1,500 ft) where at most 3% of locked flights had ever landed at JFK; only 0.09% of
JFK's own arrivals were (LAX 81% / 0.05%, Heathrow 75% / 0.08%). Adding the airline or the
runway configuration did not help — they split the data too thin.

`src/engine/ownership.js` learns this online in the tracker, from clean labels only (a
touchdown on the field, or a flight seen landing at a named neighbour): per region, where
the flights it followed **through** that region came down — every region on the way in,
because the exclusion applies wherever a flight is, not only where it was first locked. A
flight in a region with at least 30 such flights and at most 3% landing here is left out
of the sequence, KPIs and decision feed — but it is still locked and followed to
touchdown, so a region that starts feeding the airport (a configuration change) is back
after a couple of landings. And it has to earn its switch: every outcome is scored on
whether the flight would have been left out at any point, and the exclusion is on only
while that happened to fewer than 1 in 200 of at least 100 flights that landed here. It
starts from nothing (no noisy history) and is reported in `/api/health` (`own`).

## 8. Which parallel runway — learned per direction

The engine's arrival runway is geometric: the extended centreline an aircraft is nearest
to, nudged by the per-octant priors. That settles the landing *direction* well, but most
of JFK's remaining misses were the wrong one of two parallels (31L/31R, 04L/04R, 22L/22R —
56% of all misses). At lock the flight is 12–16 nm out and still being vectored, and the
nearer centreline says little: in north-west flow the engine called 31L for nearly
everything south-west of the field, and most of those flights landed on 31R. With both
31s in use it was right 64% of the time (graded landings, 20 Oct – 28 Nov 2026).

What does separate them, in the same graded landings:

- **height at lock** — flights joining 31L were held around 2,000 ft, those joining 31R
  around 3,000 ft (the usual vertical split between two parallel approaches until each is
  established): on the 31L side within 1.5 nm of the centre line, 45% of flights below
  2,300 ft landed on 31L, against 6–7% of those at 2,300–3,300 ft;
- **side and distance** — far out on the south-west side, 31L is the majority;
- **airline** — Delta (Terminal 4 is on the 31L side) landed on 31L 44% of the time,
  JetBlue 3%, British Airways under 1%.

Recent landings on each runway, the hour, the wake category and the observed configuration
added little or nothing once these were in. On the 9,712 parallel calls from 10 Nov, a
gradient-boosted model given every feature (trained on the weeks before) was right 93.4% of
the time and the simple counts below 92.1%, against 85.0% for geometry — so the counts,
which anyone can read and which learn online, were kept.

`src/engine/parallels.js` groups runway ends by landing direction (headings within 6°)
and keeps, per group:

1. counts of where flights landed for each part of the approach at lock — side of the
   group's centre line (10 bands, ±0.2 nm to ±6 nm), height above the field (6 bands) and
   distance still to fly (4 bands) — smoothed toward the group's overall split when a cell
   is thin (2 pseudo-landings); counts halve past 400 per cell;
2. each airline's lean: landings on each runway against the probability its position
   gave, multiplied in as a ratio (2 pseudo-landings each side), halving past 600 landings.

The call is the runway with the highest smoothed product, once the direction has 200
landings. It is learned in the tracker from every graded landing whose runway was read off
the track, from the context recorded at lock (so each call is judged on what was known
then). Replayed through the history in time order — every call made only from landings that
had already happened — arrival-runway accuracy over the last 40 days goes from 79.2% to
87.0% (all directions and configurations), and with 31L and 31R both active from 64% to 88%.
Every direction and every major airline improves.

Safeguards: the tracker starts from the replayed history (`worker/data/parallel-seed.json`,
`scripts/seed-parallels.mjs`) but not from its score. Every lock records the learned pick and
the geometric pick; each landing scores both, and the learned pick is used in a direction
only after 50 live calls and while it is ahead (halving past 1,000). A flight established on
one runway's final inside 8 nm (within 12° and close to its centre line) keeps it. The state
is in `/api/health` (`par`), and training rows record the geometric pick (`rwy_geo`), which
call was used (`rwy_by`) and the track at lock (`trk`).

## 9. Which way it lands — when the airport lands two ways at once

With the parallels handled, most of the remaining JFK misses were the wrong landing
*direction* (5.1% of graded landings from 20 Nov). Two causes:

- **Helicopters graded as arrivals.** The engine knew a helicopter only by its ADS-B
  emitter category, which the feed often leaves out. A Bell 407 shuttling between
  Manhattan and JFK several times a day was sequenced and graded as an arrival on "13R"
  (173 such grades from 20 Oct to 28 Nov, every one a miss). Rotorcraft are now also known by
  ICAO type (`src/engine/wake.js`, mirrored in the trainer), never sequenced or graded, and
  their rows are left out of training.
- **Two directions in use.** JFK often lands 13L and 22L together: flights from the south
  and south-west fly the curving Canarsie approach to 13L, which only lines up with the
  runway a mile or two out; flights from the north-east land 22L. The geometric pick fails
  twice there: a flight 15 nm south-west of the field sits close to 22L's centre line continued
  out past the far end of the runway, and 13L only counts as in use once someone is lined up
  with it. With 13L and 22L both landed on in the previous 20 minutes, the engine was right
  43% of the time and 13L was missing from its arrival runways at 38% of those locks — yet
  99% of the flights south or south-west of the field landed on 13L.

`src/engine/directions.js` reads the directions in use off the trackers' touchdown logs
(any direction — runway ends within 6° of each other — with a landing in the last 20
minutes), and for each one learns, per part of the sky at lock (30° of bearing × 4 nm ×
1,500 ft, the learned airspace's grid), how often flights there landed that way while it
was in use: counts halving past 300 per region, smoothed toward the direction's overall
rate (2 pseudo-flights). A flight goes the way with the highest rate among the directions
in use and its geometric one; in a new direction it takes the runway that has had the most
landings lately, and the parallel chooser (section 8) then picks between that direction's
parallels. A flight established on its runway's final inside 8 nm is left alone.

Replayed in time order over 20 Oct – 28 Nov (helicopters left out; each call made only
from landings already seen): the landing direction was right 99.3% of the time instead of
94.9%; on the 8.7% of locks where two directions were in use, 96.5% instead of 47%. With
the parallel chooser, arrival-runway calls went from 79.9% (geometry) and 87.7%
(parallels alone) to 91.9%.

The same safeguards as the parallel chooser: seeded from that replay
(`worker/data/runway-seed.json`, `scripts/seed-runways.mjs`) without its score; every lock
with a real choice records the learned direction and the geometric one, and the learned
one is used only after 30 such live calls and while it is ahead. `/api/health` reports it
(`dir`), the model carries the recent touchdowns (`flow`) so a browser knows what is in
use, and training rows say which learned calls were in charge (`rwy_by`: `geometry`,
`direction`, `parallel` or `direction+parallel`).

## 10. Safeguards summary

- Self-tests (`scripts/test_train.py`) run before every training in CI.
- Strict row validation; only clean, sufficient rows train the model — and only landings
  confirmed at the airport itself.
- Honest dual evaluation (time-split gates deployment; random-split shows the ceiling).
- Per-airport adopt-gate; the expert engine is the safe default everywhere else.
- Weekly retrain on the full history; the gate re-evaluates on the most recent 21 days.
- The live tracker hot-reloads the model and alerts by email if it goes stale.
- The learned airspace only leaves flights out while its own running score allows it, and
  never stops following them.
- The parallel-runway chooser only overrides the geometric pick in a direction while it
  is ahead of it on live landings, and never for a flight established on a final.
- The landing-direction chooser only acts while it is ahead of geometry on live calls
  where two directions were in use, and never for a flight established on a final.
- Helicopters (known by type as well as emitter category) are never graded or trained on.

The trained runway model (section 1) is **not** in the live control loop yet — by design, pending
seasonal coverage; the learned choosers in sections 6–9 are, each behind its own live gate.
