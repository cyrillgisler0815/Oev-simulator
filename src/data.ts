import { vehicle3d } from './vehicles3d';

// Laden der aufbereiteten Daten und Geometrie-Hilfen für Streckenabschnitte.

export interface Stop { id: number; n: string; p: [number, number]; m?: number }

export interface FormationCar { n: number | null; t: string; l: number; c1: number; c2: number; r: boolean; f: boolean; b: boolean; x: boolean; s: string }
/** Tatsächliche Wagenreihung eines Zuges auf einem Abschnitt (Train Formation Service) */
export interface Formation { length: number; seats: number; cars: FormationCar[]; stops: { id: number; track: string }[] }

export interface Trip {
  id: string;
  l: string;            // Linie, z. B. "IC1"
  c: string;            // Kategorie, z. B. "IC"
  o: string;            // Betreiber
  nr: string;           // Zugnummer
  s: number[];          // Haltestellen-Indizes
  pa: number[];         // Soll-Ankunft (Sekunden seit Mitternacht)
  pd: number[];         // Soll-Abfahrt
  pr: number[];         // Abschnitts-Indizes zwischen den Halten
  da?: (number | null)[];
  dd?: (number | null)[];
  x?: 1;                // ganze Fahrt ausgefallen
  m?: number;           // Verkehrsmittel: 0/fehlend Zug, 1 Tram, 2 Bus
  v?: string;           // Fahrzeugfamilie (aus SBB-Jahresformation)
  vb?: string;          // Formationsbezeichnung
  fo?: Formation[] | null; // Wagenreihung: undefined = nicht abgefragt, null = keine Daten
  q?: number[];         // Haltekante je Halt (Index in Day.quays), -1 = unbekannt
  as?: number[];        // je Abschnitt: Zufahrt auf Einzelgleisen am Anfang (Index in approaches), -1 = keine
  ae?: number[];        // je Abschnitt: Zufahrt am Ende
  k?: string;           // Kachel, aus der eine Tram- oder Busfahrt geladen wurde
  // abgeleitet:
  aa: number[];         // Ist-Ankunft
  ad: number[];         // Ist-Abfahrt
  rt: boolean;          // Echtzeitdaten vorhanden
  start: number;
  end: number;
}

export interface Path { xy: Float64Array; cum: Float64Array; len: number }

export interface Day {
  date: string;
  stops: Stop[];
  trips: Trip[];
  byId: Map<string, Trip>;
  /** Haltekanten [lon, lat]: Züge halten auf dem Gleis daneben */
  quays: number[][];
  /** Gleisnummer je Haltekante ("7", "12"), leer wenn unbekannt */
  quayTracks: string[];
  /** Trams und Busse liegen in Kacheln (Grad lon/lat) und werden bei Bedarf nachgeladen. */
  cell: [number, number];
  chunks: Record<string, number>;
  loaded: Set<string>;
  /** Kachel wieder freigeben (ihre Fahrten verschwinden, Haltestellen bleiben) */
  unloadChunk(key: string): void;
  loadChunk(key: string): Promise<Trip[]>;
  path(pair: number, trip: Trip, seg: number): Path;
  tMin: number;
  tMax: number;
}

interface RawNetwork { edges: { p: number[]; o: string; t: number; g: string; tram?: 1 }[] }

const DEG = Math.PI / 180;
const M_PER_DEG = 111_320;

/** Distanz in Metern (für kurze Strecken genügt die ebene Näherung). */
export function metres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dx = (lon2 - lon1) * Math.cos(((lat1 + lat2) / 2) * DEG) * M_PER_DEG;
  const dy = (lat2 - lat1) * M_PER_DEG;
  return Math.hypot(dx, dy);
}

function makePath(xy: number[]): Path {
  const n = xy.length / 2;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + metres(xy[2 * i - 2], xy[2 * i - 1], xy[2 * i], xy[2 * i + 1]);
  }
  return { xy: Float64Array.from(xy), cum, len: cum[n - 1] };
}

/** Punkt und Fahrtrichtung in Distanz d entlang eines Pfades. */
export function pointAt(path: Path, d: number): { lon: number; lat: number; bearing: number } {
  const { xy, cum } = path;
  const n = cum.length;
  d = Math.max(0, Math.min(path.len, d));
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid; else hi = mid;
  }
  const span = cum[hi] - cum[lo] || 1;
  const f = (d - cum[lo]) / span;
  const x1 = xy[2 * lo], y1 = xy[2 * lo + 1], x2 = xy[2 * hi], y2 = xy[2 * hi + 1];
  const bearing = Math.atan2((x2 - x1) * Math.cos(y1 * DEG), y2 - y1) / DEG;
  return { lon: x1 + (x2 - x1) * f, lat: y1 + (y2 - y1) * f, bearing };
}

