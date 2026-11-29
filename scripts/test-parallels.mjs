// Parallel runways: the learned chooser (src/engine/parallels.js), its gate,
// the engine wiring, and a full worker tick (seeded model, lock, landing,
// learning) against an in-memory D1 with the network mocked.
//
//   node scripts/test-parallels.mjs

import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const realNow = Date.now;
let clock = Date.parse('2026-11-28T17:00:00Z');
Date.now = () => clock;

const { AIRPORTS } = await import('../src/data/airports.js');
const atc = await import('../src/engine/atc.js');
const { thresholds } = await import('../src/engine/departures.js');
const P = await import('../src/engine/parallels.js');
const { tickAirport } = await import('../worker/src/tracker.js');
const SEED = (await import('../worker/data/runway-seed.json')).default;

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!cond) failures++;
};

const R_NM = 3440.065, D = Math.PI / 180;
const JFK = AIRPORTS.KJFK;
const fromLocal = (x, y) => ({ lat: JFK.lat + y / (D * R_NM), lon: JFK.lon + x / (D * R_NM * Math.cos(JFK.lat * D)) });
const unit = (h) => ({ x: Math.sin(h * D), y: Math.cos(h * D) });
function end(e) {
  const t = thresholds(JFK).get(e);
  return { x: t.x, y: t.y, hdg: (Math.atan2(t.far.x - t.x, t.far.y - t.y) / D + 360) % 360, len: Math.hypot(t.far.x - t.x, t.far.y - t.y) };
}
// `toGo` nm out on the extended centre line of end `e`, shifted `side` nm to
// the right of it, at `agl` ft, tracking `trk` (default: the runway heading).
function inbound(id, callsign, e, toGo, { side = 0, agl = 318 * toGo, trk, gs = 170, vs = -600 } = {}) {
  const r = end(e), u = unit(r.hdg);
  const x = r.x - u.x * toGo + u.y * side, y = r.y - u.y * toGo - u.x * side;
  return { id, callsign, ...fromLocal(x, y), altFt: Math.round(JFK.elevFt + agl), gs, track: trk ?? r.hdg, vs, onGround: false };
}
const local = (ac) => ({ x: (ac.lon - JFK.lon) * D * R_NM * Math.cos(JFK.lat * D), y: (ac.lat - JFK.lat) * D * R_NM });
const pos = (ac, extra = {}) => ({ ...local(ac), agl: ac.altFt - JFK.elevFt, track: ac.track, distNm: Math.hypot(local(ac).x, local(ac).y), callsign: ac.callsign, ...extra });

// ------------------------------------------------------------------ groups ---
{
  const g = P.parGroups(JFK);
  const keys = [...new Set([...g.values()].map((x) => x.key))].sort();
  check('JFK: four directions of parallels', JSON.stringify(keys) === JSON.stringify(['04L|04R', '13L|13R', '22L|22R', '31L|31R']), keys.join(' '));
  check('31R and 31L share a group; 31R is not grouped with 13L', g.get('31R') === g.get('31L') && g.get('31R') !== g.get('13L'));
  const lax = [...new Set([...P.parGroups(AIRPORTS.KLAX).values()].map((x) => x.key))].sort();
  check('Los Angeles: all four west-flow runways in one group', lax.includes('24L|24R|25L|25R') && lax.includes('06L|06R|07L|07R'), lax.join(' '));
  const g31 = g.get('31R');
  check('JFK 31L/31R: established within 0.3 nm of a centre line', Math.abs(g31.tol - 0.3) < 1e-9, g31.tol.toFixed(3));
  check('JFK 04L/04R (0.49 nm apart): within a third of the gap', g.get('04R').tol > 0.15 && g.get('04R').tol < 0.17, g.get('04R').tol.toFixed(3));
}

// ---------------------------------------------------------------- the grid ---
{
  const g31 = P.parGroups(JFK).get('31R');
  const on31R = inbound('x', 'X', '31R', 13, { agl: 3000 });
  const on31L = inbound('y', 'Y', '31L', 13, { agl: 2000 });
  const k1 = P.parCellKey(g31, local(on31R).x, local(on31R).y, 3000);
  const k2 = P.parCellKey(g31, local(on31L).x, local(on31L).y, 2000);
  check('31R centre line, 3,000 ft, ~14 nm to go → right of centre, 2,500–3,500 ft band', k1 === '6.2.2', k1);
  check('31L centre line, 2,000 ft → left of centre, 1,500–2,500 ft band', k2 === '4.1.2', k2);
  check('airline from the callsign', P.airlineOf('DAL1419') === 'DAL' && P.airlineOf('EDV5123') === 'EDV');
  check('no airline for private or bare callsigns', P.airlineOf('N123AB') === null && P.airlineOf('JBU') === null && P.airlineOf(null) === null);
}

