// Bauformen und Lackierungen der 3D-Fahrzeuge.
// Die Formen sind vereinfachte Nachbildungen der Fahrzeugfamilien, keine exakten Modelle.

import type { Trip } from './data';
import { hex } from './sun';

type V3 = [number, number, number];
export type Band = 'under' | 'body' | 'stripe' | 'glass';

export interface Spec {
  /** Wagenlänge und Lücke zwischen den Wagen in Metern */
  car: number;
  gap: number;
  /** halbe Breite */
  hw: number;
  /** Seitenwand von unten nach oben: [Höhe, Band unterhalb dieser Höhe]; der erste Eintrag ist die Unterkante */
  sides: [number, Band][];
  roof: number;
  /** Länge der verjüngten Zugspitze (0 = stumpf) */
  nose: number;
  /** Türmitten als Anteil der Wagenlänge */
  doors: number[];
  /** Faltenbalg zwischen den Wagen (Gliederzüge, Trams, Gelenkbusse) */
  bellows: boolean;
  bogies: boolean;
  /** Wagen mit Stromabnehmer (negativ = vom Zugende gezählt) */
  panto: number[];
  /** vorderster Wagen ist eine Lokomotive */
  loco: boolean;
  /** Zuglänge in Metern */
  length: number;
}

export interface Livery { body: V3; stripe: V3; door: V3; nose: V3 }

const SINGLE: [number, Band][] = [[0.5, 'under'], [0.95, 'under'], [1.35, 'stripe'], [1.75, 'body'], [2.75, 'glass'], [3.5, 'body']];
const DOUBLE: [number, Band][] = [[0.35, 'under'], [0.7, 'under'], [1.05, 'stripe'], [1.25, 'body'], [2.1, 'glass'], [2.75, 'body'], [3.6, 'glass'], [4.2, 'body']];
const TRAM: [number, Band][] = [[0.3, 'under'], [0.6, 'under'], [1.05, 'stripe'], [1.2, 'body'], [2.45, 'glass'], [3.1, 'body']];
const BUS: [number, Band][] = [[0.3, 'under'], [0.55, 'under'], [1.0, 'stripe'], [1.1, 'body'], [2.3, 'glass'], [2.9, 'body']];

const base: Spec = {
  car: 26, gap: 0.5, hw: 1.45, sides: SINGLE, roof: 3.95, nose: 2.5, doors: [0.14, 0.86],
  bellows: false, bogies: true, panto: [0], loco: false, length: 150,
};
const spec = (o: Partial<Spec>): Spec => ({ ...base, ...o });
const emu = (o: Partial<Spec>): Spec => spec({ car: 18, gap: 0.6, bellows: true, doors: [0.5], nose: 3, panto: [1], ...o });
const dosto = (o: Partial<Spec>): Spec => spec({ sides: DOUBLE, roof: 4.6, car: 25.5, doors: [0.2, 0.8], gap: 0.6, bellows: true, ...o });

export const SPECS: Record<string, Spec> = {
  // Fernverkehr SBB
  fvdosto: dosto({ nose: 4.5, panto: [1, -2], length: 200 }),
  ic2000: dosto({ car: 26.8, loco: true, nose: 2.2, bellows: false, gap: 0.5, doors: [0.1, 0.9], length: 265 }),
  giruno: emu({ car: 18.4, nose: 6, panto: [2, -3], length: 202 }),
  astoro: spec({ car: 26.7, nose: 6.5, bellows: true, panto: [2, -3], length: 187 }),
  icn: spec({ car: 26.9, nose: 5.5, bellows: true, panto: [1, -2], length: 189 }),
  ewiv: spec({ car: 26.4, loco: true, nose: 2.2, doors: [0.08, 0.92], length: 250 }),
  re420: spec({ car: 24, loco: true, nose: 1.5, doors: [0.08, 0.92], length: 140 }),
  // Regional- und S-Bahn-Verkehr
  kiss: dosto({ nose: 3.5, panto: [0, -1], length: 150 }),
  dtz: dosto({ nose: 3, panto: [0], length: 100 }),
  dpz: dosto({ loco: true, nose: 1.8, bellows: false, car: 26, length: 100 }),
  flirt: emu({ length: 74 }),
  domino: spec({ car: 25, nose: 1.6, length: 100 }),
  gtw_sbb: emu({ car: 13.5, length: 54 }),
  thurbo: emu({ car: 13.5, length: 54 }),
  regiolis: emu({ length: 72 }),
  // internationale Züge
  tgv: dosto({ car: 18.7, nose: 6.5, doors: [0.5], roof: 4.3, length: 200 }),
  ice4: spec({ car: 28.7, nose: 5.5, bellows: true, panto: [1, -2], length: 346 }),
  railjet: spec({ car: 26.5, loco: true, nose: 2.5, doors: [0.08, 0.92], length: 205 }),
  // andere Bahnen (typisches Fahrzeug)
  bls: emu({ length: 105 }),
  sob: emu({ car: 18.7, nose: 4, length: 150 }),
  rbs: emu({ car: 15, hw: 1.33, length: 60 }),
  zb: emu({ car: 18, hw: 1.33, length: 126 }),
  rhb: emu({ car: 19, hw: 1.33, length: 76 }),
  // Nahverkehr Bern
  tram: spec({ car: 8.4, gap: 0.6, hw: 1.15, sides: TRAM, roof: 3.45, nose: 1.8, doors: [0.5], bellows: true, panto: [2], length: 42 }),
  bus: spec({ car: 9, gap: 0.7, hw: 1.27, sides: BUS, roof: 3.1, nose: 0, doors: [0.5], bellows: true, bogies: false, panto: [], length: 18.7 }),
  // Rückfall nach Zuggattung
  fern: spec({ car: 26.4, loco: true, nose: 2.2, doors: [0.08, 0.92], length: 240 }),
  regio: emu({ length: 100 }),
};

