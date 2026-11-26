// Berechnet aus Fahrplan- und Ist-Zeiten die Position jedes Zuges zu einem Zeitpunkt.
// Die offenen Daten enthalten keine GPS-Positionen; die Lage wird entlang des
// Gleisverlaufs zwischen Abfahrt und Ankunft interpoliert.

import { Day, Path, Trip, pointAt, slice } from './data';

export interface TrainState {
  trip: Trip;
  index: number;        // Index in day.trips
  lon: number;
  lat: number;
  bearing: number;
  delay: number | null; // Sekunden, null = keine Echtzeitdaten
  seg: number;          // aktueller Abschnitt (zwischen Halt seg und seg + 1)
  dist: number;         // Meter ab Beginn des Abschnitts
  moving: boolean;
  nextStop: number;     // Index des nächsten Halts innerhalb der Fahrt
}

/** Verspätungsklassen: 0 pünktlich, 1 leicht, 2 verspätet, 3 stark, -1 unbekannt. */
export function delayClass(delay: number | null): number {
  if (delay == null) return -1;
  if (delay < 60) return 0;
  if (delay < 180) return 1;
  if (delay < 360) return 2;
  return 3;
}

/** Anfahren und Bremsen: Trapezprofil statt konstanter Geschwindigkeit. */
function ease(f: number): number {
  const a = 0.12, k = 2 * a * (1 - a);
  if (f < a) return (f * f) / k;
  if (f > 1 - a) return 1 - ((1 - f) * (1 - f)) / k;
  return (f - a / 2) / (1 - a);
}

interface Loc { seg: number; f: number; moving: boolean; stop: number }

function locate(arr: number[], dep: number[], t: number): Loc {
  const n = arr.length;
  let lo = 0, hi = n - 1; // letzter Halt mit Abfahrt <= t
  if (t < dep[0]) return { seg: 0, f: 0, moving: false, stop: 0 };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (dep[mid] <= t) lo = mid; else hi = mid - 1;
  }
  if (lo >= n - 1) return { seg: n - 2, f: 1, moving: false, stop: n - 1 };
  if (t >= arr[lo + 1]) return { seg: lo, f: 1, moving: false, stop: lo + 1 };
  const run = arr[lo + 1] - dep[lo] || 1;
  return { seg: lo, f: ease((t - dep[lo]) / run), moving: true, stop: lo + 1 };
}

export function stateAt(day: Day, index: number, t: number, planned = false): TrainState | null {
  const trip = day.trips[index];
  if (trip.x) return null;
  const arr = planned ? trip.pa : trip.aa;
  const dep = planned ? trip.pd : trip.ad;
  if (t < dep[0] - 30 || t > arr[arr.length - 1] + 30) return null;
  const loc = locate(arr, dep, t);
  const path = day.path(trip.pr[loc.seg], trip, loc.seg);
  const dist = loc.f * path.len;
  const p = pointAt(path, dist);

  let delay: number | null = null;
  if (trip.rt) {
    if (loc.moving) {
      const d0 = trip.ad[loc.seg] - trip.pd[loc.seg];
      const d1 = trip.aa[loc.seg + 1] - trip.pa[loc.seg + 1];
      const raw = (t - dep[loc.seg]) / (arr[loc.seg + 1] - dep[loc.seg] || 1);
      delay = d0 + (d1 - d0) * raw;
    } else {
      // Im Bahnhof: bereits aufgelaufene Verspätung, wächst weiter, wenn die
      // geplante Abfahrtszeit verstrichen ist.
      const s = loc.stop;
      delay = trip.aa[s] - trip.pa[s];
      if (s < arr.length - 1) delay = Math.max(delay, Math.min(t, trip.ad[s]) - trip.pd[s]);
    }
  }
  return { trip, index, ...p, delay, seg: loc.seg, dist, moving: loc.moving, nextStop: loc.stop };
}

/** Alle zum Zeitpunkt t verkehrenden Züge. */
export function activeTrains(day: Day, t: number, modes: boolean[] = [true, true, true]): TrainState[] {
  const out: TrainState[] = [];
  const trips = day.trips;
  for (let i = 0; i < trips.length; i++) {
    const trip = trips[i];
    if (trip.pd[0] - 1200 > t) break; // nach geplantem Start sortiert; 20 min Spielraum für verfrühte Fahrten
    if (trip.start > t || trip.end < t || !modes[trip.m ?? 0]) continue;
    const s = stateAt(day, i, t);
    if (s) out.push(s);
  }
  return out;
}

