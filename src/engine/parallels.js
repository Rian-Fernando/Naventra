// Which of a set of parallel runways an arrival will land on.
//
// The engine picks the arrival runway geometrically: the extended centreline
// the aircraft is nearest to, nudged by learned direction habits. That decides
// the landing direction well, but between two parallels it is close to a coin
// flip at the moment the prediction is locked, 12–16 nm out, while the flight
// is still being vectored. At JFK in north-west flow it called 31L for nearly
// everything south-west of the field, and most of those flights landed on 31R:
// with both runways in use, its parallel calls were right 64% of the time
// (Oct–Nov 2026).
//
// The graded landings show what does tell the two apart, and none of it is the
// nearest centreline:
//   - height: flights joining 31L were held about 1,000 ft below those joining
//     31R (2,000 vs 3,000 ft — the usual vertical split between two parallel
//     approaches until each is established);
//   - position: which side of the field they come from, how far out;
//   - airline: Delta, whose Terminal 4 sits on the 31L side, landed there 44% of
//     the time; JetBlue and British Airways almost never did.
//
// So each set of parallels learns, from every graded landing on one of them,
// where flights in each part of the approach — side × distance × height at the
// moment of lock — actually came down, plus how each airline's flights lean
// beyond what their position says. Replayed through Oct–Nov 2026 in time order
// (each call made only from landings already seen), JFK's arrival-runway calls
// went from 79.2% to 87.0%; with 31L and 31R both active, from 64% to 88%.
//
// It earns the right to act, per direction, the way the learned airspace does:
// every lock records both its pick and the geometric one, each landing scores
// them, and the learned pick is used only while it is ahead on live landings.
// A flight already established on one runway's final close in keeps that
// runway, whatever the statistics say.

import { toLocalNm, angleDiff } from '../lib/geo.js';

export const PAR_VERSION = 1;
// The grid: nm right of the parallels' common centre line (looking along the
// landing direction), height above the field, nm still to fly to the runways.
const LAT_EDGES = [-6, -3, -1.5, -0.6, -0.2, 0.2, 0.6, 1.5, 3, 6];
const ALT_EDGES = [1500, 2500, 3500, 4500, 6000];
const GO_EDGES = [8, 12, 16];
export const PAR_MIN_BASE = 200;  // landings in a direction before it has a view
export const PAR_GATE_MIN = 50;   // live landings scored before it may act
const CELL_CAP = 400;             // per-cell memory: counts halve past this…
const BASE_CAP = 3000;            // …the direction's overall split past this…
const AIR_CAP = 600;              // …an airline's lean past this…
const SCORE_CAP = 1000;           // …and the live score past this
const ALPHA = 2;                  // a sparse cell leans on the direction's overall split
const S_AIR = 2;                  // an airline with few landings leans on its position

const D = Math.PI / 180;
const r3 = (v) => Math.round(v * 1000) / 1000;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const bin = (edges, v) => { let i = 0; while (i < edges.length && v >= edges[i]) i++; return i; };

// Parallel runway ends grouped by landing direction (headings within 6°), keyed
// by their designators ("31L|31R"; Los Angeles: "24L|24R|25L|25R"). Each group
// carries its common centre line and how tightly "established" is judged.
const groupCache = new Map();
export function parGroups(airport) {
  let m = groupCache.get(airport.icao);
  if (m) return m;
  const ends = [];
  for (const r of airport.runways) {
    const cx = r.offX || 0, cy = r.offY || 0;
    ends.push({ end: r.ends[0], hdg: r.trueHdg, cx, cy });
    ends.push({ end: r.ends[1], hdg: (r.trueHdg + 180) % 360, cx, cy });
  }
  const sets = [];
  for (const e of ends) {
    const s = sets.find((g) => angleDiff(g[0].hdg, e.hdg) <= 6);
    if (s) s.push(e); else sets.push([e]);
  }
  m = new Map();
  for (const s of sets) {
    if (s.length < 2) continue;
    s.sort((a, b) => a.end.localeCompare(b.end));
    let sx = 0, sy = 0, mx = 0, my = 0;
    for (const e of s) { sx += Math.sin(e.hdg * D); sy += Math.cos(e.hdg * D); mx += e.cx; my += e.cy; }
    const hdg = (Math.atan2(sx, sy) / D + 360) % 360;
    // Closest pair of centre lines: "established" means within a third of it.
    const ux = Math.sin(hdg * D), uy = Math.cos(hdg * D);
    const lat = s.map((e) => e.cx * uy - e.cy * ux);
    let gap = Infinity;
    for (let i = 0; i < lat.length; i++) for (let j = i + 1; j < lat.length; j++) gap = Math.min(gap, Math.abs(lat[i] - lat[j]));
    const g = { key: s.map((e) => e.end).join('|'), ends: s.map((e) => e.end), hdg, mx: mx / s.length, my: my / s.length, tol: Math.min(0.3, gap / 3), rw: s };
    for (const e of s) m.set(e.end, g);
  }
  groupCache.set(airport.icao, m);
  return m;
}

