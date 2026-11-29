// Per-airport tracker tick: poll live ADS-B + METAR, run Naventra's engine,
// lock/grade/learn against real landings, persist to D1. Shares the exact
// engine + grading code with the browser (../../src/engine/*).

import { AIRPORTS } from '../../src/data/airports.js';
import { allocateRunways, annotateAircraft, inferActiveArrivals, departureEnd, takeoffRollEnd } from '../../src/engine/atc.js';
import { octantOf } from '../../src/engine/octant.js';
import { classifyLandingRunway, gradeItems, estimateTouchdown, onOurField, landingQueues, queueSnapshot, gradeOrder } from '../../src/engine/grading.js';
import { etaCorrectionSec, ETA_OUTLIER_MS } from '../../src/engine/etaModel.js';
import { observeDepartures, flowWeights, makeDeparturePlanner, learnDeparture, emptyDepModel } from '../../src/engine/departures.js';
import { emptyOwn, ownEnabled, regionOfFeatures, learnOwn } from '../../src/engine/ownership.js';
import { PAR_VERSION, seedPar, parRecord, learnPar, parSummary } from '../../src/engine/parallels.js';
import { DIR_VERSION, seedDir, dirRecord, learnDir, dirSummary } from '../../src/engine/directions.js';
import RUNWAY_SEED from '../data/runway-seed.json';
import { trainedModel } from './modelSource.js';
import {
  loadModel, priorFromModel, recordLandingIntoModel, etaBiasSec,
  loadOpen, loadOpenState, saveOpenStateStmt, clearLegacyOpenStmt, recordLandingStmt, bumpStatsStmt, saveModelStmt,
  recordSampleStmt, arrRate1h, loadConfig, saveConfigStmt,
} from './store.js';
import { lockFeatures, decodeWx } from './features.js';

const RADIUS_NM = 60;

function normalize(raw, now) {
  if (raw.lat == null || raw.lon == null) return null;
  const alt = raw.alt_baro === 'ground' ? 0 : raw.alt_baro;
  return {
    id: raw.hex,
    callsign: (raw.flight || '').trim() || raw.r || raw.hex.toUpperCase(),
    reg: raw.r || null, type: raw.t || null,
    lat: raw.lat, lon: raw.lon,
    altFt: typeof alt === 'number' ? alt : null,
    gs: raw.gs ?? 0, track: raw.track ?? raw.true_heading ?? 0,
    vs: raw.baro_rate ?? raw.geom_rate ?? 0,
    squawk: raw.squawk || null, category: raw.category || null,
    onGround: raw.alt_baro === 'ground',
    seenAt: now - (raw.seen_pos ?? raw.seen ?? 0) * 1000,
  };
}