// ------------------------------------------------------------ learn + judge ---
// A table taught the JFK pattern: flights joining 31L held at 2,000 ft on the
// south-west side; everyone at 3,000 ft lands 31R; Delta leans to 31L.
const lowSW = inbound('l', 'AAL1', '31L', 13, { agl: 2000 });        // cell 4.1.2
const midSW = inbound('m', 'AAL2', '31L', 13, { agl: 3000, side: -0.3 }); // cell 3.2.2-ish
function taught() {
  const par = P.emptyPar();
  const g31 = P.parGroups(JFK).get('31R');
  const teach = (ac, actual, n, callsign = 'AAL9') => {
    for (let i = 0; i < n; i++) {
      const pa = P.parAssessAt(par, JFK, '31L', pos(ac, { callsign, track: null }));
      P.learnPar(par, P.parRecord(pa), actual);
    }
  };
  teach(lowSW, '31L', 70); teach(lowSW, '31R', 30);
  teach(midSW, '31R', 140); teach(midSW, '31L', 10);
  // A near-even part of the approach (a little more 31R) where the airline
  // tells them apart: Delta's flights land 31L, JetBlue's 31R.
  const even = inbound('e', 'X', '31R', 15, { agl: 4000, side: -2 });
  for (let i = 0; i < 30; i++) { teach(even, '31L', 1, 'DAL100'); teach(even, '31R', 1, 'JBU100'); }
  teach(even, '31R', 4, 'JBU100');
  // Teaching crossed the 200-landing mark, after which its calls were scored
  // as if live: start the live score from zero, as a seeded tracker does.
  par.g['31L|31R'].score = [0, 0, 0];
  return { par, g31, even };
}
{
  const empty = P.emptyPar();
  const pa0 = P.parAssessAt(empty, JFK, '31L', pos(lowSW));
  check('no history: no view, the geometric runway stands', pa0 && !pa0.view && pa0.pick === '31L' && !pa0.on);
  check('a runway with no parallel… none at JFK, but a non-runway end is ignored', P.parAssessAt(empty, JFK, '99X', pos(lowSW)) === null);

  const { par, even } = taught();
  const gm = par.g['31L|31R'];
  check('history kept per direction', gm && Math.round(gm.base[0] + gm.base[1]) === 314, JSON.stringify(gm?.base));
  const a1 = P.parAssessAt(par, JFK, '31L', pos(lowSW));
  check('low on the south-west side: 31L (70% of such landings)', a1.view && a1.pick === '31L' && a1.prob >= 60 && a1.prob <= 75, `${a1.pick} ${a1.prob}%`);
  const a2 = P.parAssessAt(par, JFK, '31L', pos(midSW));
  check('same side but at 3,000 ft: 31R, although 31L\'s centre line is nearer', a2.pick === '31R' && a2.eng === '31L', `${a2.pick} ${a2.prob}%`);
  const dal = P.parAssessAt(par, JFK, '31R', pos(even, { callsign: 'DAL2201' }));
  const jbu = P.parAssessAt(par, JFK, '31R', pos(even, { callsign: 'JBU2201' }));
  check('an even part of the approach: Delta\'s lean decides 31L', dal.pick === '31L' && dal.lean === true, `${dal.pick} lean=${dal.lean}`);
  check('…and JetBlue\'s 31R', jbu.pick === '31R', jbu.pick);
  check('not in charge before it has been scored live', !a1.on && !P.parOn(gm));
  check('another direction teaches the parallels nothing', P.learnPar(par, P.parRecord(a1), '22L') === false && Math.round(gm.base[0] + gm.base[1]) === 314);

  // The gate: 50 live calls with a view, learned ahead of geometry.
  const s0 = P.parSummary(par)['31L|31R'];
  check('summary before any live score', s0.on === false && s0.scored === 0 && s0.learned === null, JSON.stringify(s0));
  const rec = (pick, eng) => ({ g: '31L|31R', cell: '0.0.0', al: null, pc: [0.5, 0.5], pick, eng, view: 1 });
  for (let i = 0; i < 49; i++) P.learnPar(par, rec('31R', '31L'), '31R');
  check('49 live calls: still not in charge', !P.parOn(gm));
  P.learnPar(par, rec('31R', '31L'), '31R');
  check('50 calls, learned ahead: in charge', P.parOn(gm) && P.parSummary(par)['31L|31R'].learned === 100);
  for (let i = 0; i < 51; i++) P.learnPar(par, rec('31R', '31L'), '31L');
  check('falls behind the geometric picks: hands back', !P.parOn(gm), JSON.stringify(gm.score));
  for (let i = 0; i < 500; i++) P.learnPar(par, { ...rec('31R', '31R'), cell: '9.9.9' }, '31R');
  check('a part of the approach remembers its last few hundred landings', gm.cells['9.9.9'][1] <= 400 && gm.cells['9.9.9'][1] > 190, `${gm.cells['9.9.9'][1]}`);

  const seeded = P.seedPar({ v: P.PAR_VERSION, g: par.g });
  check('seed: history copied, live score starts again', seeded.g['31L|31R'].score.join() === '0,0,0' && seeded.g['31L|31R'].base[1] === gm.base[1] && seeded.g['31L|31R'] !== gm);
  check('seed from another version: start empty', Object.keys(P.seedPar({ v: P.PAR_VERSION + 1, g: par.g }).g).length === 0);
  check('the bundled seed is JFK history at this version', SEED.hubs.KJFK.par.v === P.PAR_VERSION && Object.keys(SEED.hubs.KJFK.par.g).length === 4 && SEED.hubs.KJFK.rows > 1000);
}

