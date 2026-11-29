// Seed the learned runway choosers — landing direction (src/engine/directions.js)
// and parallel runway (src/engine/parallels.js) — from the tracker's graded
// history: every landing whose runway was read off its track, replayed in time
// order through the same code the tracker learns with live. Each lock is
// assessed only from landings that had already happened (the directions in use
// from the touchdowns of the 20 minutes before it), each landing is learned when
// it touched down. Writes worker/data/runway-seed.json, which a hub's model
// starts from (the live scores, and so the right to act, start at zero).
//
//   node scripts/seed-runways.mjs                       # KJFK, from the public export
//   node scripts/seed-runways.mjs KJFK --from rows.jsonl
//
// Rows come from /api/dataset.jsonl (ODbL 1.0), paged with a pause between
// pages. Helicopters are left out, as the engine now leaves them out. Prints the
// replay's own scorecard — the learned calls against the geometric ones the
// tracker graded — so a seed is never written blind.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AIRPORTS } from '../src/data/airports.js';
import { isRotorcraft } from '../src/engine/wake.js';
import { emptyPar, parAssessAt, parRecord, learnPar } from '../src/engine/parallels.js';
import { emptyDir, dirAssess, dirRecord, learnDir, directionsInUse, dirGroups, RECENT_MS } from '../src/engine/directions.js';

const OUT = fileURLToPath(new URL('../worker/data/runway-seed.json', import.meta.url));
const TRACKER = process.env.TRACKER_URL || 'https://naventra-tracker.rianfernando.workers.dev';
const UA = 'Naventra/1.0 (+https://naventra.rianfernando.com; non-commercial portfolio)';
const D = Math.PI / 180;

const args = process.argv.slice(2);
const fromIdx = args.indexOf('--from');
const fromFile = fromIdx >= 0 ? args[fromIdx + 1] : null;
const hubs = args.filter((a, i) => /^[A-Z]{4}$/.test(a) && i !== fromIdx + 1);
if (!hubs.length) hubs.push('KJFK');

