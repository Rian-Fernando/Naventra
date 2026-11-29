// Landing direction: the learned chooser for airports landing more than one
// way at once (src/engine/directions.js), its gate, the engine wiring, rotorcraft
// known by type, and a full worker tick against an in-memory D1 with the
// network mocked.
//
//   node scripts/test-directions.mjs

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
let clock = Date.parse('2026-11-29T15:00:00Z');
Date.now = () => clock;

const { AIRPORTS } = await import('../src/data/airports.js');
const atc = await import('../src/engine/atc.js');
const { thresholds } = await import('../src/engine/departures.js');
const { regionKey } = await import('../src/engine/ownership.js');
const { isRotorcraft, HELI_TYPES } = await import('../src/engine/wake.js');
const Dm = await import('../src/engine/directions.js');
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
function onFinal(id, callsign, e, toGo, extra = {}) {
  const r = end(e), u = unit(r.hdg);
  const p = fromLocal(r.x - u.x * toGo, r.y - u.y * toGo);
  return { id, callsign, ...p, altFt: Math.round(JFK.elevFt + 318 * toGo), gs: 150, track: r.hdg, vs: -700, onGround: false, ...extra };
}
// `dist` nm out from the field on bearing `brg`, at `agl` ft, tracking `trk`.
function at(id, callsign, brg, dist, agl, trk, extra = {}) {
  return { id, callsign, ...fromLocal(dist * Math.sin(brg * D), dist * Math.cos(brg * D)), altFt: JFK.elevFt + agl, gs: 220, track: trk, vs: -500, onGround: false, ...extra };
}

// -------------------------------------------------------------- directions ---
{
  const g = Dm.dirGroups(JFK);
  const keys = [...new Set([...g.values()].map((x) => x.key))].sort();
  check('JFK: four landing directions, keyed like the parallel groups', JSON.stringify(keys) === '["04L|04R","13L|13R","22L|22R","31L|31R"]', keys.join(' '));
  const hnd = [...new Set([...Dm.dirGroups(AIRPORTS.RJTT).values()].map((x) => x.key))];
  check('Haneda: runways with no parallel are directions of their own', hnd.includes('04') && hnd.includes('23') && hnd.includes('16L|16R'), hnd.join(' '));
}
{
  const now = clock;
  const recent = [
    { rwy: '13L', ts: now - 5 * 60000 }, ['22L', now - 3 * 60000], ['22R', now - 19 * 60000],
    ['31R', now - 21 * 60000], ['99X', now - 60000], ['13L', now + 60000],
  ];
  const u = Dm.directionsInUse(JFK, recent, now);
  check('in use: touchdowns of the last 20 minutes, either record shape', u.has('13L|13R') && u.has('22L|22R') && !u.has('31L|31R'), [...u.keys()].join(' '));
  check('…counted per runway', u.get('22L|22R').n === 2 && u.get('22L|22R').ends['22R'] === 1 && u.get('13L|13R').ends['13L'] === 1);
  check('…ignoring unknown runways and anything not yet happened', u.get('13L|13R').n === 1);
}

