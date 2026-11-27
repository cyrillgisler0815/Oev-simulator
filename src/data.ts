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
  /** Trams und Busse liegen in Kacheln (Grad lon/lat) und werden bei Bedarf nachgeladen. */
  cell: [number, number];
  chunks: Record<string, number>;
  loaded: Set<string>;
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
  const pairs: number[][] = raw.pairs;
  const trips: Trip[] = raw.trips;

  let tMin = Infinity, tMax = -Infinity;
  for (const t of trips) {
    computeTimes(t);
    if (!t.x) { tMin = Math.min(tMin, t.start); tMax = Math.max(tMax, t.end); }
  }
  // Nach geplantem Start sortieren: bleibt stabil, auch wenn sich Verspätungen ändern.
  trips.sort((a, b) => a.pd[0] - b.pd[0]);
  const byId = new Map(trips.map((t) => [t.id, t]));

  const cache = new Map<number, Path>();
  const path = (pair: number, trip: Trip, seg: number): Path => {
    let p = cache.get(pair);
    if (p) return p;
    const xy: number[] = [];
    for (const ref of pairs[pair]) {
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
    date: raw.date, stops, trips, byId, path, tMin, tMax,
    cell: raw.cell ?? [0.2, 0.14], chunks: raw.chunks ?? {}, loaded: new Set(), loadChunk,
  };

  /** Kachel laden und anhängen; Haltestellen und Abschnitte werden fortlaufend weiternummeriert. */
  async function loadChunk(key: string): Promise<Trip[]> {
    if (day.loaded.has(key) || !(key in day.chunks)) return [];
    day.loaded.add(key);
    let c: { stops: Stop[]; pairs: number[][]; trips: Trip[] };
    try {
      const r = await fetch(`data/${kind}-${date}-local/${key}.json`);
      if (!r.ok) return [];
      c = await r.json();
    } catch {
      day.loaded.delete(key);
      return [];
    }
    const so = stops.length, po = pairs.length;
    for (const s of c.stops) stops.push(s);
    for (const p of c.pairs) pairs.push(p);
    for (const t of c.trips) {
      t.s = t.s.map((i) => i + so);
      t.pr = t.pr.map((i) => i + po);
      computeTimes(t);
      trips.push(t);
      byId.set(t.id, t);
    }
    trips.sort((a, b) => a.pd[0] - b.pd[0]);
    return c.trips;
  }

  return day;
}