/** Stützpunkte des Pfades zwischen den Distanzen d0 < d1 (inklusive Endpunkte). */
export function slice(path: Path, d0: number, d1: number): number[][] {
  const out: number[][] = [];
  const a = pointAt(path, d0), b = pointAt(path, d1);
  out.push([a.lon, a.lat]);
  for (let i = 0; i < path.cum.length; i++) {
    if (path.cum[i] > d0 && path.cum[i] < d1) out.push([path.xy[2 * i], path.xy[2 * i + 1]]);
  }
  out.push([b.lon, b.lat]);
  return out;
}

/** Ist-Zeiten aus Soll-Zeiten und Verspätungen. Fehlende Messwerte übernehmen die letzte bekannte Verspätung. */
export function computeTimes(t: Trip): void {
  const n = t.s.length;
  t.rt = !!t.da;
  t.aa = new Array(n);
  t.ad = new Array(n);
  // Vor der ersten Messung gilt der erste gemessene Wert (bereits durchfahrene Halte fehlen im Live-Feed).
  let delay = [...(t.da ?? []), ...(t.dd ?? [])].find((v) => v != null) ?? 0;
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = t.da?.[i], d = t.dd?.[i];
    delay = a ?? delay;
    t.aa[i] = last = Math.max(t.pa[i] + delay, last + (i ? 20 : 0));
    delay = d ?? delay;
    t.ad[i] = last = Math.max(t.pd[i] + delay, last);
  }
  t.start = Math.min(t.pd[0], t.ad[0]) - 30;
  t.end = Math.max(t.pa[n - 1], t.aa[n - 1]) + 30;
}

export interface LivePayload {
  date: string;
  feedTime: number;
  now: number;
  cancelled: string[];
  trips: Record<string, [(number | null)[], (number | null)[]]>;
}

/** Überträgt die Live-Verspätungen auf die Fahrten des heutigen Fahrplans. */
export function applyLive(day: Day, live: LivePayload): number {
  let matched = 0;
  for (const t of day.trips) {
    const u = live.trips[t.id];
    if (u) { t.da = u[0]; t.dd = u[1]; matched++; } else { delete t.da; delete t.dd; }
    computeTimes(t);
  }
  for (const id of live.cancelled) { const t = day.byId.get(id); if (t) t.x = 1; }
  return matched;
}

/** grösster seitlicher Versatz (Meter), um einen Zug an sein Gleis zu schieben */
const MAX_SHIFT = 100;
const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * Seitlicher Abstand (Meter, links in Fahrtrichtung positiv) des Gleises an einer Haltekante zur Strecke,
 * gemessen auf den ersten bzw. letzten 700 m. Die Gleisachse liegt rund 1,7 m neben der Perronkante.
 */
function trackOffset(base: Path, quay: number[], atEnd: boolean): number {
  const { xy, cum } = base;
  const reach = Math.min(base.len, 700);
  let best = Infinity, side = 0;
  for (let i = 0; i < cum.length - 1; i++) {
    if (atEnd ? cum[i + 1] < base.len - reach : cum[i] > reach) continue;
    const kx = Math.cos(xy[2 * i + 1] * DEG) * M_PER_DEG;
    const ax = (xy[2 * i + 2] - xy[2 * i]) * kx, ay = (xy[2 * i + 3] - xy[2 * i + 1]) * M_PER_DEG;
    const px = (quay[0] - xy[2 * i]) * kx, py = (quay[1] - xy[2 * i + 1]) * M_PER_DEG;
    const t = Math.max(0, Math.min(1, (px * ax + py * ay) / (ax * ax + ay * ay || 1e-9)));
    const d = Math.hypot(px - ax * t, py - ay * t);
    if (d < best) { best = d; side = ax * py - ay * px > 0 ? 1 : -1; }
  }
  // Liegt die Haltekante weiter weg, passt die Netz-Mittellinie nicht zum Bahnhof (z. B. Bern, Basel SBB: der Knoten
  // liegt am Rand, die Strecke knickt dorthin ab). Ein so grosser Versatz liesse sich nicht sauber zeichnen.
  if (best > MAX_SHIFT) return 0;
  // Drittes Feld 1: Punkt liegt bereits auf der Gleisachse; sonst liegt sie rund 1,7 m Richtung Streckenmitte.
  return side * (quay[2] === 1 ? best : Math.max(0, best - 1.7));
}