// ------------------------------------------------------------ learn + judge ---
// Mixed 13L/22L operations: flights south-west of the field land 13L, flights
// north-east of it 22L.
const SW = regionKey(210, 14, 3000);
const NE = regionKey(40, 14, 3000);
function taught() {
  const dm = Dm.emptyDir();
  const rec = (region, eng) => ({ region, cands: [eng, eng === '22L|22R' ? '13L|13R' : '22L|22R'], pick: eng, eng });
  for (let i = 0; i < 40; i++) Dm.learnDir(dm, JFK, rec(SW, '22L|22R'), '13L');
  for (let i = 0; i < 38; i++) Dm.learnDir(dm, JFK, rec(NE, '22L|22R'), '22L');
  for (let i = 0; i < 2; i++) Dm.learnDir(dm, JFK, rec(NE, '22L|22R'), '13L');
  dm.score = [0, 0, 0]; // teaching is history, not a live score
  return dm;
}
{
  const dm = taught();
  const inUse = Dm.directionsInUse(JFK, [['13L', clock - 300e3], ['22L', clock - 200e3]], clock);
  const sw = Dm.dirAssess(dm, JFK, '22L', { brgFromField: 210, distNm: 14, agl: 3000 }, inUse);
  check('south-west of the field with 13L and 22L in use: 13L', sw.pick === '13L|13R' && sw.end === '13L' && sw.eng === '22L|22R' && sw.engEnd === '22L', JSON.stringify({ pick: sw.pick, end: sw.end }));
  check('…a real choice, explained from what was seen there', sw.choice && sw.rate >= 90 && sw.n === 40, `${sw.rate}% of ${sw.n}`);
  const ne = Dm.dirAssess(dm, JFK, '22L', { brgFromField: 40, distNm: 14, agl: 3000 }, inUse);
  check('north-east of it: 22L stands', ne.pick === '22L|22R' && ne.end === '22L');
  const solo = Dm.dirAssess(dm, JFK, '22L', { brgFromField: 210, distNm: 14, agl: 3000 }, Dm.directionsInUse(JFK, [['22L', clock - 200e3]], clock));
  check('only one direction in use: no choice, the engine\'s runway stands', !solo.choice && solo.end === '22L' && !solo.on);
  check('not in charge before it has been scored live', !sw.on && !Dm.dirOn(dm));
  check('a runway that isn\'t one of the airport\'s: no call', Dm.dirAssess(dm, JFK, '99X', { brgFromField: 1, distNm: 1, agl: 0 }, inUse) === null);

  // The gate: 30 live calls with a real choice, learned ahead of geometry.
  const t0 = JSON.stringify(dm.t);
  const one = { region: SW, cands: ['22L|22R'], pick: '22L|22R', eng: '22L|22R' };
  Dm.learnDir(dm, JFK, one, '22L');
  check('a call with no choice teaches, but is not scored', dm.score[0] === 0 && JSON.stringify(dm.t) !== t0);
  const choice = { region: SW, cands: ['22L|22R', '13L|13R'], pick: '13L|13R', eng: '22L|22R' };
  for (let i = 0; i < 29; i++) Dm.learnDir(dm, JFK, choice, '13L');
  check('29 live choices: still not in charge', !Dm.dirOn(dm));
  Dm.learnDir(dm, JFK, choice, '13R');
  check('30, learned ahead: in charge', Dm.dirOn(dm) && Dm.dirSummary(dm).learned === 100 && Dm.dirSummary(dm).geometry === 0, JSON.stringify(Dm.dirSummary(dm)));
  for (let i = 0; i < 31; i++) Dm.learnDir(dm, JFK, choice, '22L');
  check('falls behind geometry: hands back', !Dm.dirOn(dm), JSON.stringify(dm.score));
  for (let i = 0; i < 400; i++) Dm.learnDir(dm, JFK, { ...one, region: '0.0.0' }, '22L');
  check('a region remembers its last few hundred flights', dm.c['22L|22R']['0.0.0'][0] <= 300 && dm.c['22L|22R']['0.0.0'][0] > 140);
  const seeded = Dm.seedDir({ v: Dm.DIR_VERSION, t: dm.t, c: dm.c, score: [9, 9, 0] });
  check('seed: history copied, live score starts again', seeded.score.join() === '0,0,0' && seeded.c['13L|13R'][SW][0] === dm.c['13L|13R'][SW][0] && seeded.c !== dm.c);
  check('seed from another version: start empty', Object.keys(Dm.seedDir({ v: Dm.DIR_VERSION + 1, c: dm.c }).c).length === 0);
  check('the bundled seed has JFK\'s four directions', SEED.hubs.KJFK.dir.v === Dm.DIR_VERSION && Object.keys(SEED.hubs.KJFK.dir.c).length === 4);
}