async function fetchRows(icao) {
  const rows = [];
  let before = null;
  for (let page = 0; page < 50; page++) {
    const u = `${TRACKER}/api/dataset.jsonl?icao=${icao}&limit=20000${before ? `&before=${before}` : ''}`;
    const res = await fetch(u, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`${u} → HTTP ${res.status}`);
    const lines = (await res.text()).split('\n').filter(Boolean);
    for (const l of lines) rows.push(JSON.parse(l));
    before = res.headers.get('X-Next-Before');
    if (!before || !lines.length) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return rows;
}

// When the prediction was locked: the raw ETA (touchdown − its error) less the
// engine's inbound ETA from the lock-time distance and speed (atc.js).
function lockTsOf(r) {
  const etaMin = (r.dist_nm / Math.max(95, (r.gs_kt + 145) / 2)) * 60;
  return r.land_ts - (r.eta_err_sec ?? 0) * 1000 - etaMin * 60000;
}

function replay(icao, rows) {
  const airport = AIRPORTS[icao];
  const groups = dirGroups(airport);
  const par = emptyPar();
  const dir = emptyDir();
  const usable = rows
    .filter((r) => r.icao === icao && r.actual_runway && r.pred_runway && r.land_ts && r.brg != null && r.dist_nm != null && r.gs_kt != null)
    .filter((r) => !isRotorcraft(r.type, null))
    .map((r) => ({ r, lockTs: lockTsOf(r) }))
    .sort((a, b) => a.lockTs - b.lockTs);
  // Every touchdown, in time order: the log the tracker keeps.
  const touchdowns = usable.map(({ r }) => ({ rwy: r.actual_runway, ts: r.land_ts })).sort((a, b) => a.ts - b.ts);
  let lo = 0, hi = 0;
  const pending = []; // [landTs, dirRec, parRec, actual] in landing order
  const score = { all: [0, 0, 0, 0, 0], recent: [0, 0, 0, 0, 0] }; // n, geometry rwy, learned rwy, geometry dir, learned dir
  const recentFrom = usable.length ? usable[usable.length - 1].lockTs - 40 * 86400000 : 0;
  for (const { r, lockTs } of usable) {
    while (pending.length && pending[0][0] <= lockTs) {
      const [, dr, pr, actual] = pending.shift();
      if (dr) learnDir(dir, airport, dr, actual);
      if (pr) learnPar(par, pr, actual);
    }
    while (hi < touchdowns.length && touchdowns[hi].ts < lockTs) hi++;
    while (lo < hi && touchdowns[lo].ts < lockTs - RECENT_MS) lo++;
    const inUse = directionsInUse(airport, touchdowns.slice(lo, hi), lockTs);
    // The geometric pick: recorded as rwy_geo since the choosers went live (the
    // graded pred_runway may be a learned one); before that, the graded call.
    const geo = r.rwy_geo || r.pred_runway;
    const da = groups.has(geo) ? dirAssess(dir, airport, geo, { brgFromField: r.brg, distNm: r.dist_nm, agl: r.agl_ft }, inUse) : null;
    const end1 = da ? da.end : geo;
    const pa = parAssessAt(par, airport, end1, {
      x: r.dist_nm * Math.sin(r.brg * D), y: r.dist_nm * Math.cos(r.brg * D),
      agl: r.agl_ft, track: null, distNm: r.dist_nm, callsign: r.callsign,
    });
    const learned = pa ? pa.pick : end1;
    const dirOf = (e) => groups.get(e)?.key;
    for (const s of [score.all, ...(lockTs >= recentFrom ? [score.recent] : [])]) {
      s[0] += 1;
      s[1] += geo === r.actual_runway ? 1 : 0;
      s[2] += learned === r.actual_runway ? 1 : 0;
      s[3] += dirOf(geo) === dirOf(r.actual_runway) ? 1 : 0;
      s[4] += dirOf(learned) === dirOf(r.actual_runway) ? 1 : 0;
    }
    const item = [r.land_ts, dirRecord(da), parRecord(pa), r.actual_runway];
    let i = pending.length;
    while (i > 0 && pending[i - 1][0] > item[0]) i--;
    pending.splice(i, 0, item);
  }
  for (const [, dr, pr, actual] of pending) {
    if (dr) learnDir(dir, airport, dr, actual);
    if (pr) learnPar(par, pr, actual);
  }
  for (const gm of Object.values(par.g)) gm.score = [0, 0, 0];
  dir.score = [0, 0, 0];
  const pct = (s, k) => (s[0] ? ((100 * s[k]) / s[0]).toFixed(1) : '—');
  console.log(`${icao}: ${usable.length} graded landings replayed (helicopters left out)`);
  for (const [name, s] of [['all', score.all], ['last 40 days', score.recent]]) {
    console.log(`  ${(name + ':').padEnd(14)} runway ${pct(s, 1)}% → ${pct(s, 2)}%   direction ${pct(s, 3)}% → ${pct(s, 4)}%   (${s[0]})`);
  }
  for (const [k, byRegion] of Object.entries(dir.c)) console.log(`  direction ${k.padEnd(10)} regions ${Object.keys(byRegion).length}`);
  for (const [k, gm] of Object.entries(par.g)) {
    console.log(`  parallels ${k.padEnd(10)} split ${gm.base.map((v) => Math.round(v)).join('/')}  cells ${Object.keys(gm.cells).length}  airlines ${Object.keys(gm.air).length}`);
  }
  const ts = usable.map((u) => u.r.land_ts);
  return {
    rows: usable.length,
    first: ts.length ? new Date(Math.min(...ts)).toISOString().slice(0, 10) : null,
    last: ts.length ? new Date(Math.max(...ts)).toISOString().slice(0, 10) : null,
    dir, par,
  };
}

const out = { generatedAt: new Date().toISOString(), source: `${TRACKER}/api/dataset.jsonl (ODbL 1.0)`, hubs: {} };
for (const icao of hubs) {
  if (!AIRPORTS[icao]) throw new Error(`unknown airport ${icao}`);
  const rows = fromFile
    ? readFileSync(fromFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : await fetchRows(icao);
  out.hubs[icao] = replay(icao, rows);
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(out)}\n`);
console.log(`wrote ${OUT} (${(JSON.stringify(out).length / 1024).toFixed(1)} KB)`);