// Free ADS-B aggregators returning readsb JSON ({ ac: [...] }). Their terms, as
// checked 2026-11 — keep this list honest if they change again:
//  - adsb.lol : metered — 500 requests/day per IP without a key, 1,000/day with
//               the free key (x-api-key header), data licensed ODbL 1.0. With
//               ADSBLOL_API_KEY set (a Worker secret) every request carries the
//               key and goes direct; the per-IP relay path below is only used
//               without one.
//  - adsb.fi  : public endpoints 1 request/second, personal non-commercial use,
//               must cite adsb.fi with a link. Point query is /api/v3/lat/…/dist/….
//               It returns 403 to Cloudflare Workers (a deliberate block), so the
//               worker only re-probes it every few hours — the browser console
//               still uses it through the site's own relay.
// airplanes.live was removed: it closed its public API to non-feeders (Aug 2026).
// adsb.lol rate-limits per IP, and Cloudflare's shared egress IPs are usually
// saturated there by other apps (Oct 2026: data in only 27 of 73 hours). So the
// tracker reaches adsb.lol through the site's own relay — the same path every
// visitor's browser uses — at the same rate and with the same identifying UA,
// falling back to a direct call. adsb.fi is NOT relayed: its 403 is a deliberate
// block on Workers, which we respect rather than route around.
// Etiquette: identify ourselves, keep our adsb.lol requests ≥1.1s apart even
// across the three hubs in a tick, honour Retry-After, back off on repeated
// 429s. If every source fails the tick is skipped (no bad data written) and the
// log names each source's status.
export const UA = 'Naventra/1.0 (+https://naventra.rianfernando.com; non-commercial portfolio)';
const RELAY = 'https://naventra.rianfernando.com/proxy/adsblol';
const DIRECT = (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`;
const ADSB_FI = { key: 'opendata.adsb.fi', upstream: 'adsb.fi', url: (lat, lon, r) => `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${r}` };
function adsbSources(env) {
  if (env?.ADSBLOL_API_KEY) {
    return [
      { key: 'adsb.lol (key)', upstream: 'adsb.lol', url: DIRECT, headers: { 'x-api-key': env.ADSBLOL_API_KEY } },
      ADSB_FI,
    ];
  }
  return [
    { key: 'relay→adsb.lol', upstream: 'adsb.lol', url: (lat, lon, r) => `${RELAY}/v2/point/${lat}/${lon}/${r}` },
    { key: 'api.adsb.lol', upstream: 'adsb.lol', url: DIRECT },
    ADSB_FI,
  ];
}

// adsb.lol requests made by this isolate — the scheduler counts them against
// the daily budget (see index.js).
let adsbLolRequests = 0;
export const adsbRequestCount = () => adsbLolRequests;
const BLOCKED_REPROBE_MS = 6 * 3600 * 1000; // after a 403, try again in 6 h
const nextSlot = new Map();  // upstream -> earliest ms our next request may start
const coolUntil = new Map(); // source key -> ms until which we leave it alone
const strikes = new Map();   // source key -> consecutive 429s (drives the backoff)

// Reserve the next request slot for a host synchronously, so the three hubs'
// concurrent fetches queue ≥gapMs apart instead of bursting.
async function pace(host, gapMs = 1100) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) || 0);
  nextSlot.set(host, at + gapMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

// How long to leave a source alone after a 429: the server's Retry-After when
// it sends one, else 20s doubling per consecutive 429 (20s, 40s, 80s, max 2 min
// — adsb.lol's limit is load-based and recovers quickly).
export function rateLimitCooldownMs(retryAfterHeader, consecutive429s) {
  const ra = Number(retryAfterHeader);
  if (ra > 0) return Math.min(ra, 600) * 1000;
  return Math.min(20000 * 2 ** Math.max(0, consecutive429s - 1), 120000);
}

async function fetchTraffic(airport, env) {
  const lat = airport.lat.toFixed(4), lon = airport.lon.toFixed(4);
  const errs = [];
  for (const src of adsbSources(env)) {
    const until = coolUntil.get(src.key) || 0;
    if (until > Date.now()) { errs.push(`${src.key} backing off ${Math.round((until - Date.now()) / 1000)}s`); continue; }
    try {
      await pace(src.upstream);
      // Re-check after waiting our turn: a hub queued behind a request that just
      // got 429 must not send its own request into the same limit.
      if ((coolUntil.get(src.key) || 0) > Date.now()) { errs.push(`${src.key} backing off`); continue; }
      if (src.upstream === 'adsb.lol') adsbLolRequests++;
      const res = await fetch(src.url(lat, lon, RADIUS_NM), { headers: { 'User-Agent': UA, Accept: 'application/json', ...(src.headers || {}) } });
      if (res.status === 429) {
        const n = (strikes.get(src.key) || 0) + 1;
        strikes.set(src.key, n);
        const ra = res.headers.get('Retry-After');
        coolUntil.set(src.key, Date.now() + rateLimitCooldownMs(ra, n));
        const why = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 140);
        errs.push(`${src.key} 429${ra ? ` retry-after=${ra}` : ''} (#${n}) ${why}`.trim());
        continue;
      }
      if (res.status === 403) {
        // A deliberate block (adsb.fi blocks Workers) — respect it, re-probe later.
        coolUntil.set(src.key, Date.now() + BLOCKED_REPROBE_MS);
        errs.push(`${src.key} 403 blocked`);
        continue;
      }
      if (!res.ok) { errs.push(`${src.key} ${res.status}`); continue; }
      const data = await res.json();
      strikes.set(src.key, 0);
      const now = Date.now();
      const list = (data.ac || data.aircraft || []).map((a) => normalize(a, now)).filter(Boolean);
      list.source = src.key;
      return list;
    } catch (e) { errs.push(`${src.key} ${e.message}`); }
  }
  throw new Error(`adsb: ${errs.join('; ')}`);
}