// ----------------------------------------------------------- engine wiring ---
const wx = { windDir: 200, windKt: 10 };
function annotate(tracks, eopts) {
  const base = atc.allocateRunways(JFK, wx);
  let ann = atc.annotateAircraft(tracks, JFK, base, {}, () => 0, null, eopts);
  const obs = atc.inferActiveArrivals(ann, JFK);
  const rw = obs.size ? atc.allocateRunways(JFK, wx, obs) : base;
  ann = atc.annotateAircraft(tracks, JFK, rw, {}, () => 0, null, eopts);
  return { ann, rw };
}
{
  // 13L and 22L both in use (one flight on each final); a flight 14 nm
  // south-west at 3,000 ft heading north-east, the way Canarsie traffic comes in.
  const traffic = [
    onFinal('f13', 'JBU1', '13L', 4), onFinal('f22', 'DAL1', '22L', 4),
    at('x1', 'AAL77', 210, 14, 3000, 40),
  ];
  const recent = [['13L', clock - 5 * 60000], ['22L', clock - 3 * 60000]];
  const plain = annotate(traffic).ann.find((a) => a.id === 'x1');
  check('scenario: both in use, geometry puts the south-west flight on 22L', plain.phase === 'APPROACH' && plain.runway === '22L', `${plain.phase} ${plain.runway}`);
  const dm = taught();
  const off = annotate(traffic, { dir: dm, recent, now: clock }).ann.find((a) => a.id === 'x1');
  check('chooser not in charge: 22L kept, the learned 13L recorded', off.runway === '22L' && off.dirCall?.pick === '13L|13R' && off.dirCall.choice && !off.dirCall.on);
  dm.score = [40, 38, 12];
  const on = annotate(traffic, { dir: dm, recent, now: clock }).ann;
  const x = on.find((a) => a.id === 'x1');
  check('chooser in charge: the south-west flight goes to 13L', x.runway === '13L' && x.dirCall.on, x.runway);
  check('…and queues behind 13L\'s traffic', x.seqRwy === 2 && on.find((a) => a.id === 'f13').seqRwy === 1, `${x.seqRwy}`);
  // A flight lined up on the 22L final close in keeps it, whatever its region says.
  const est = onFinal('e22', 'UAL5', '22L', 5);
  const ePos = annotate([est]).ann[0];
  for (let i = 0; i < 40; i++) Dm.learnDir(dm, JFK, { region: regionKey(ePos.brgFromField, ePos.distNm, ePos.agl), cands: ['22L|22R', '13L|13R'], pick: '22L|22R', eng: '22L|22R' }, '13L');
  const kept = annotate([...traffic, est], { dir: dm, recent, now: clock }).ann.find((a) => a.id === 'e22');
  check('a flight established on the 22L final keeps 22L', kept.runway === '22L' && !kept.dirCall, `${kept.runway}`);
  const stale = annotate(traffic, { dir: dm, recent: [['13L', clock - 30 * 60000], ['22L', clock - 3 * 60000]], now: clock }).ann.find((a) => a.id === 'x1');
  check('13L\'s last landing 30 minutes ago: no longer in use, no switch', stale.runway === '22L' && !stale.dirCall.choice);
}