// Side, distance and height at a position (nm east/north of the field).
export function parCellKey(grp, x, y, agl) {
  const ux = Math.sin(grp.hdg * D), uy = Math.cos(grp.hdg * D);
  const dx = x - grp.mx, dy = y - grp.my;
  const lat = dx * uy - dy * ux;        // + = right of the centre line
  const go = -(dx * ux + dy * uy);      // nm still to fly
  return `${bin(LAT_EDGES, lat)}.${bin(ALT_EDGES, agl ?? 0)}.${bin(GO_EDGES, go)}`;
}

// ICAO airline designator from an airline callsign ("DAL1419" → "DAL"); private
// and other callsigns carry no airline.
export function airlineOf(callsign) {
  const m = /^([A-Z]{3})\d/.exec(callsign || '');
  return m ? m[1] : null;
}

// Lined up with one of the group's runways inside 8 nm: within 12° of its
// heading, short of the runway, and close to its centre line.
function establishedOn(grp, x, y, track, distNm) {
  if (track == null || distNm == null || distNm > 8) return null;
  let best = null, bestCross = Infinity;
  for (const e of grp.rw) {
    if (angleDiff(track, e.hdg) > 12) continue;
    const ux = Math.sin(e.hdg * D), uy = Math.cos(e.hdg * D);
    const dx = x - e.cx, dy = y - e.cy;
    if (dx * ux + dy * uy > 0) continue;
    const cross = Math.abs(dx * uy - dy * ux);
    if (cross <= grp.tol && cross < bestCross) { bestCross = cross; best = e.end; }
  }
  return best;
}

export function emptyPar() { return { v: PAR_VERSION, g: {} }; }

// Allowed to act in this direction? Only with enough history to have a view and
// while its picks are ahead of the geometric ones on live landings.
export function parOn(gm) {
  if (!gm?.base) return false;
  const [n, learned, engine] = gm.score || [0, 0, 0];
  return sum(gm.base) >= PAR_MIN_BASE && n >= PAR_GATE_MIN && learned > engine;
}

// The learned call for an arrival the engine has put on runway `end`, from its
// position `pos` = { x, y, agl, track, distNm, callsign } (nm east/north of the
// field). Null when `end` has no parallel. Otherwise:
//   g, cell, al, pc  the context it is learned under (pc: the position's
//                    probabilities, aligned with the group's ends)
//   pick             the learned runway (the geometric one without a view, or
//                    when established on a final)
//   eng              the geometric runway it was given
//   view             whether there was enough history to judge
//   on               whether the learned pick is in charge in this direction
//   prob, n, lean    for the explanation: the pick's probability, landings in
//                    this part of the approach, and whether the airline's lean
//                    is what decided it
export function parAssessAt(par, airport, end, pos) {
  const grp = end ? parGroups(airport).get(end) : null;
  if (!grp) return null;
  const K = grp.ends.length;
  const gm = par?.g?.[grp.key];
  const base = gm?.base || [];
  const nBase = sum(base);
  const cell = parCellKey(grp, pos.x, pos.y, pos.agl);
  const c = gm?.cells?.[cell];
  const nCell = c ? sum(c) : 0;
  const pc = grp.ends.map((_, i) => ((c?.[i] || 0) + ALPHA * ((base[i] || 0) + 1) / (nBase + K)) / (nCell + ALPHA));
  const al = airlineOf(pos.callsign);
  const a = al ? gm?.air?.[al] : null; // [landed on end 0, expected on end 0, landed on end 1, …]
  const sc = pc.map((v, i) => (a ? v * (a[2 * i] + S_AIR) / (a[2 * i + 1] + S_AIR) : v));
  let k = 0, kc = 0;
  for (let i = 1; i < K; i++) { if (sc[i] > sc[k]) k = i; if (pc[i] > pc[kc]) kc = i; }
  const view = nBase >= PAR_MIN_BASE;
  const est = establishedOn(grp, pos.x, pos.y, pos.track, pos.distNm);
  const pick = est || (view ? grp.ends[k] : end);
  return {
    g: grp.key, cell, al, pc: pc.map(r3), pick, eng: end, view, est: !!est,
    on: view && parOn(gm),
    prob: view && !est ? Math.round((100 * sc[k]) / (sum(sc) || 1)) : null,
    n: Math.round(nCell), nDir: Math.round(nBase), lean: view && !est && k !== kc,
  };
}