/** Lage einer Haltekante entlang der Strecke (Meter ab Anfang), gesucht im Umkreis von 700 m um `at`. */
function alongTrack(p: Path, quay: number[], at: number): number | null {
  const { xy, cum } = p;
  let best = Infinity, pos = 0;
  for (let i = 0; i < cum.length - 1; i++) {
    if (cum[i + 1] < at - 700 || cum[i] > at + 700) continue;
    const kx = Math.cos(xy[2 * i + 1] * DEG) * M_PER_DEG;
    const ax = (xy[2 * i + 2] - xy[2 * i]) * kx, ay = (xy[2 * i + 3] - xy[2 * i + 1]) * M_PER_DEG;
    const px = (quay[0] - xy[2 * i]) * kx, py = (quay[1] - xy[2 * i + 1]) * M_PER_DEG;
    const t = Math.max(0, Math.min(1, (px * ax + py * ay) / (ax * ax + ay * ay || 1e-9)));
    const d = Math.hypot(px - ax * t, py - ay * t);
    if (d < best) { best = d; pos = cum[i] + (cum[i + 1] - cum[i]) * t; }
  }
  return best < MAX_SHIFT ? pos : null;
}

/**
 * Strecke seitlich verschieben: am Anfang um oa, am Ende um ob. Über eine Perronlänge (`hold`) bleibt die
 * Verschiebung voll, damit auch lange Züge ganz auf ihrem Gleis stehen; danach geht sie sanft auf die Mitte zurück.
 */
function offsetPath(base: Path, oa: number, ob: number, holdLength = 320): Path {
  if (!oa && !ob) return base;
  const len = base.len;
  const scale = Math.min(1, len / (2 * (holdLength + 380)));
  const hold = holdLength * scale, fade = 380 * scale;
  const weight = (d: number) => (d <= hold ? 1 : smooth(1 - (d - hold) / fade));
  const us = Array.from(base.cum);
  for (let u = hold; u < hold + fade; u += 15) us.push(u, len - u);
  us.push(hold, len - hold);
  us.sort((a, b) => a - b);
  const xy: number[] = [];
  let last = -1;
  for (const u of us) {
    if (u < 0 || u > len || u - last < 0.5) continue;
    last = u;
    const p = pointAt(base, u);
    const off = oa * weight(u) + ob * weight(len - u);
    // Richtung über ±60 m gemittelt: an Knicken der Strecke würde ein grosser Versatz sonst Sprünge erzeugen
    const back = pointAt(base, u - 60), ahead = pointAt(base, u + 60);
    const b = Math.abs(off) > 3
      ? Math.atan2((ahead.lon - back.lon) * Math.cos(p.lat * DEG), ahead.lat - back.lat)
      : p.bearing * DEG;
    xy.push(p.lon - (off * Math.cos(b)) / (M_PER_DEG * Math.cos(p.lat * DEG)), p.lat + (off * Math.sin(b)) / M_PER_DEG);
  }
  return makePath(xy);
}

export async function loadNetwork(): Promise<GeoJSON.FeatureCollection & { raw: RawNetwork }> {
  const raw: RawNetwork = await (await fetch('data/network.json')).json();
  const features: GeoJSON.Feature[] = raw.edges.map((e) => {
    const coords: number[][] = [];
    for (let i = 0; i < e.p.length; i += 2) coords.push([e.p[i], e.p[i + 1]]);
    return {
      type: 'Feature',
      properties: { tram: e.tram ?? 0, tracks: e.t },
      geometry: { type: 'LineString', coordinates: coords },
    };
  });
  return { type: 'FeatureCollection', features, raw };
}