const livery = (body: string, stripe: string, door: string, nose: string): Livery =>
  ({ body: hex(body), stripe: hex(stripe), door: hex(door), nose: hex(nose) });

const SBB_FV = livery('#f3f3f3', '#c8c9cc', '#d71920', '#d71920');
const SBB_REGIO = livery('#eeeeee', '#bfc3cc', '#d71920', '#d71920');
const ZVV = livery('#f1f1f1', '#24408e', '#24408e', '#24408e');
const BY_FAMILY: Record<string, Livery> = {
  fvdosto: SBB_FV, ic2000: SBB_FV, giruno: SBB_FV, astoro: SBB_FV, icn: SBB_FV, ewiv: SBB_FV, re420: SBB_FV,
  kiss: SBB_REGIO, flirt: SBB_REGIO, domino: SBB_REGIO, gtw_sbb: SBB_REGIO, dtz: ZVV, dpz: ZVV,
  thurbo: livery('#f0f0f0', '#5f2d86', '#8cc63f', '#f0f0f0'),
  regiolis: livery('#f0f0f0', '#c8102e', '#c8102e', '#c8102e'),
  tgv: livery('#dfe3e8', '#9a1b3a', '#dfe3e8', '#dfe3e8'),
  ice4: livery('#f4f4f4', '#ec0016', '#f4f4f4', '#f4f4f4'),
  railjet: livery('#8a1f2b', '#5a5a5a', '#8a1f2b', '#b3202e'),
};
const BY_OPERATOR: Record<string, Livery> = {
  SBB: SBB_REGIO,
  'BLS-bls': livery('#dfe3e3', '#9bcf3f', '#9bcf3f', '#9bcf3f'),
  THURBO: BY_FAMILY.thurbo,
  'SOB-sob': livery('#b8763a', '#a5682f', '#e3e3e3', '#b8763a'),
  RBS: livery('#e85b0e', '#f0f0f0', '#f0f0f0', '#e85b0e'),
  ZB: livery('#f0f0f0', '#c8102e', '#c8102e', '#c8102e'),
  RhB: livery('#d4001a', '#b80016', '#a80016', '#d4001a'),
  'SVB Auto': livery('#c8102e', '#a80d26', '#7d0a1d', '#c8102e'),
  PAG: livery('#ffcc00', '#f2c100', '#d9ad00', '#ffcc00'),
  'RBS Auto': livery('#e85b0e', '#d4520c', '#b3440a', '#e85b0e'),
  // weitere grosse Stadtbetriebe (Trams und Busse)
  VBZ: livery('#f1f2f3', '#1d5aa6', '#1d5aa6', '#1d5aa6'),
  BVB: livery('#4f9a3a', '#3f7f2e', '#2f6322', '#4f9a3a'),
  VBL: livery('#1f6fb5', '#185a94', '#134a7a', '#1f6fb5'),
};
const DEFAULT_LIVERY = livery('#e4e6e8', '#9aa3ad', '#7f8a96', '#e4e6e8');
const OPERATOR_FAMILY: Record<string, string> = { 'BLS-bls': 'bls', THURBO: 'thurbo', 'SOB-sob': 'sob', RBS: 'rbs', ZB: 'zb', RhB: 'rhb' };
const LONG_DISTANCE = new Set(['IC', 'IR', 'EC', 'ICE', 'RJX', 'RJ', 'NJ', 'TGV', 'PE']);
/** Zuglänge je Gattung, wo kein Fahrzeugtyp bekannt ist */
const CATEGORY_LENGTH: Record<string, number> = { IC: 300, ICE: 350, EC: 250, TGV: 200, RJX: 205, RJ: 205, NJ: 250, IR: 250, RE: 150, S: 100, R: 75 };

/** Bauform und Lackierung für eine Fahrt. */
export function vehicle3d(t: Trip): { spec: Spec; livery: Livery } {
  if (t.m === 1) return { spec: SPECS.tram, livery: BY_OPERATOR[t.o] ?? BY_OPERATOR['SVB Auto'] };
  if (t.m === 2) return { spec: SPECS.bus, livery: BY_OPERATOR[t.o] ?? BY_OPERATOR['SVB Auto'] };
  const family = t.v ?? OPERATOR_FAMILY[t.o];
  if (family && SPECS[family]) {
    let spec = SPECS[family];
    // Ist die tatsächliche Wagenreihung bekannt, gelten deren Länge und Wagenzahl.
    const real = t.fo?.[0];
    if (real && real.length > 20 && real.cars.length) spec = { ...spec, length: real.length, car: real.length / real.cars.length };
    return { spec, livery: BY_FAMILY[family] ?? BY_OPERATOR[t.o] ?? DEFAULT_LIVERY };
  }
  const long = LONG_DISTANCE.has(t.c);
  const fallback = long ? SPECS.fern : SPECS.regio;
  return {
    spec: { ...fallback, length: CATEGORY_LENGTH[t.c] ?? fallback.length },
    livery: BY_OPERATOR[t.o] ?? (long && t.o === 'SBB' ? SBB_FV : DEFAULT_LIVERY),
  };
}