// ----------------------------------------------------------- engine wiring ---
const wx = { windDir: 300, windKt: 12 };
function annotate(tracks, eopts) {
  const base = atc.allocateRunways(JFK, wx);
  let ann = atc.annotateAircraft(tracks, JFK, base, {}, () => 0, null, eopts);
  const obs = atc.inferActiveArrivals(ann, JFK);
  const rw = obs.size ? atc.allocateRunways(JFK, wx, obs) : base;
  ann = atc.annotateAircraft(tracks, JFK, rw, {}, () => 0, null, eopts);
  return { ann, rw };
}
{
  // Both 31s in use (someone on each final), and a flight 13 nm out on the
  // south-west side at 3,000 ft: geometry says 31L, history says 31R.
  const traffic = [
    inbound('fR', 'JBU1', '31R', 5), inbound('fL', 'DAL1', '31L', 5),
    { ...midSW, id: 'x1', callsign: 'AAL77' },
  ];
  const { par } = taught();
  const plain = annotate(traffic).ann.find((a) => a.id === 'x1');
  check('scenario: 31L and 31R both active, the flight is on approach', plain.phase === 'APPROACH' && plain.runway === '31L', `${plain.phase} ${plain.runway}`);
  const off = annotate(traffic, { par }).ann.find((a) => a.id === 'x1');
  check('chooser not in charge: geometric 31L kept, learned 31R recorded', off.runway === '31L' && off.par?.pick === '31R' && off.par.eng === '31L' && !off.par.on);
  const gm = par.g['31L|31R'];
  gm.score = [60, 55, 40];
  const on = annotate(traffic, { par }).ann;
  const x = on.find((a) => a.id === 'x1');
  check('chooser in charge: moved to 31R', x.runway === '31R' && x.par.on, x.runway);
  check('…and sequenced behind 31R\'s traffic', x.seqRwy === 2 && on.find((a) => a.id === 'fR').seqRwy === 1, `${x.seqRwy}`);
  const est = on.find((a) => a.id === 'fL');
  check('a flight established on the 31L final keeps 31L', est.runway === '31L' && est.par?.est === true, `${est.runway} est=${est.par?.est}`);
}