async function fetchWx(icao) {
  try {
    // aviationweather.gov asks callers to set a custom User-Agent (≤100 req/min;
    // we make 3/min).
    const res = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const arr = await res.json();
    const m = Array.isArray(arr) ? arr[0] : null;
    return decodeWx(m); // full decoded weather (windDir/windKt + gust/vis/ceiling/cat/temp/qnh)
  } catch { return null; }
}

// Arrivals graded in this isolate in the last half hour. A flight taxiing in
// after landing looks exactly like one taxiing out, so without this every
// arrival was also locked as a "departure" that could never be graded — pure
// D1 write churn. Best effort: a fresh isolate just forgets.
const recentlyLanded = new Map(); // `${icao}:${id}` -> landed ts
const LANDED_MEMORY_MS = 30 * 60000;

// Safety valve on the open-state row (normally a few dozen records).
const MAX_OPEN = 400;
// Touchdowns here, kept with the open state so a landing's order can be judged
// against everything that came down since its last sample.
const LAND_LOG_MS = 45 * 60000;
const LAND_LOG_MAX = 150;

// Regions an open arrival passed through on its way in (locks made before
// they were recorded fall back to where they were locked).
const regionsOf = (o) => (Array.isArray(o.regs) ? o.regs : [regionOfFeatures(o.features)]);

// Records are stored without their id (it's the map key).
function toMap(obj) {
  const m = new Map();
  for (const [id, rec] of Object.entries(obj || {})) m.set(id, { ...rec, id });
  return m;
}
function fromMap(m) {
  const out = {};
  const recs = [...m.values()].sort((a, b) => a.lockTs - b.lockTs).slice(-MAX_OPEN);
  for (const { id, ...rec } of recs) out[id] = rec;
  return out;
}

