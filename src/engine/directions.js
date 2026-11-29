// Which way an arrival will land, when the airport is landing in more than one
// direction.
//
// JFK often lands two ways at once: flights from the south and south-west fly
// the curving approach to 13L (the "Canarsie" approach, which turns onto the
// runway a mile or two out), while flights from the north-east land on 22L. The
// engine's runway choice is geometric — the extended centre line nearest the
// flight — and a flight 15 nm south-west of the field sits close to 22L's centre
// line continued out past the far end of the runway, while 13L's is miles off.
// It also only counts 13L as in use once someone is lined up with it, which a
// Canarsie approach is only in its last mile or two. In those periods (20 Oct –
// 28 Nov 2026) it called the right direction 47% of the time.
//
// What is in use is better read off the recent touchdowns, and which way a flight
// will land, given that, off where it is: in the same periods 99% of the flights
// south or south-west of the field landed on 13L, and nearly all of those from
// the north-east on 22L. So for every direction in use — any with a landing in
// the last 20 minutes — the tracker learns, per part of the sky at lock (the
// learned airspace's grid: 30° of bearing × 4 nm × 1,500 ft), how often flights
// there landed that way while it was in use, and a flight goes the way most of
// them did. Replayed in time order (each call made only from landings already
// seen), the landing direction was right 99.3% of the time instead of 94.9%;
// on the calls where two directions were in use, 96.5% instead of 47%.
//
// Like the parallel chooser (parallels.js), which then picks between that
// direction's parallels, it earns the right to act: each lock with a real
// choice records the learned direction and the geometric one, every landing
// scores both, and the learned one is used only while it is ahead after at
// least 30 such calls.

import { regionKey } from './ownership.js';
import { angleDiff } from '../lib/geo.js';

export const DIR_VERSION = 1;
export const RECENT_MS = 20 * 60000; // a direction with a landing this recent is in use
export const DIR_GATE_MIN = 30;      // live calls with a real choice scored before it may act
const CELL_CAP = 300;                // per-region memory: counts halve past this…
const TOTAL_CAP = 3000;              // …each direction's overall rate past this…
const SCORE_CAP = 1000;              // …and the live score past this
const ALPHA = 2;                     // a thin region leans on the direction's overall rate

const r3 = (v) => Math.round(v * 1000) / 1000;
function halve(arr, cap, total) {
  if (total > cap) for (let i = 0; i < arr.length; i++) arr[i] = r3(arr[i] / 2);
}

// Landing directions: runway ends grouped by heading (within 6°), keyed like the
// parallel chooser's groups ("31L|31R"), or by the end itself when it has no
// parallel ("28").
const groupCache = new Map();
export function dirGroups(airport) {
  let m = groupCache.get(airport.icao);
  if (m) return m;
  const ends = [];
  for (const r of airport.runways) {
    ends.push({ end: r.ends[0], hdg: r.trueHdg });
    ends.push({ end: r.ends[1], hdg: (r.trueHdg + 180) % 360 });
  }
  const sets = [];
  for (const e of ends) {
    const s = sets.find((g) => angleDiff(g[0].hdg, e.hdg) <= 6);
    if (s) s.push(e); else sets.push([e]);
  }
  m = new Map();
  for (const s of sets) {
    s.sort((a, b) => a.end.localeCompare(b.end));
    const g = { key: s.map((e) => e.end).join('|'), ends: s.map((e) => e.end) };
    for (const e of s) m.set(e.end, g);
  }
  groupCache.set(airport.icao, m);
  return m;
}

// The directions in use: recent touchdowns ({ rwy, ts } or [rwy, ts], from the
// trackers' logs) inside the last 20 minutes, per direction with a count per end.
export function directionsInUse(airport, recent, now) {
  const groups = dirGroups(airport);
  const out = new Map();
  for (const l of recent || []) {
    const rwy = Array.isArray(l) ? l[0] : l?.rwy;
    const ts = Array.isArray(l) ? l[1] : l?.ts;
    const age = now - ts;
    if (!rwy || !(age >= 0 && age < RECENT_MS)) continue;
    const g = groups.get(rwy);
    if (!g) continue;
    const u = out.get(g.key) || { n: 0, ends: {} };
    u.n += 1;
    u.ends[rwy] = (u.ends[rwy] || 0) + 1;
    out.set(g.key, u);
  }
  return out;
}

export function emptyDir() { return { v: DIR_VERSION, t: {}, c: {}, score: [0, 0, 0] }; }

// In charge? Only once it has been scored on enough live calls with a real
// choice, and while its picks are ahead of the geometric ones.
export function dirOn(dm) {
  const [n, learned, geometry] = dm?.score || [0, 0, 0];
  return n >= DIR_GATE_MIN && learned > geometry;
}