// ------------------------------------------------------- worker, full ticks ---
class MockD1 {
  constructor() { this.state = new Map(); this.model = new Map(); this.samples = []; this.landings = []; this.stats = new Map(); }
  prepare(sql) {
    const db = this;
    return {
      sql, args: [],
      bind(...a) { this.args = a; return this; },
      async first() { return db.read(this.sql, this.args); },
      async all() { const r = db.read(this.sql, this.args); return { results: Array.isArray(r) ? r : r ? [r] : [] }; },
      async run() { db.write(this); return { success: true }; },
    };
  }
  async batch(stmts) { for (const s of stmts) this.write(s); return stmts.map(() => ({ success: true })); }
  read(sql, a) {
    if (sql.startsWith('SELECT * FROM model WHERE icao=?')) return this.model.get(a[0]) || null;
    if (sql.startsWith('SELECT data_json FROM state WHERE icao=?')) return this.state.has(a[0]) ? { data_json: this.state.get(a[0]) } : null;
    if (sql.startsWith('SELECT COUNT(*) k FROM samples')) return { k: 0 };
    if (sql.startsWith('SELECT * FROM predictions')) return [];
    throw new Error(`unmocked read: ${sql}`);
  }
  write({ sql, args: a }) {
    if (sql.includes('INSERT INTO state')) this.state.set(a[0], a[1]);
    else if (sql.includes('INSERT INTO model')) this.model.set(a[0], { icao: a[0], rwy_json: a[1], eta_ema: a[2], eta_n: a[3], landings: a[4], samples: a[5] });
    else if (sql.includes('INSERT INTO samples')) this.samples.push(a);
    else if (sql.includes('INSERT INTO landings')) this.landings.push({ callsign: a[3], items: JSON.parse(a[4]) });
    else if (sql.includes('INSERT INTO stats')) { const k = `${a[0]}|${a[1]}`; const s = this.stats.get(k) || { n: 0, c: 0 }; s.n += a[2]; s.c += a[3]; this.stats.set(k, s); }
    else if (sql.startsWith('DELETE FROM predictions')) { /* legacy cleanup */ }
    else throw new Error(`unmocked write: ${sql}`);
  }
}
{
  const db = new MockD1();
  const env = { DB: db, ADSBLOL_API_KEY: 'sk-test' };
  let traffic = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('aviationweather.gov')) return new Response(JSON.stringify([{ icaoId: 'KJFK', wdir: 300, wspd: 12, visib: '10+', clouds: [], fltCat: 'VFR', temp: 9, altim: 1020 }]), { status: 200 });
    if (u.includes('adsb')) {
      return new Response(JSON.stringify({ ac: traffic.map((t) => ({ hex: t.id, flight: t.callsign, lat: t.lat, lon: t.lon, alt_baro: t.onGround ? 'ground' : t.altFt, gs: t.gs, track: t.track, baro_rate: t.vs, category: 'A3', t: 'A320', seen_pos: 0 })) }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const tick = async (tracks) => { traffic = tracks; return tickAirport(env, 'KJFK'); };
  try {
    let out = await tick([inbound('w1', 'DAL455', '31R', 12, { agl: 3000 }), inbound('w2', 'JBU9', '31R', 5)]);
    check('worker: locks on the first tick', out.locked >= 1, JSON.stringify({ locked: out.locked }));
    check('worker: health lists each direction, none in charge yet', out.par && out.par['31L|31R']?.on === false && out.par['31L|31R'].scored === 0 && out.par['31L|31R'].landings > 200, JSON.stringify(out.par?.['31L|31R']));
    const rec = JSON.parse(db.state.get('open:KJFK')).arr.w1;
    check('worker: the lock keeps both calls and the context to learn from', rec?.par?.g === '31L|31R' && rec.par.eng === '31R' && rec.par.view === 1 && rec.par.pc?.length === 2 && rec.par.al === 'DAL', JSON.stringify(rec?.par));
    clock += 120e3;
    await tick([inbound('w1', 'DAL455', '31R', 3), inbound('w2', 'JBU9', '31R', 0.5, { agl: 120, gs: 130 })]);
    clock += 120e3;
    const r = end('31R'), u = unit(r.hdg), p = fromLocal(r.x + u.x * r.len * 0.6, r.y + u.y * r.len * 0.6);
    out = await tick([{ id: 'w1', callsign: 'DAL455', lat: p.lat, lon: p.lon, altFt: 0, gs: 40, track: r.hdg, vs: 0, onGround: true }]);
    check('worker: landing graded', out.graded >= 1, JSON.stringify({ graded: out.graded }));
    const m = JSON.parse(db.model.get('KJFK').rwy_json).par;
    check('worker: the model was seeded from history and kept learning', m?.v === P.PAR_VERSION && Math.round(m.g['31L|31R'].base[1]) > Math.round(SEED.hubs.KJFK.par.g['31L|31R'].base[1]), JSON.stringify(m?.g['31L|31R'].base));
    check('worker: its live score counts the landing', m.g['31L|31R'].score[0] >= 1, JSON.stringify(m.g['31L|31R'].score));
    const f = JSON.parse(db.samples.find((s) => s[3] === 'DAL455')[7]);
    check('worker: the training row records the geometric pick and which call was used', f.rwy_geo === '31R' && f.rwy_by === 'geometry' && typeof f.trk === 'number', JSON.stringify({ rwy_geo: f.rwy_geo, rwy_by: f.rwy_by, trk: f.trk }));
    const flow = JSON.parse(db.model.get('KJFK').rwy_json).flow;
    check('worker: the recent touchdowns go out with the model', Array.isArray(flow) && flow.length === 2 && flow.every(([rwy, ts]) => rwy === '31R' && ts <= clock), JSON.stringify(flow));
  } finally {
    globalThis.fetch = realFetch;
  }
}

Date.now = realNow;
if (failures) { console.error(`\n${failures} parallel-runway check(s) failed`); process.exit(1); }
console.log('\nAll parallel-runway checks passed');
