// Pick a radar icon shape from the ADS-B emitter category (and type as a
// fallback). Keeps the browser 2D + 3D scopes drawing the same kind per track.
//
//  jet     — airliners / business jets (category A2–A5, or any with a type)
//  light   — light GA / props (category A1, B4)
//  heli    — rotorcraft (category A7)
//  glider  — sailplanes (category B1)
//  unknown — no category and no type (draw a neutral marker)

import { isRotorcraft } from '../engine/wake.js';

const LIGHT_TYPES = new Set([
  'C172', 'C152', 'C182', 'C206', 'C210', 'SR20', 'SR22', 'PA28', 'PA34', 'PA46',
  'DA40', 'DA42', 'BE36', 'BE58', 'P28A', 'P28R', 'AA5', 'DR40', 'PC12', 'TBM9',
  'C72R', 'M20P', 'RV', 'RV7', 'RV8', 'RV10',
]);

export function iconKind(ac) {
  const c = ac.category;
  if (isRotorcraft(ac.type, c)) return 'heli';
  if (c === 'B1') return 'glider';
  if (c === 'A1' || c === 'B4' || (ac.type && LIGHT_TYPES.has(ac.type))) return 'light';
  if (c === 'A2' || c === 'A3' || c === 'A4' || c === 'A5') return 'jet';
  if (ac.type) return 'jet';
  return 'unknown';
}