export async function loadDay(date: string, net: RawNetwork, kind: 'day' | 'schedule' = 'day'): Promise<Day> {
  const raw = await (await fetch(`data/${kind}-${date}.json`)).json();
  const stops: Stop[] = raw.stops;
  const pairs: (number[] | { g: number[] })[] = raw.pairs;
  const trips: Trip[] = raw.trips;

  let tMin = Infinity, tMax = -Infinity;
  for (const t of trips) {
    computeTimes(t);
    if (!t.x) { tMin = Math.min(tMin, t.start); tMax = Math.max(tMax, t.end); }
  }
  // Nach geplantem Start sortieren: bleibt stabil, auch wenn sich Verspätungen ändern.
  trips.sort((a, b) => a.pd[0] - b.pd[0]);
  const byId = new Map(trips.map((t) => [t.id, t]));

  const quays: number[][] = raw.quays ?? [];
  const approaches: { u: number; g: number[] }[] = raw.approaches ?? [];
  const cache = new Map<number, Path>();
  const shifted = new Map<string, Path>();
  /** Strecke eines Abschnitts; mit bekannter Haltekante zum Gleis neben dem Perron verschoben. */
  const path = (pair: number, trip: Trip, seg: number): Path => {
    const qa = trip.q?.[seg] ?? -1, qb = trip.q?.[seg + 1] ?? -1;
    if (qa < 0 && qb < 0) return basePath(pair, trip, seg);
    const half = Math.round(vehicle3d(trip).spec.length / 2);
    const sa = trip.as?.[seg] ?? -1, ea = trip.ae?.[seg] ?? -1;
    const key = `${pair}|${qa}|${qb}|${half}|${trip.pr[seg - 1] ?? ''}|${trip.pr[seg + 1] ?? ''}|${sa}|${ea}`;
    let p = shifted.get(key);
    if (!p) {
      p = sa >= 0 || ea >= 0 ? approachPath(trip, seg, pair, qa, qb, half, sa, ea) : platformPath(trip, seg, pair, qa, qb, half);
      shifted.set(key, p);
    }
    return p;
  };

  /**
   * Abschnitt mit Zufahrten auf den Einzelgleisen: Anfang und/oder Ende verlaufen auf dem echten Gleis
   * (swissTLM3D), dazwischen auf der Mittellinie. Eine Seite ohne Zufahrt wird wie in platformPath verschoben.
   */
  const approachPath = (trip: Trip, seg: number, pair: number, qa: number, qb: number, half: number, sa: number, ea: number): Path => {
    const base = basePath(pair, trip, seg);
    const xy: number[] = [];
    const add = (pts: ArrayLike<number>, from = 0) => {
      for (let i = xy.length ? Math.max(from, 2) : from; i < pts.length; i++) xy.push(pts[i]);
    };
    let nodeA = 0;
    if (sa >= 0) add(approaches[sa].g);
    else if (seg > 0 && qa >= 0) {
      const prev = basePath(trip.pr[seg - 1], trip, seg - 1);
      add(prev.xy.subarray(0, prev.xy.length - 2));
      nodeA = prev.len;
    }
    const uS = sa >= 0 ? approaches[sa].u : 0, uE = ea >= 0 ? approaches[ea].u : base.len;
    if (uE - uS > 20) add(slice(base, uS, uE).flat());
    const midEnd = makePath(xy.length >= 4 ? xy : [...base.xy]).len;
    if (ea >= 0) add(approaches[ea].g);
    else if (qb >= 0 && seg + 1 < trip.pr.length) add(basePath(trip.pr[seg + 1], trip, seg + 1).xy);
    const all = makePath(xy);
    const nodeB = ea >= 0 ? all.len : midEnd;
    const a = qa >= 0 ? alongTrack(all, quays[qa], sa >= 0 ? 250 : nodeA) : null;
    const b = qb >= 0 ? alongTrack(all, quays[qb], ea >= 0 ? all.len - 250 : nodeB) : null;
    let u0 = a != null ? a + half : nodeA;
    let u1 = b != null ? b + half : nodeB;
    u0 = Math.max(0, Math.min(u0, all.len));
    u1 = Math.max(0, Math.min(u1, all.len));
    if (u1 - u0 < 30) return platformPath(trip, seg, pair, qa, qb, half);
    const cut = makePath(slice(all, u0, u1).flat());
    const oa = sa < 0 && qa >= 0 ? trackOffset(cut, quays[qa], false) : 0;
    const ob = ea < 0 && qb >= 0 ? trackOffset(cut, quays[qb], true) : 0;
    return offsetPath(cut, oa, ob, 2 * half + 30);
  };

  /**
   * Abschnitt so zuschneiden, dass der Zug mit seiner Mitte an der Haltekante hält (Spitze eine halbe
   * Zuglänge weiter), und seitlich auf das Gleis neben dem Perron schieben. Dafür werden der vorherige und
   * der folgende Abschnitt angehängt: Halt- und Abfahrtspunkt sind so in beiden Abschnitten derselbe Ort.
   */
  const platformPath = (trip: Trip, seg: number, pair: number, qa: number, qb: number, half: number): Path => {
    const base = basePath(pair, trip, seg);
    const prev = seg > 0 ? basePath(trip.pr[seg - 1], trip, seg - 1) : null;
    const next = seg + 1 < trip.pr.length ? basePath(trip.pr[seg + 1], trip, seg + 1) : null;
    const xy: number[] = [];
    if (prev) for (let i = 0; i < prev.xy.length - 2; i++) xy.push(prev.xy[i]);
    for (let i = 0; i < base.xy.length; i++) xy.push(base.xy[i]);
    if (next) for (let i = 2; i < next.xy.length; i++) xy.push(next.xy[i]);
    const all = makePath(xy);
    const nodeA = prev ? prev.len : 0, nodeB = nodeA + base.len;
    const near = (q: number, at: number) => (q >= 0 ? alongTrack(all, quays[q], at) : null);
    const a = near(qa, nodeA), b = near(qb, nodeB);
    let u0 = a != null ? a + half : nodeA;
    let u1 = b != null ? b + half : nodeB;
    u0 = Math.max(0, Math.min(u0, all.len));
    u1 = Math.max(0, Math.min(u1, all.len));
    if (u1 - u0 < 50) { u0 = nodeA; u1 = nodeB; }
    const cut = makePath(slice(all, u0, u1).flat());
    const oa = qa >= 0 ? trackOffset(cut, quays[qa], false) : 0;
    const ob = qb >= 0 ? trackOffset(cut, quays[qb], true) : 0;
    return offsetPath(cut, oa, ob, 2 * half + 30);
  };
  const basePath = (pair: number, trip: Trip, seg: number): Path => {
    let p = cache.get(pair);
    if (p) return p;
    const xy: number[] = [];
    const entry = pairs[pair] as number[] | { g: number[] };
    if (!Array.isArray(entry)) {
      // Bus auf Strassen: Koordinaten direkt
      p = makePath(entry.g);
      cache.set(pair, p);
      return p;
    }
    for (const ref of entry) {
      const pts = net.edges[Math.abs(ref) - 1].p;
      const m = pts.length / 2;
      for (let k = xy.length ? 1 : 0; k < m; k++) {
        const j = ref > 0 ? k : m - 1 - k;
        xy.push(pts[2 * j], pts[2 * j + 1]);
      }
    }
    if (xy.length < 4) {
      // Keine Route im Netz gefunden: Luftlinie zwischen den Halten.
      xy.length = 0;
      xy.push(...stops[trip.s[seg]].p, ...stops[trip.s[seg + 1]].p);
    }
    p = makePath(xy);
    cache.set(pair, p);
    return p;
  };

  const day: Day = {
    date: raw.date, stops, trips, byId, quays, quayTracks: raw.quayTracks ?? [], path, tMin, tMax, unloadChunk,
    cell: raw.cell ?? [0.2, 0.14], chunks: raw.chunks ?? {}, loaded: new Set(), loadChunk,
  };

  /** Kachel laden und anhängen; Haltestellen und Abschnitte werden fortlaufend weiternummeriert. */
  const stopKeys = new Map<string, number>();
  stops.forEach((s, i) => stopKeys.set(`${s.id}|${s.m ?? 0}|${s.p[0].toFixed(5)}|${s.p[1].toFixed(5)}`, i));

  function unloadChunk(key: string): void {
    if (!day.loaded.has(key)) return;
    day.loaded.delete(key);
    let w = 0;
    for (let r = 0; r < trips.length; r++) {
      const t = trips[r];
      if (t.k === key) byId.delete(t.id);
      else trips[w++] = t;
    }
    trips.length = w;
  }

  async function loadChunk(key: string): Promise<Trip[]> {
    if (day.loaded.has(key) || !(key in day.chunks)) return [];
    day.loaded.add(key);
    let c: { stops: Stop[]; pairs: (number[] | { g: number[] })[]; trips: Trip[] };
    try {
      const r = await fetch(`data/${kind}-${date}-local/${key}.json`);
      if (!r.ok) return [];
      c = await r.json();
    } catch {
      day.loaded.delete(key);
      return [];
    }
    const po = pairs.length;
    // Haltestellen, die schon aus einer anderen Kachel bekannt sind, nicht doppelt anlegen
    const stopIndex = c.stops.map((s) => {
      const key = `${s.id}|${s.m ?? 0}|${s.p[0].toFixed(5)}|${s.p[1].toFixed(5)}`;
      let i = stopKeys.get(key);
      if (i === undefined) { i = stops.length; stops.push(s); stopKeys.set(key, i); }
      return i;
    });
    for (const p of c.pairs) pairs.push(p);
    for (const t of c.trips) {
      t.s = t.s.map((i) => stopIndex[i]);
      t.pr = t.pr.map((i) => i + po);
      t.k = key;
      computeTimes(t);
      trips.push(t);
      byId.set(t.id, t);
    }
    trips.sort((a, b) => a.pd[0] - b.pd[0]);
    return c.trips;
  }

  return day;
}