export const TRAIN_LENGTH: Record<string, number> = {
  IC: 400, ICE: 400, EC: 300, TGV: 400, RJX: 300, RJ: 300, NJ: 300, IR: 300,
  RE: 200, PE: 150, S: 150, R: 100,
};

/** Länge des Fahrzeugs bzw. Zuges in Metern. */
export function vehicleLength(trip: Trip): number {
  return trip.m === 2 ? 18 : trip.m === 1 ? 42 : TRAIN_LENGTH[trip.c] ?? 120;
}

/** Mittellinie des Zuges vom Zugende zur Spitze als [lon, lat]-Folge, dem Gleisverlauf folgend. */
export function trainLine(day: Day, s: TrainState, length = vehicleLength(s.trip)): number[][] {
  const here: Path = day.path(s.trip.pr[s.seg], s.trip, s.seg);
  const tail = s.dist - length;
  if (tail >= 0) return slice(here, tail, s.dist);
  if (s.seg > 0) {
    const before = day.path(s.trip.pr[s.seg - 1], s.trip, s.seg - 1);
    const line = slice(before, Math.max(0, before.len + tail), before.len);
    return s.dist > 0 ? line.concat(slice(here, 0, s.dist).slice(1)) : line;
  }
  return slice(here, 0, Math.min(here.len, length)); // am Startbahnhof
}

/** Fahrtrichtung in Grad, gemittelt über die nächsten `ahead` Meter (ruhiger als die Momentanrichtung). */
export function bearingAhead(day: Day, s: TrainState, ahead = 120): number {
  const here: Path = day.path(s.trip.pr[s.seg], s.trip, s.seg);
  const a = pointAt(here, s.dist), b = pointAt(here, Math.min(here.len, s.dist + ahead));
  return b.lon === a.lon && b.lat === a.lat ? s.bearing
    : (Math.atan2((b.lon - a.lon) * Math.cos((a.lat * Math.PI) / 180), b.lat - a.lat) * 180) / Math.PI;
}

/** Grundriss des Zuges als Polygon, das dem Gleisverlauf folgt. */
export function trainFootprint(day: Day, s: TrainState, width: number): number[][] {
  const line = trainLine(day, s);
  const left: number[][] = [], right: number[][] = [];
  const kx = 1 / (111_320 * Math.cos((s.lat * Math.PI) / 180)), ky = 1 / 111_320;
  for (let i = 0; i < line.length; i++) {
    const a = line[Math.max(0, i - 1)], b = line[Math.min(line.length - 1, i + 1)];
    const dx = (b[0] - a[0]) / kx, dy = (b[1] - a[1]) / ky;
    const norm = Math.hypot(dx, dy) || 1;
    const nx = (-dy / norm) * (width / 2), ny = (dx / norm) * (width / 2);
    left.push([line[i][0] + nx * kx, line[i][1] + ny * ky]);
    right.push([line[i][0] - nx * kx, line[i][1] - ny * ky]);
  }
  const ring = left.concat(right.reverse());
  ring.push(ring[0]);
  return ring;
}

/** Tagesverlauf: Anteil der verkehrenden Züge mit mindestens 3 Minuten Verspätung. */
export interface Sample { t: number; running: number; late: number; mean: number }

/** Kennzahlen aller Fahrzeuge mit Messung zum Zeitpunkt t. */
export function sample(day: Day, t: number, modes: boolean[]): Sample {
  let running = 0, late = 0, sum = 0;
  for (const s of activeTrains(day, t, modes)) {
    if (s.delay == null) continue;
    running++;
    sum += Math.max(0, s.delay);
    if (s.delay >= 180) late++;
  }
  return { t, running, late, mean: running ? sum / running : 0 };
}

export function dayProfile(day: Day, modes: boolean[], step = 300): Sample[] {
  const bins: Sample[] = [];
  for (let t = Math.ceil(day.tMin / step) * step; t <= day.tMax; t += step) bins.push(sample(day, t, modes));
  return bins;
}