// One airport, one tick. Returns { graded, locked } counts.
export async function tickAirport(env, icao) {
  const airport = AIRPORTS[icao];
  const now = Date.now();
  for (const [k, ts] of recentlyLanded) if (now - ts > LANDED_MEMORY_MS) recentlyLanded.delete(k);

  const [tracks, wx, model, openSaved, arrRate, cfgState, etaModel] = await Promise.all([
    fetchTraffic(airport, env), fetchWx(icao), loadModel(env.DB, icao), loadOpenState(env.DB, icao), arrRate1h(env.DB, icao, now),
    loadConfig(env.DB, icao), trainedModel(UA),
  ]);

  // Open predictions: arrivals keyed by hex, departures by 'dep:'+hex. The first
  // tick after the one-row-per-hub change migrates the old per-row records.
  let open, openDep, legacy = false;
  let landLog = [];
  if (openSaved) {
    open = toMap(openSaved.state.arr);
    openDep = toMap(openSaved.state.dep);
    landLog = (openSaved.state.log || []).filter((l) => now - l.ts < LAND_LOG_MS);
  } else {
    legacy = true;
    open = await loadOpen(env.DB, icao);
    openDep = new Map();
    for (const [id, o] of [...open]) {
      if (id.startsWith('dep:')) { openDep.set(id, o); open.delete(id); }
    }
  }

  const priorFn = priorFromModel(model);
  const depModel = model.rwy.dep || (model.rwy.dep = emptyDepModel());
  // Learned airspace (src/engine/ownership.js): where flights locked in each
  // part of the sky really came down, and whether leaving them out has earned
  // its switch.
  const own = model.rwy.own || (model.rwy.own = emptyOwn());
  // Which way, and which parallel (src/engine/directions.js, parallels.js):
  // learned from this airport's graded landings, starting from the history
  // replayed into worker/data/runway-seed.json (their live scores start again
  // from zero). The directions in use are read off the recent touchdowns.
  const seed = RUNWAY_SEED.hubs?.[icao];
  if (model.rwy.par?.v !== PAR_VERSION) model.rwy.par = seedPar(seed?.par);
  if (model.rwy.dir?.v !== DIR_VERSION) model.rwy.dir = seedDir(seed?.dir);
  const par = model.rwy.par;
  const dir = model.rwy.dir;
  const engineOpts = { own, ownOn: ownEnabled(own), par, dir, recent: landLog, now };
  let ownDirty = false;
  const live = tracks.filter((t) => t.altFt == null || t.altFt < 60000);
  // Two passes: wind base config, then re-allocate to the configuration read
  // off traffic — aircraft on final for arrivals, climb-outs for departures
  // (matches how the field is really operating).
  const baseRwys = allocateRunways(airport, wx || {});
  let annotated = annotateAircraft(live, airport, baseRwys, {}, priorFn, null, engineOpts);
  const obsNow = inferActiveArrivals(annotated, airport);
  // Sticky config across the 1-min cron: hold the last observed configuration
  // through quiet ticks (real configs are stable for hours) rather than reverting
  // to the wind guess when nothing happens to be on final that minute.
  let observed = obsNow;
  let cfg = cfgState ? { ...cfgState } : null; // { ends, ts, dep }
  let cfgDirty = false;
  if (obsNow.size) {
    const ends = [...obsNow.keys()];
    const prev = cfgState?.ends || [];
    const changed = ends.length !== prev.length || ends.some((e) => !prev.includes(e));
    // Only persist the sticky config on a real change, or at most every ~10 min to
    // refresh its timestamp — not every active tick (that was ~1 write/min/hub).
    if (changed || !cfgState || now - cfgState.ts > 10 * 60000) { cfg = { ...(cfg || {}), ends, ts: now }; cfgDirty = true; }
  } else if (cfgState?.ends?.length && now - cfgState.ts < 25 * 60000) {
    observed = new Map(cfgState.ends.map((e) => [e, 1]));
  }
  // Departure flow: every climb-out seen in the last 45 min, kept with the
  // config row (written only when a new departure is seen).
  const { flow, added } = observeDepartures(cfgState?.dep, annotated, airport, now);
  if (added) { cfg = { ends: [], ts: 0, ...(cfg || {}), dep: flow }; cfgDirty = true; }
  const depW = flowWeights(flow, now);
  const rwys = observed.size || depW.size ? allocateRunways(airport, wx || {}, observed.size ? observed : null, depW) : baseRwys;
  annotated = annotateAircraft(live, airport, rwys, {}, priorFn, makeDeparturePlanner(airport, depW, depModel), engineOpts);
  const arrEnds = rwys.filter((r) => r.role.includes('ARR')).map((r) => r.activeEnd);
  const depEnds = rwys.filter((r) => r.role.includes('DEP')).map((r) => r.activeEnd);

  const inboundCount = annotated.filter((a) => a.phase === 'ARRIVAL' || a.phase === 'APPROACH' || a.phase === 'FINAL').length;
  const sectorCount = annotated.length;
  const byId = new Map(annotated.map((a) => [a.id, a]));

  // ---- departures: lock while taxiing, grade on climb-out -----------------
  // The locked plan keeps every expert's call (departures.js), so each graded
  // departure scores them all and the best one at this airport takes over.
  const depGrades = [];              // graded departures (entries)
  for (const ac of annotated) {
    const did = 'dep:' + ac.id;
    const d = openDep.get(did);
    if (!d) {
      if (wx && ac.atField && ac.depPlan?.end && ac.gs > 5 && ac.gs < 60 && !open.has(ac.id)
          && !recentlyLanded.has(`${icao}:${ac.id}`)) {
        const p = ac.depPlan;
        const rec = {
          id: did, callsign: ac.callsign, lockTs: now, lockOct: 0, predRunway: p.end, rawEtaTs: now, predEtaTs: now, lastSeen: now,
          sample: { moved: now },
          features: { by: p.by, ctx: p.ctx, cell: p.cell, picks: p.picks },
        };
        openDep.set(did, rec);
      }
      continue;
    }
    // Climbing out, or (between slow polls) caught on the takeoff roll.
    const actual = departureEnd(ac, airport) || takeoffRollEnd(ac, airport);
    if (actual) {
      openDep.delete(did);
      const plan = d.features;
      depGrades.push({ icao, iata: airport.iata, ts: now, callsign: d.callsign,
        items: [{ cat: 'deprwy', predicted: d.predRunway, actual, ok: actual === d.predRunway, ...(plan?.by ? { by: plan.by } : {}) }] });
      if (plan?.picks) learnDeparture(depModel, plan, actual);
      continue;
    }
    d.lastSeen = now;
    const st = d.sample || { moved: d.lockTs };
    if (ac.gs >= 3) st.moved = now;
    d.sample = st;
    if (ac.phase === 'GROUND' && ac.gs < 3 && now - st.moved > 20 * 60000) {
      // Stationary for 20 min: parked (a taxi-in arrival at its stand, or a
      // return to the gate). Queues at the hold short creep forward well within
      // that, so long JFK lines are no longer dropped after 10 minutes.
      openDep.delete(did);
    } else if (now - d.lockTs > 90 * 60000) {
      openDep.delete(did); // never seen climbing out
    }
  }
  for (const [did, d] of openDep) {
    if (!byId.has(did.slice(4)) && now - d.lastSeen > 10 * 60000) openDep.delete(did);
  }

  // Accumulate writes so the batch never contains duplicate primary keys:
  const landingEntries = [];             // one INSERT each
  const samples = [];                    // labeled training rows
  const statDelta = new Map();           // cat -> { n, correct }  (one upsert each)
  let graded = 0, locked = 0;

  // Grade one touchdown on our field ({ o, seenTs, actualRunway, landedTs } —
  // runway and time worked out for the whole sweep first, see below).
  const finalize = ({ o, seenTs, actualRunway, landedTs }) => {
    recentlyLanded.set(`${icao}:${o.id}`, now);
    learnOwn(own, regionsOf(o), 'here', !!o.ownEx); ownDirty = true;
    if (o.dirc && actualRunway) learnDir(dir, airport, o.dirc, actualRunway);
    if (o.par && actualRunway) learnPar(par, o.par, actualRunway);
    if (o.sample) {
      recordLandingIntoModel(model, o.lockOct, actualRunway, (landedTs - o.rawEtaTs) / 1000);
      const order = gradeOrder(o.id, o.sample, actualRunway, landedTs, landLog, stillInbound);
      const items = gradeItems(
        { predRunway: o.predRunway, predEtaTs: o.predEtaTs, rawEtaTs: o.rawEtaTs, order },
        actualRunway, landedTs, arrEnds
      );
      landingEntries.push({ icao, iata: airport.iata, ts: landedTs, callsign: o.callsign, items });
      for (const it of items) {
        const d = statDelta.get(it.cat) || { n: 0, correct: 0 };
        d.n += 1; d.correct += it.ok ? 1 : 0;
        statDelta.set(it.cat, d);
      }
      // Labeled training row: the lock-time features + the observed outcome.
      if (o.features) {
        const runwayOk = actualRunway ? actualRunway === o.predRunway : null;
        const etaErrSec = Math.round((landedTs - o.rawEtaTs) / 1000);
        samples.push({
          icao, iata: airport.iata, ts: landedTs, callsign: o.callsign,
          actualRunway, runwayOk, etaErrSec,
          features: o.features,
          outcome: {
            actual_runway: actualRunway,
            runway_ok: actualRunway ? (runwayOk ? 1 : 0) : null,
            config_ok: actualRunway ? (arrEnds.includes(actualRunway) ? 1 : 0) : null,
            eta_err_sec: etaErrSec,
            eta_ok: Math.abs(landedTs - o.rawEtaTs) > ETA_OUTLIER_MS ? null : (Math.abs(landedTs - o.predEtaTs) <= 150000 ? 1 : 0),
            seq_at_land: o.sample.seq ?? null,
            seq_ok: order ? (order.ok ? 1 : 0) : null,
            land_ts: landedTs,
            land_seen_ts: seenTs,
            at_field: 1,
          },
        });
      }
      graded++;
    }
    open.delete(o.id);
  };

  // Who is ahead of whom on each runway right now (sampled with every arrival).
  const queues = landingQueues(annotated);
  const stillInbound = (id, rwy) => {
    const a = byId.get(id);
    return !!a && !a.onGround && (a.phase === 'ARRIVAL' || a.phase === 'APPROACH' || a.phase === 'FINAL') && a.runway === rwy;
  };
  const down = [];                       // [open record, seen-down ts] touched down here this sweep
  let voided = 0;

  // Aircraft currently in view.
  for (const ac of annotated) {
    const o = open.get(ac.id);

    if (!o) {
      // Lock when the flight commits to approach (needs live weather config).
      // A flight the learned airspace leaves out of the sequence is locked all
      // the same (its own phase and runway): following it down is how the
      // airspace keeps learning, and how the exclusion is scored.
      const phase = ac.lockPhase || ac.phase;
      const rwy = ac.runway || ac.lockRunway;
      if (wx && (phase === 'APPROACH' || (phase === 'FINAL' && ac.distNm > 4)) &&
          rwy && ac.etaMin != null && ac.distNm > 3.5 && ac.distNm < 26) {
        const rawEtaTs = now + ac.etaMin * 60000;
        const features = lockFeatures(ac, airport, {
          wx, rwys, arrEnds, depEnds, inbound: inboundCount, sector: sectorCount,
          arrRate1h: arrRate, predRunway: rwy, predEtaTs: rawEtaTs,
          geoRunway: ac.dirCall?.engEnd ?? ac.par?.eng ?? rwy,
          rwyBy: [ac.dirCall?.on && 'direction', ac.par?.on && 'parallel'].filter(Boolean).join('+') || 'geometry',
        });
        // Graded ETA = raw + trained-model correction (adopted airports), else the
        // online bias. rawEtaTs is kept for training so the model always learns
        // the full error (no feedback loop). See src/engine/etaModel.js.
        const corr = etaCorrectionSec(etaModel, icao, features);
        const predEtaTs = rawEtaTs + (corr != null ? corr : etaBiasSec(model)) * 1000;
        features.pred_eta_ts = predEtaTs;
        const rec = {
          id: ac.id, callsign: ac.callsign, lockTs: now, lockOct: octantOf(ac.brgFromField),
          predRunway: rwy, rawEtaTs, predEtaTs,
          lastSeen: now, sample: null, features,
          regs: ac.ownRegion ? [ac.ownRegion] : [],
          ...(ac.ownHint ? { ownEx: 1 } : {}),
          ...(ac.dirCall ? { dirc: dirRecord(ac.dirCall) } : {}),
          ...(ac.par ? { par: parRecord(ac.par) } : {}),
        };
        open.set(ac.id, rec);
        locked++;
      }
      continue;
    }

    o.lastSeen = now;
    // The regions it passes through on its way in, and whether any of them
    // would leave it out of the sequence (engine/ownership.js).
    if (ac.ownRegion) {
      o.regs = o.regs || [];
      if (!o.regs.includes(ac.ownRegion) && o.regs.length < 24) o.regs.push(ac.ownRegion);
    }
    if (ac.ownHint) o.ownEx = 1;
    // Another airport's traffic after all — established on LaGuardia's final,
    // or down at Newark: void, it was never ours to grade.
    if (ac.otherField) {
      learnOwn(own, regionsOf(o), ac.otherField.icao, !!o.ownEx); ownDirty = true;
      open.delete(ac.id); voided++; continue;
    }
    if (!ac.onGround && ac.agl != null && ac.agl < 4000 && ac.gs > 60) {
      // seq/rwy/ahead survive from the last sample that had them — phase wobble
      // right at the threshold must not erase the sequencing evidence.
      const q = queueSnapshot(ac, queues);
      o.sample = {
        lat: ac.lat, lon: ac.lon, track: ac.track, agl: ac.agl, distNm: ac.distNm, gs: ac.gs, ts: now,
        seq: q?.seq ?? o.sample?.seq ?? null, rwy: q?.rwy ?? o.sample?.rwy ?? null, ahead: q?.ahead ?? o.sample?.ahead ?? null,
      };
    }

    if (ac.onGround || (ac.agl != null && ac.agl < 120 && ac.gs < 90)) {
      if (onOurField(ac, airport)) down.push([o, now]);
      else { // came down at another airport
        learnOwn(own, regionsOf(o), ac.otherField?.icao || null, !!o.ownEx); ownDirty = true;
        open.delete(ac.id); voided++;
      }
    } else if (o.sample && ac.vs > 700 && ac.distNm > o.sample.distNm + 0.4 && ac.agl > o.sample.agl + 250) {
      open.delete(ac.id); // go-around → void
    }
  }

  // Open predictions whose aircraft dropped out of the feed — landed below
  // coverage on short final if last seen low, close and lined up with one of
  // our runways; else eventually expire ungraded.
  for (const [id, o] of open) {
    if (byId.has(id)) continue;
    const age = now - o.lastSeen;
    if (age > 90000 && o.sample && o.sample.agl < 2000 && o.sample.distNm < 5 && classifyLandingRunway(o.sample, airport)) {
      down.push([o, o.lastSeen + 30000]);
    } else if (age > 15 * 60000) {
      open.delete(id);
    }
  }

  // Touchdowns first, grades second: whether a flight landed in order depends
  // on everything else that came down this sweep.
  const touchdowns = down.map(([o, seenTs]) => {
    const actualRunway = o.sample ? classifyLandingRunway(o.sample, airport) : null;
    // Touchdown from the last airborne sample, not when it was first seen down.
    return { o, seenTs, actualRunway, landedTs: estimateTouchdown(o.sample, seenTs, actualRunway, airport) };
  });
  for (const t of touchdowns) if (t.actualRunway) landLog.push({ id: t.o.id, rwy: t.actualRunway, ts: t.landedTs });
  landLog = landLog.filter((l) => now - l.ts < LAND_LOG_MS).slice(-LAND_LOG_MAX);
  for (const t of touchdowns) finalize(t);

  for (const g of depGrades) {
    landingEntries.push(g);
    const dd = statDelta.get('deprwy') || { n: 0, correct: 0 };
    dd.n += 1; dd.correct += g.items[0].ok ? 1 : 0;
    statDelta.set('deprwy', dd);
    graded++;
  }

  // Keep the model's running training-row counter in step with the samples we're
  // about to insert, so the scorecard can read the count from the model table
  // instead of scanning samples (see store.js / migration 003).
  if (samples.length) model.samples = (model.samples || 0) + samples.length;

  // Build the batch with no duplicate primary keys.
  const stmts = [];
  for (const entry of landingEntries) stmts.push(recordLandingStmt(env.DB, entry));
  for (const s of samples) stmts.push(recordSampleStmt(env.DB, s));
  for (const [cat, d] of statDelta) stmts.push(bumpStatsStmt(env.DB, icao, cat, d.n, d.correct));
  // All open predictions in one row — written only when something changed.
  const openJson = JSON.stringify({ arr: fromMap(open), dep: fromMap(openDep), log: landLog });
  if (openJson !== openSaved?.raw) stmts.push(saveOpenStateStmt(env.DB, icao, openJson));
  if (legacy) stmts.push(clearLegacyOpenStmt(env.DB, icao));
  // The model only changes when a landing was graded or a lock's outcome taught
  // the learned airspace something this tick, so don't rewrite it every idle
  // minute (that was ~1 write/min/hub of pure churn).
  if (graded > 0 || ownDirty) {
    // The recent touchdowns go out with the model, so a browser knows which
    // directions are in use without having watched them itself.
    model.rwy.flow = landLog.map((l) => [l.rwy, l.ts]);
    stmts.push(saveModelStmt(env.DB, model));
  }
  if (cfgDirty) stmts.push(saveConfigStmt(env.DB, icao, cfg));

  if (stmts.length) await env.DB.batch(stmts);
  return {
    icao, graded, locked, voided, samples: samples.length, tracked: annotated.length, source: tracks.source || null,
    open: open.size + openDep.size,
    // What the traffic shows the field is using right now (for /api/health).
    config: { arr: arrEnds, dep: [...depW.keys()] },
    // The learned airspace: regions learned, whether it is switched on, and its
    // running score (landings here it would have left out / all landings here).
    own: { on: engineOpts.ownOn, regions: Object.keys(own.cells).length, here: Math.round(own.gate.here), hereEx: Math.round(own.gate.hereEx), away: Math.round(own.gate.away), awayEx: Math.round(own.gate.awayEx) },
    // Parallel runways, per direction: in charge or not, history, live score.
    par: parSummary(par),
    // Landing direction when more than one is in use: the same.
    dir: dirSummary(dir),
  };
}