export function parAssess(par, airport, end, ac) {
  if (ac?.lat == null) return null;
  const p = toLocalNm(airport.lat, airport.lon, ac.lat, ac.lon);
  return parAssessAt(par, airport, end, { x: p.x, y: p.y, agl: ac.agl, track: ac.track, distNm: ac.distNm, callsign: ac.callsign });
}

// What a lock keeps of the assessment, to learn from at touchdown.
export function parRecord(pa) {
  if (!pa) return null;
  return { g: pa.g, cell: pa.cell, al: pa.al, pc: pa.pc, pick: pa.pick, eng: pa.eng, ...(pa.view ? { view: 1 } : {}) };
}

function halve(arr, cap, total = sum(arr)) {
  if (total > cap) for (let i = 0; i < arr.length; i++) arr[i] = r3(arr[i] / 2);
}

// Learn from one landing: `rec` from parRecord at lock, `actual` the runway it
// landed on. A landing in another direction teaches nothing about the
// parallels. Returns whether anything was learned.
export function learnPar(par, rec, actual) {
  if (!par?.g || !rec?.g || !actual) return false;
  const ends = rec.g.split('|');
  const i = ends.indexOf(actual);
  if (i < 0) return false;
  const K = ends.length;
  const gm = par.g[rec.g] || (par.g[rec.g] = { base: Array(K).fill(0), cells: {}, air: {}, score: [0, 0, 0] });
  gm.base[i] += 1;
  halve(gm.base, BASE_CAP);
  const c = gm.cells[rec.cell] || (gm.cells[rec.cell] = Array(K).fill(0));
  c[i] += 1;
  halve(c, CELL_CAP);
  // The airline's lean: where its flights landed against where their position
  // alone said they would.
  if (rec.al && Array.isArray(rec.pc) && rec.pc.length === K) {
    const a = gm.air[rec.al] || (gm.air[rec.al] = Array(2 * K).fill(0));
    for (let j = 0; j < K; j++) { a[2 * j] += j === i ? 1 : 0; a[2 * j + 1] = r3(a[2 * j + 1] + rec.pc[j]); }
    let landed = 0;
    for (let j = 0; j < K; j++) landed += a[2 * j];
    halve(a, AIR_CAP, landed);
  }
  // Live score, only for calls made with a view: learned pick vs geometric pick.
  if (rec.view) {
    const s = gm.score || (gm.score = [0, 0, 0]);
    s[0] += 1;
    if (rec.pick === actual) s[1] += 1;
    if (rec.eng === actual) s[2] += 1;
    halve(s, SCORE_CAP, s[0]);
  }
  return true;
}

// A copy of a seed (scripts/seed-parallels.mjs) to start learning from: its
// history, but no live score — the right to act is earned again here.
export function seedPar(seed) {
  if (!seed || seed.v !== PAR_VERSION || !seed.g) return emptyPar();
  const out = emptyPar();
  for (const [k, gm] of Object.entries(seed.g)) {
    out.g[k] = { base: [...gm.base], cells: structuredClone(gm.cells || {}), air: structuredClone(gm.air || {}), score: [0, 0, 0] };
  }
  return out;
}

// Per direction, for /api/health: whether it is in charge, how much history it
// has, and its live score against the geometric picks.
export function parSummary(par) {
  const out = {};
  for (const [k, gm] of Object.entries(par?.g || {})) {
    const [n, learned, engine] = gm.score || [0, 0, 0];
    out[k] = {
      on: parOn(gm), landings: Math.round(sum(gm.base || [])), scored: Math.round(n),
      learned: n ? Math.round((1000 * learned) / n) / 10 : null,
      geometry: n ? Math.round((1000 * engine) / n) / 10 : null,
    };
  }
  return out;
}