// ---------------------------------------------------------------- rotorcraft ---
{
  check('a Bell 407 is a helicopter by type alone', isRotorcraft('B407', null) && isRotorcraft(null, 'A7') && !isRotorcraft('A320', 'A3') && !isRotorcraft(null, null));
  const py = readFileSync(new URL('./train_model.py', import.meta.url), 'utf8').split('ROTORCRAFT = {')[1].split('}')[0];
  const pyTypes = new Set([...py.matchAll(/"([A-Z0-9]+)"/g)].map((m) => m[1]));
  check('the trainer leaves out exactly the same helicopter types', pyTypes.size === HELI_TYPES.size && [...HELI_TYPES].every((t) => pyTypes.has(t)), `${pyTypes.size} vs ${HELI_TYPES.size}`);
  // The Manhattan shuttle: low over Jamaica Bay heading for JFK, no category.
  const heli = at('h1', 'N69F', 290, 6, 600, 110, { type: 'B407', category: null, gs: 115, vs: 0 });
  const jet = onFinal('j1', 'JBU9', '31R', 6);
  const { ann } = annotate([heli, jet]);
  const h = ann.find((a) => a.id === 'h1');
  check('…never sequenced, no runway', h.heli && h.phase === 'ENROUTE' && h.runway == null && h.seq == null);
  check('…not an arrival in the KPIs, nor ahead of the jet', atc.computeKpis(ann, []).arrivals === 1 && ann.find((a) => a.id === 'j1').seqRwy === 1);
  const parked = { ...fromLocal(0.3, 0.2), id: 'h2', callsign: 'N69F', type: 'B407', category: null, altFt: 0, gs: 8, track: 0, vs: 0, onGround: true };
  const g = annotate([parked]).ann[0];
  check('…and on the ground at JFK, no departure runway', g.atField && g.runway == null && !g.depPlan);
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
    if (u.includes('aviationweather.gov')) return new Response(JSON.stringify([{ icaoId: 'KJFK', wdir: 200, wspd: 10, visib: '10+', clouds: [], fltCat: 'VFR', temp: 9, altim: 1020 }]), { status: 200 });
    if (u.includes('adsb')) {
      return new Response(JSON.stringify({ ac: traffic.map((t) => ({ hex: t.id, flight: t.callsign, lat: t.lat, lon: t.lon, alt_baro: t.onGround ? 'ground' : t.altFt, gs: t.gs, track: t.track, baro_rate: t.vs, category: t.category === undefined ? 'A3' : t.category, t: t.type || 'A320', seen_pos: 0 })) }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const tick = async (tracks) => { traffic = tracks; return tickAirport(env, 'KJFK'); };
  try {
    // 13L and 22L both landed on in the last few minutes (the tracker's own log).
    db.state.set('open:KJFK', JSON.stringify({ arr: {}, dep: {}, log: [{ id: 'p1', rwy: '13L', ts: clock - 6 * 60000 }, { id: 'p2', rwy: '22L', ts: clock - 4 * 60000 }] }));
    const sw = at('w1', 'JBU2902', 210, 14, 3000, 40);
    const heli = at('h1', 'N69F', 290, 6, 600, 110, { type: 'B407', category: null, gs: 115, vs: 0 });
    let out = await tick([sw, onFinal('f22', 'DAL7', '22L', 5), heli]);
    check('worker: the helicopter is not locked as an arrival', !JSON.parse(db.state.get('open:KJFK')).arr.h1);
    check('worker: health reports the direction chooser, not yet in charge', out.dir && out.dir.on === false && out.dir.scored === 0 && out.dir.directions === 4, JSON.stringify(out.dir));
    const rec = JSON.parse(db.state.get('open:KJFK')).arr.w1;
    check('worker: the lock records both directions in use', rec?.dirc?.cands?.length === 2 && rec.dirc.cands.includes('13L|13R') && rec.dirc.cands.includes('22L|22R') && rec.dirc.eng === '22L|22R', JSON.stringify(rec?.dirc));
    // It flies the Canarsie approach and lands on 13L.
    clock += 120e3;
    await tick([onFinal('w1', 'JBU2902', '13L', 2.5)]);
    clock += 120e3;
    const r = end('13L'), u = unit(r.hdg), p = fromLocal(r.x + u.x * r.len * 0.6, r.y + u.y * r.len * 0.6);
    out = await tick([{ id: 'w1', callsign: 'JBU2902', lat: p.lat, lon: p.lon, altFt: 0, gs: 40, track: r.hdg, vs: 0, onGround: true }]);
    check('worker: landing graded on 13L', out.graded >= 1 && db.landings.some((l) => l.callsign === 'JBU2902' && l.items.find((i) => i.cat === 'runway')?.actual === '13L'));
    const m = JSON.parse(db.model.get('KJFK').rwy_json).dir;
    check('worker: the seeded direction model learned the landing', m?.v === Dm.DIR_VERSION && m.t['13L|13R'][1] > SEED.hubs.KJFK.dir.t['13L|13R'][1], JSON.stringify(m?.t['13L|13R']));
    check('worker: and scored both calls on it', m.score[0] === 1 && m.score[2] === 0, JSON.stringify(m.score));
    check('worker: health shows the live score', out.dir.scored === 1 && out.dir.geometry === 0, JSON.stringify(out.dir));
  } finally {
    globalThis.fetch = realFetch;
  }
}

Date.now = realNow;
if (failures) { console.error(`\n${failures} direction check(s) failed`); process.exit(1); }
console.log('\nAll direction checks passed');
