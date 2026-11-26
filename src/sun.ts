// Sonnenstand und Tageslicht-Farben für die Beleuchtung der 3D-Ansicht.

const RAD = Math.PI / 180;

/** Höhe über dem Horizont und Himmelsrichtung (Norden = 0, im Uhrzeigersinn) der Sonne. */
export function sunPosition(ms: number, lat: number, lon: number): { altitude: number; azimuth: number } {
  const d = ms / 86_400_000 + 2_440_587.5 - 2_451_545.0;
  const g = (357.529 + 0.98560028 * d) * RAD;
  const L = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 3.6e-7 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const H = (((18.697374558 + 24.06570982441908 * d) % 24) * 15 + lon) * RAD - ra;
  const phi = lat * RAD;
  const altitude = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const azimuth = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
  return { altitude, azimuth };
}

/** Zeitverschiebung von Zürich gegenüber UTC an einem Datum (Sommer-/Winterzeit). */
export function zurichOffsetMs(date: string): number {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Zurich', timeZoneName: 'shortOffset' })
    .formatToParts(new Date(`${date}T12:00:00Z`)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+1';
  const m = /GMT([+-]\d+)/.exec(part);
  return (m ? Number(m[1]) : 1) * 3_600_000;
}

type Rgb = [number, number, number];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const smooth = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
export const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
export const css = (c: Rgb) => `#${c.map((v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0')).join('')}`;

export interface Look {
  /** Richtung zur Sonne (Osten, Norden, oben) */
  sunDir: Rgb;
  sunColor: Rgb;
  ambient: Rgb;
  /** 0 = Tag, 1 = tiefe Nacht */
  night: number;
  sky: string;
  horizon: string;
  altitudeDeg: number;
  azimuthDeg: number;
}

/** Beleuchtung für einen Zeitpunkt. */
export function lookAt(ms: number, lat: number, lon: number): Look {
  const { altitude, azimuth } = sunPosition(ms, lat, lon);
  const deg = altitude / RAD;
  const day = smooth(-4, 12, deg);
  const night = 1 - smooth(-12, -2, deg);
  const dusk = smooth(-10, 0, deg) * (1 - smooth(4, 16, deg));
  const sunColor = mix(mix([0.45, 0.55, 0.95], [1, 0.62, 0.35], smooth(-8, 2, deg)), [1, 0.96, 0.88], smooth(2, 25, deg));
  const ambient = mix([0.2, 0.25, 0.42], [0.78, 0.83, 0.92], day);
  const sky = mix(mix([0.03, 0.06, 0.16], [0.22, 0.3, 0.52], smooth(-14, -3, deg)), [0.5, 0.7, 0.9], day);
  const horizon = mix(mix([0.08, 0.12, 0.26], [0.95, 0.65, 0.42], dusk), [0.89, 0.93, 0.95], day);
  const sunDir: Rgb = [Math.sin(azimuth) * Math.cos(altitude), Math.cos(azimuth) * Math.cos(altitude), Math.max(0.12, Math.sin(altitude))];
  const len = Math.hypot(...sunDir);
  return {
    sunDir: [sunDir[0] / len, sunDir[1] / len, sunDir[2] / len],
    sunColor: sunColor.map((v) => v * (0.15 + 0.85 * day)) as Rgb,
    ambient, night, sky: css(sky), horizon: css(horizon), altitudeDeg: deg, azimuthDeg: azimuth / RAD,
  };
}