// How often flights in `region` landed this way while it was in use, smoothed
// toward the direction's overall rate.
function pDir(dm, key, region) {
  const t = dm?.t?.[key] || [0, 0];
  const p0 = (t[1] + 1) / (t[0] + 2);
  const c = dm?.c?.[key]?.[region] || [0, 0];
  return (c[1] + ALPHA * p0) / (c[0] + ALPHA);
}

// The learned call for an arrival the engine has put on runway `end`, at
// `pos` = { brgFromField, distNm, agl }, with `inUse` from directionsInUse.
// `rank(end)` (lower is better) picks between a direction's runways when the
// recent landings don't. Null without a position; otherwise:
//   region, cands  the context it is learned under (the engine's direction
//                  first, then every other direction in use)
//   pick, eng      the learned direction and the geometric one (engEnd: the
//                  geometric runway itself)
//   end            the runway: the engine's own when the direction stands, else
//                  the busiest runway of the learned direction lately
//   choice         whether more than one direction was in play
//   on             whether the learned call is in charge
//   rate, n        for the explanation: how often flights seen here while the
//                  picked direction was in use landed that way (%), of how many
export function dirAssess(dm, airport, end, pos, inUse, rank = () => 0) {
  const groups = dirGroups(airport);
  const g0 = end ? groups.get(end) : null;
  if (!g0 || pos?.brgFromField == null || pos.distNm == null) return null;
  const region = regionKey(pos.brgFromField, pos.distNm, pos.agl ?? 0);
  const cands = [g0.key, ...[...(inUse?.keys() || [])].filter((k) => k !== g0.key)];
  const ps = cands.map((k) => pDir(dm, k, region));
  let k = 0;
  for (let i = 1; i < cands.length; i++) if (ps[i] > ps[k]) k = i;
  const pick = cands[k];
  let chosen = end;
  if (pick !== g0.key) {
    const used = inUse.get(pick)?.ends || {};
    const ends = [...groups.values()].find((g) => g.key === pick).ends;
    chosen = [...ends].sort((a, b) => (used[b] || 0) - (used[a] || 0) || rank(a) - rank(b))[0];
  }
  const choice = cands.length > 1;
  return {
    region, cands, pick, eng: g0.key, engEnd: end, end: chosen, choice,
    on: choice && dirOn(dm),
    rate: choice ? Math.round(100 * ps[k]) : null,
    n: Math.round(dm?.c?.[pick]?.[region]?.[0] || 0),
  };
}

// What a lock keeps of the assessment, to learn from at touchdown.
export function dirRecord(da) {
  return da ? { region: da.region, cands: da.cands, pick: da.pick, eng: da.eng } : null;
}

// Learn from one landing on runway `actual`: every candidate direction in that
// region was in use, and the flight landed one way (or another way entirely).
export function learnDir(dm, airport, rec, actual) {
  if (!dm?.c || !rec?.region || !Array.isArray(rec.cands) || !actual) return false;
  const ga = dirGroups(airport).get(actual);
  if (!ga) return false;
  for (const key of rec.cands) {
    const hit = key === ga.key ? 1 : 0;
    const t = dm.t[key] || (dm.t[key] = [0, 0]);
    t[0] += 1; t[1] += hit;
    halve(t, TOTAL_CAP, t[0]);
    const byRegion = dm.c[key] || (dm.c[key] = {});
    const c = byRegion[rec.region] || (byRegion[rec.region] = [0, 0]);
    c[0] += 1; c[1] += hit;
    halve(c, CELL_CAP, c[0]);
  }
  if (rec.cands.length > 1) {
    const s = dm.score || (dm.score = [0, 0, 0]);
    s[0] += 1;
    if (rec.pick === ga.key) s[1] += 1;
    if (rec.eng === ga.key) s[2] += 1;
    halve(s, SCORE_CAP, s[0]);
  }
  return true;
}

// A copy of a seed (scripts/seed-runways.mjs) to start from: its history, but no
// live score — the right to act is earned again here.
export function seedDir(seed) {
  if (!seed || seed.v !== DIR_VERSION || !seed.c) return emptyDir();
  return { v: DIR_VERSION, t: structuredClone(seed.t || {}), c: structuredClone(seed.c), score: [0, 0, 0] };
}

// For /api/health: whether it is in charge, what it has learned, its live score.
export function dirSummary(dm) {
  const [n, learned, geometry] = dm?.score || [0, 0, 0];
  let regions = 0;
  for (const byRegion of Object.values(dm?.c || {})) regions += Object.keys(byRegion).length;
  return {
    on: dirOn(dm), directions: Object.keys(dm?.c || {}).length, regions, scored: Math.round(n),
    learned: n ? Math.round((1000 * learned) / n) / 10 : null,
    geometry: n ? Math.round((1000 * geometry) / n) / 10 : null,
  };
}
