import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { Day, Formation, LivePayload, Trip, applyLive, loadDay, loadNetwork } from './data';
import { Sample, TrainState, activeTrains, bearingAhead, dayProfile, delayClass, sample, stateAt, trainLine } from './sim';
import { Look, css, hex, lookAt, zurichOffsetMs } from './sun';
import { Body, TrainLayer } from './train3d';
import { vehicle3d } from './vehicles3d';
import { BuildingLayer } from './buildings3d';

const STYLES: Record<string, string> = {
  light: 'https://vectortiles.geo.admin.ch/styles/ch.swisstopo.lightbasemap.vt/style.json',
  imagery: 'https://vectortiles.geo.admin.ch/styles/ch.swisstopo.imagerybasemap.vt/style.json',
};
const TERRAIN_TILES = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp';
const COLORS = ['#0aac23', '#fbb315', '#f18a59', '#dc3c3d'];
const UNKNOWN = '#8c8c8c';
const FONT = ['Frutiger Neue Condensed Bold'];
const skyFor = (look: { sky: string; horizon: string }) => ({
  'sky-color': look.sky, 'horizon-color': look.horizon, 'fog-color': look.horizon,
  'sky-horizon-blend': 0.7, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.3,
});
const BASE_URL = 'https://vectortiles.geo.admin.ch/tiles/ch.swisstopo.base.vt/v1.0.0/tiles.json';
const trainLayer = new TrainLayer();
const buildingLayer = new BuildingLayer();

const DELAY_RGB = [...COLORS, UNKNOWN].map(hex);
let look: Look = lookAt(Date.now(), 46.95, 7.44);
const colorByClass: any = ['match', ['get', 'k'], 0, COLORS[0], 1, COLORS[1], 2, COLORS[2], 3, COLORS[3], UNKNOWN];

type Mode = 'free' | 'follow' | 'ride';

interface Vehicle { name: string; photo?: string; page?: string; author?: string; licence?: string }
let vehicles: Record<string, Vehicle> = {};
// Ohne Fahrzeugtyp in den Daten: typisches Fahrzeug des Betreibers als Symbolbild.
const OPERATOR_VEHICLE: Record<string, string> = {
  'BLS-bls': 'bls', THURBO: 'thurbo', 'SOB-sob': 'sob', RBS: 'rbs', ZB: 'zb', RhB: 'rhb',
};
function vehicleOf(t: Trip): { v: Vehicle; exact: boolean } | null {
  const key = t.v ?? (t.m === 1 ? 'tram_bern' : t.m === 2
    ? (t.o === 'PAG' ? 'postauto' : t.o === 'RBS Auto' ? 'bus_rbs' : 'bus_bern')
    : OPERATOR_VEHICLE[t.o]);
  const v = key ? vehicles[key] : undefined;
  return v ? { v, exact: !!t.v } : null;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

// ------------------------------------------------------------------ Format

const pad = (n: number) => String(n).padStart(2, '0');
function clock(t: number, seconds = false): string {
  t = ((Math.floor(t) % 86400) + 86400) % 86400;
  const s = `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}`;
  return seconds ? `${s}:${pad(t % 60)}` : s;
}
function delayText(d: number | null): string {
  if (d == null) return '–';
  const m = Math.round(d / 60);
  return m > 0 ? `+${m}′` : m < 0 ? `${m}′` : '±0′';
}
const dot = (d: number | null) => {
  const k = delayClass(d);
  return `<i class="dot k${k < 0 ? 'n' : k}"></i>`;
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// -------------------------------------------------------------------- Karte

maplibregl.setWorkerUrl(workerUrl);

// Wo fremde Server gesperrt sind (z. B. eingebettete Vorschau), läuft die App
// ohne Kartenhintergrund, Gelände und Beschriftungen weiter.
const online = await fetch(STYLES.light).then((r) => r.ok, () => false);
const PLAIN_STYLE: maplibregl.StyleSpecification = {
  version: 8, sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eceef0' } }],
};

const map = new maplibregl.Map({
  container: 'map',
  style: online ? STYLES.light : PLAIN_STYLE,
  center: [8.23, 46.82],
  zoom: 7.3,
  pitch: 40,
  maxPitch: 88,
  attributionControl: false,
  fadeDuration: 0, // bewegte Beschriftungen sofort zeigen statt einblenden
});
map.addControl(new maplibregl.AttributionControl({
  compact: true,
  customAttribution: 'Schienennetz © BAV · Ist-Daten © opentransportdata.swiss · Gelände © Mapterhorn',
}), 'bottom-right');
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

/** Eigene Quellen und Ebenen; alle Kennungen beginnen mit "oev-". */
function addOverlay(network: GeoJSON.FeatureCollection, stops: GeoJSON.FeatureCollection) {
  if (online) {
    map.addSource('oev-dem', { type: 'raster-dem', tiles: [TERRAIN_TILES], encoding: 'terrarium', tileSize: 512, maxzoom: 13 });
    // Ohne Überhöhung: die vermessenen Gebäude stehen auf ihrer echten Höhe über Meer
    map.setTerrain({ source: 'oev-dem', exaggeration: 1 });
  }
  map.setSky(skyFor(look));
  map.addSource('oev-net', { type: 'geojson', data: network });
  map.addSource('oev-stops', { type: 'geojson', data: stops });
  if (online) map.addSource('oev-base', { type: 'vector', url: BASE_URL });
  for (const id of ['oev-trains', 'oev-ghost', 'oev-selected']) {
    map.addSource(id, { type: 'geojson', data: empty });
  }

  // Nachtabdunklung und 3D-Gebäude (Höhen aus den swisstopo-Vektorkacheln)
  map.addLayer({ id: 'oev-night', type: 'background', paint: { 'background-color': '#080f26', 'background-opacity': look.night * 0.5 } });
  if (online) map.addLayer({
    id: 'oev-buildings', type: 'fill-extrusion', source: 'oev-base', 'source-layer': 'building', minzoom: 13.5,
    paint: {
      'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, '#d9d4cc', 40, '#cfd2d6', 120, '#c2c8d0'],
      'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
      'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
      'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 13.5, 0, 14.5, 0.95],
      'fill-extrusion-vertical-gradient': true,
    },
  });
  // Bahnsteige und Perrondächer (SBB-Perrondaten, übrige Haltestellen schematisch)
  map.addSource('oev-platforms', { type: 'geojson', data: 'data/platforms.json' });
  map.addLayer({
    id: 'oev-platforms', type: 'fill-extrusion', source: 'oev-platforms', minzoom: 14,
    paint: {
      'fill-extrusion-color': ['match', ['get', 'k'], 'r', '#8b949d', '#cdc8be'],
      'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-base': ['get', 'b'],
      'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 14.8, 0.92],
    },
  });
  if (online) map.addLayer({
    id: 'oev-platform-labels', type: 'symbol', source: 'oev-platforms', minzoom: 16.3,
    filter: ['all', ['==', ['get', 'k'], 'p'], ['!=', ['get', 'n'], '']],
    layout: { 'text-field': ['concat', 'Gleis ', ['get', 'n']], 'text-font': FONT, 'text-size': 11 },
    paint: { 'text-color': '#191919', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
  });
  // Gleisbett und Schienen, in Metern skaliert (verdoppeln sich mit jeder Zoomstufe)
  map.addLayer({
    id: 'oev-ballast', type: 'line', source: 'oev-net', minzoom: 14.5,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#b3ada3', 'line-opacity': 0.9, 'line-width': ['interpolate', ['exponential', 2], ['zoom'], 10, 0.07, 22, 280] },
  });
  map.addLayer({
    id: 'oev-rails', type: 'line', source: 'oev-net', minzoom: 15.5,
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': '#5a5650', 'line-width': 1.1,
      'line-offset': ['interpolate', ['exponential', 2], ['zoom'], 10, 0.0138, 22, 56.6],
    },
  });
  map.addLayer({
    id: 'oev-rails2', type: 'line', source: 'oev-net', minzoom: 15.5,
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': '#5a5650', 'line-width': 1.1,
      'line-offset': ['interpolate', ['exponential', 2], ['zoom'], 10, -0.0138, 22, -56.6],
    },
  });
  map.addLayer({
    id: 'oev-net', type: 'line', source: 'oev-net', filter: ['==', ['get', 'tram'], 0],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#2b2b2b', 'line-opacity': ['interpolate', ['linear'], ['zoom'], 6, 0.75, 15, 0.75, 16.5, 0],
      'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.6, 12, 1.6, 16, 3],
    },
  });
  map.addLayer({
    id: 'oev-net-tram', type: 'line', source: 'oev-net', filter: ['==', ['get', 'tram'], 1], minzoom: 10.5,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#2b2b2b', 'line-opacity': 0.6, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 2] },
  });
  map.addLayer({
    id: 'oev-stops-local', type: 'circle', source: 'oev-stops', minzoom: 13, filter: ['>', ['get', 'm'], 0],
    paint: { 'circle-radius': 3, 'circle-color': '#ffffff', 'circle-stroke-color': '#2b2b2b', 'circle-stroke-width': 1 },
  });
  map.addLayer({
    id: 'oev-stops', type: 'circle', source: 'oev-stops', minzoom: 9, filter: ['==', ['get', 'm'], 0],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 1.5, 14, 5],
      'circle-color': '#ffffff', 'circle-stroke-color': '#2b2b2b', 'circle-stroke-width': 1.5,
    },
  });
  if (online) map.addLayer({
    id: 'oev-stop-labels', type: 'symbol', source: 'oev-stops', minzoom: 11.5, filter: ['==', ['get', 'm'], 0],
    layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 12, 'text-offset': [0, 1], 'text-anchor': 'top' },
    paint: { 'text-color': '#191919', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
  });
  map.addLayer({
    id: 'oev-ghost-line', type: 'line', source: 'oev-ghost', filter: ['==', ['geometry-type'], 'LineString'],
    paint: { 'line-color': '#191919', 'line-width': 2, 'line-dasharray': [1, 1.5] },
  });
  map.addLayer({
    id: 'oev-ghost', type: 'circle', source: 'oev-ghost', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 7, 'circle-color': 'rgba(255,255,255,0.5)', 'circle-stroke-color': '#191919', 'circle-stroke-width': 2 },
  });
  map.addLayer({
    id: 'oev-selected', type: 'circle', source: 'oev-selected',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 9, 14, 16],
      'circle-color': 'rgba(255,255,255,0.25)', 'circle-stroke-color': '#191919', 'circle-stroke-width': 2.5,
    },
  });
  map.addLayer({
    id: 'oev-trains', type: 'circle', source: 'oev-trains',
    layout: { 'circle-sort-key': ['get', 'k'] },
    paint: {
      // Trams und Busse etwas kleiner als Züge
      'circle-radius': ['interpolate', ['linear'], ['zoom'],
        6, 2.6, 10, ['case', ['>', ['get', 'm'], 0], 3.6, 5], 14, ['case', ['>', ['get', 'm'], 0], 5, 7]],
      'circle-color': colorByClass, 'circle-stroke-color': '#191919',
      'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 6, 0.5, 10, 1.5],
      // Aus der Nähe übernehmen die 3D-Fahrzeuge; die Punkte bleiben unsichtbar anklickbar.
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 15.5, 1, 17, 0],
      'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 15.5, 1, 17, 0],
    },
  });
  ensureBodies();
  // Störungsmarker an betroffenen Haltestellen: Warnfarbe mit Ausrufezeichen, anklickbar
  map.addSource('oev-alerts', { type: 'geojson', data: empty });
  map.addLayer({
    id: 'oev-alerts', type: 'circle', source: 'oev-alerts',
    layout: { 'circle-sort-key': ['-', 1, ['get', 'p']] },
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'],
        7, ['case', ['==', ['get', 'p'], 1], 3, 4], 11, ['case', ['==', ['get', 'p'], 1], 6, 8], 15, ['case', ['==', ['get', 'p'], 1], 8, 11]],
      'circle-color': ['case', ['==', ['get', 'p'], 1], '#f1e4b3', '#fbb315'],
      'circle-stroke-color': ['case', ['==', ['get', 'p'], 1], '#8a7a4a', '#191919'],
      'circle-stroke-width': ['case', ['==', ['get', 'p'], 1], 1.5, 2],
      'circle-opacity': ['case', ['==', ['get', 'p'], 1], 0.8, 1],
    },
  });
  if (online) map.addLayer({
    id: 'oev-alert-marks', type: 'symbol', source: 'oev-alerts', minzoom: 9, filter: ['==', ['get', 'p'], 0],
    layout: { 'text-field': '!', 'text-font': FONT, 'text-size': 14, 'text-allow-overlap': true, 'text-ignore-placement': true },
    paint: { 'text-color': '#191919' },
  });
  if (online) map.addLayer({
    id: 'oev-train-labels', type: 'symbol', source: 'oev-trains', minzoom: 9.5,
    layout: { 'text-field': ['get', 'l'], 'text-font': FONT, 'text-size': 12, 'text-offset': [0, -1.1], 'text-anchor': 'bottom', 'text-optional': true },
    paint: { 'text-color': '#191919', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 },
  });
}

let baseStyle = 'light';
let styleBeforeRide = '';

function ensureBodies() {
  if (!map.getLayer('oev-b3d') && map.getLayer('oev-trains')) map.addLayer(buildingLayer, 'oev-selected');
  if (!map.getLayer('oev-bodies3d') && map.getLayer('oev-trains')) map.addLayer(trainLayer, 'oev-selected');
}

/** Vermessene Gebäude laden und die einfachen Klötze dort ausblenden. */
function updateBuildings() {
  buildingLayer.update();
  if (map.getLayer('oev-buildings')) {
    map.setLayoutProperty('oev-buildings', 'visibility', buildingLayer.active ? 'none' : 'visible');
  }
}
map.on('style.load', () => { if (map.getSource('oev-net')) ensureBodies(); });

function setBaseStyle(name: string) {
  if (name === baseStyle || !online) return;
  baseStyle = name;
  map.setStyle(STYLES[name], {
    // Eigene Quellen und Ebenen beim Stilwechsel übernehmen.
    transformStyle: (prev, next) => {
      if (!prev) return next;
      const sources = { ...next.sources };
      for (const [id, src] of Object.entries(prev.sources)) if (id.startsWith('oev-')) sources[id] = src;
      const mine = prev.layers.filter((l) => l.id.startsWith('oev-') && l.id !== 'oev-bodies3d' && l.id !== 'oev-b3d').map((l) => {
        if (!l.id.startsWith('oev-net')) return l;
        return { ...l, paint: { ...(l as any).paint, 'line-color': name === 'imagery' ? '#ffffff' : '#2b2b2b' } } as typeof l;
      });
      return { ...next, sources, layers: [...next.layers, ...mine], terrain: prev.terrain, sky: skyFor(look) as any };
    },
  });
  document.querySelectorAll<HTMLElement>('.styles button').forEach((b) => b.classList.toggle('on', b.dataset.style === name));
}

// -------------------------------------------------------------- Simulation

let day: Day;
let simT = 0;
let speed = Number(params.get('speed')) || 10;
let playing = true;
let selected = -1;
let mode: Mode = 'free';
let camBearing = 0;
let easeUntil = 0;
let trains: TrainState[] = [];
let profile: Sample[] = [];
// Live-Modus: Uhr folgt der echten Zeit, Verspätungen kommen alle 30 s vom Server.
let live = false;
let liveSeries: Sample[] = [];

// Störungsmeldungen (GTFS-SA), nur im Live-Modus
interface Alert {
  id: string; cause: string; title: string; text: string; planned: boolean; start: number; end: number;
  stops: number[]; trips: string[]; lines: string[];
}
let alerts: Alert[] = [];
const alertsByStop = new Map<number, Alert[]>();
const alertsByTrip = new Map<string, Alert[]>();
const CAUSE: Record<string, string> = {
  CONSTRUCTION: 'Bauarbeiten', MAINTENANCE: 'Unterhalt', WEATHER: 'Wetter', TECHNICAL_PROBLEM: 'Technische Störung',
  ACCIDENT: 'Unfall', STRIKE: 'Streik', DEMONSTRATION: 'Kundgebung', POLICE_ACTIVITY: 'Polizeieinsatz',
  MEDICAL_EMERGENCY: 'Sanitätseinsatz', HOLIDAY: 'Feiertag',
};
const causeText = (a: Alert) => CAUSE[a.cause] ?? 'Hinweis';
const when = (sec: number) => new Date(sec * 1000).toLocaleString('de-CH', {
  timeZone: 'Europe/Zurich', weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
});
let chartMin = 0, chartMax = 1;
const modes = [true, true, true]; // Zug, Tram, Bus

const src = (id: string) => map.getSource(id) as maplibregl.GeoJSONSource | undefined;

function setSpeed(v: number) {
  speed = v;
  document.querySelectorAll<HTMLElement>('.speeds button').forEach((b) => b.classList.toggle('on', Number(b.dataset.speed) === v));
}

const DEFAULT_FOV = map.getVerticalFieldOfView();

/** Kamera im Führerstand: Augenhöhe knapp über der Zugspitze, Blick entlang der Strecke. */
function cabCamera(s: TrainState) {
  const ground = map.queryTerrainElevation({ lng: s.lon, lat: s.lat }) ?? 0;
  map.jumpTo(map.calculateCameraOptionsFromCameraLngLatAltRotation({ lng: s.lon, lat: s.lat }, ground + 3.7, camBearing, 85.5));
}

function setMode(m: Mode) {
  mode = selected < 0 ? 'free' : m;
  if (mode !== 'ride') {
    if (styleBeforeRide) { setBaseStyle(styleBeforeRide); styleBeforeRide = ''; }
    if (map.getVerticalFieldOfView() !== DEFAULT_FOV) {
      map.setVerticalFieldOfView(DEFAULT_FOV);
      map.jumpTo({ pitch: 55 });
    }
  }
  document.querySelectorAll<HTMLElement>('.modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  const s = selected >= 0 ? stateAt(day, selected, simT) : null;
  if (!s) return;
  if (mode === 'ride') {
    // Beim Mitfahren wirkt das Luftbild am besten; danach zurück zum vorherigen Stil.
    if (!styleBeforeRide) { styleBeforeRide = baseStyle; setBaseStyle('imagery'); }
    if (speed > 10) setSpeed(1);
    camBearing = bearingAhead(day, s);
    map.setVerticalFieldOfView(64);
    cabCamera(s);
  } else if (mode === 'follow') {
    easeUntil = performance.now() + 650;
    map.easeTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 12.5), duration: 600 });
  }
}

function select(index: number, m: Mode = mode) {
  selected = index;
  stopKey = '';
  $('train').hidden = index < 0;
  if (index >= 0) boardStop = null;
  $('board').hidden = index >= 0 || boardStop == null;
  $('top').hidden = index >= 0 || boardStop != null;
  if (index >= 0) loadFormation(day.trips[index]);
  $('alerts').hidden = index >= 0 || boardStop != null || !alerts.length;
  if (index < 0) { src('oev-ghost')?.setData(empty); src('oev-selected')?.setData(empty); }
  setMode(index < 0 ? 'free' : m);
  renderPanels();
  writeHash();
}

function updateMap(dtReal: number) {
  trains = activeTrains(day, simT, modes);
  const zoom = map.getZoom();
  // Trams und Busse erst ab mittlerer Vergrösserung zeigen, sonst verdecken sie Bern.
  const vb = map.getBounds();
  const pad = 0.05;
  const inView = (s: TrainState) => s.lon > vb.getWest() - pad && s.lon < vb.getEast() + pad && s.lat > vb.getSouth() - pad && s.lat < vb.getNorth() + pad;
  const shown = trains.filter((s) => s.index === selected || (!s.trip.m ? true : zoom >= 9.5 && inView(s)));
  src('oev-trains')?.setData({
    type: 'FeatureCollection',
    features: shown.map((s) => ({
      type: 'Feature', id: s.index,
      properties: { id: s.trip.id, l: s.trip.l, k: delayClass(s.delay), m: s.trip.m ?? 0 },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    })),
  });

  // 3D-Fahrzeuge: nur im Bildausschnitt und bei genügender Vergrösserung.
  const bodies: Body[] = [];
  if (zoom >= 12.5) {
    const b = map.getBounds();
    const pad = 0.004;
    // die der Bildmitte nächsten Fahrzeuge zuerst, damit in dichten Städten die nahen sicher erscheinen
    const c = map.getCenter();
    const near = trains.filter((s) => !(s.lon < b.getWest() - pad || s.lon > b.getEast() + pad || s.lat < b.getSouth() - pad
      || s.lat > b.getNorth() + pad) && !(mode === 'ride' && s.index === selected));
    const dist = (s: TrainState) => (s.lon - c.lng) ** 2 + ((s.lat - c.lat) * 1.46) ** 2;
    if (near.length > 450) near.sort((x, y) => dist(x) - dist(y));
    for (const s of near.slice(0, 450)) {
      const { spec, livery } = vehicle3d(s.trip);
      const k = delayClass(s.delay);
      bodies.push({ line: trainLine(day, s, spec.length), spec, livery, accent: DELAY_RGB[k < 0 ? 4 : k] });
    }
  }
  // Aus der Ferne etwas grösser und in Lackfarbe zeichnen, sonst werden Trams und Busse zu dunklen Strichen.
  const farK = Math.max(0, Math.min(1, (16.5 - zoom) / 3));
  trainLayer.setBodies(bodies, zoom < 13.5 ? 0.67 : zoom < 15 ? 1 : 1.7, 1 + 1.1 * farK, farK);

  if (selected < 0) return;
  const s = stateAt(day, selected, simT);
  if (!s) { select(-1); return; }
  src('oev-selected')?.setData(mode === 'ride' ? empty
    : { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } });

  // "Geisterzug": wo der Zug laut Fahrplan jetzt wäre.
  const plan = stateAt(day, selected, simT, true);
  const far = plan && Math.hypot(plan.lon - s.lon, plan.lat - s.lat) > 1e-4;
  src('oev-ghost')?.setData(plan && far ? {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [plan.lon, plan.lat] } },
      { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[s.lon, s.lat], [plan.lon, plan.lat]] } },
    ],
  } : empty);

  if (mode === 'follow' && performance.now() > easeUntil) {
    map.jumpTo({ center: [s.lon, s.lat] });
  } else if (mode === 'ride') {
    const turn = ((bearingAhead(day, s) - camBearing + 540) % 360) - 180;
    camBearing += turn * Math.min(1, dtReal * 3);
    cabCamera(s);
  }
}

// ------------------------------------------------------------------ Licht

/** Sonne, Himmel und Nachtabdunklung passend zur Uhrzeit (live: jetzt, Replay: Uhrzeit des Tages). */
function updateLook() {
  const ms = live ? Date.now() : Date.parse(`${day.date}T00:00:00Z`) - zurichOffsetMs(day.date) + simT * 1000;
  const c = map.getCenter();
  look = lookAt(ms, c.lat, c.lng);
  trainLayer.setLook(look);
  buildingLayer.setLook(look);
  const peak = Math.max(...look.sunColor, 0.001);
  const day01 = 1 - look.night;
  map.setLight({
    // Farbe zu zwei Dritteln Richtung Weiss: tiefe Sonne und Mondlicht sollen die Häuser tönen, nicht einfärben.
    anchor: 'map', color: css(look.sunColor.map((v) => 0.68 + 0.32 * (v / peak)) as [number, number, number]),
    // Die Karte schattiert Flächen gegen die Lichtrichtung stark; mässige Stärke und höhere Sonne halten Häuser hell.
    intensity: 0.2 + 0.26 * day01,
    position: [1.5, look.azimuthDeg, 90 - Math.min(65, Math.max(30, look.altitudeDeg + 25))],
  });
  map.setSky(skyFor(look));
  if (map.getLayer('oev-night')) map.setPaintProperty('oev-night', 'background-opacity', look.night * 0.5);
  // Häuser bei Nacht abdunkeln (die Kartenbeleuchtung allein wirkt dafür zu schwach).
  if (map.getLayer('oev-buildings')) {
    const dim = (h: string) => css(hex(h).map((v) => v * (1 - 0.62 * look.night)) as [number, number, number]);
    map.setPaintProperty('oev-buildings', 'fill-extrusion-color',
      ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, dim('#e2ded7'), 40, dim('#d8dbe0'), 120, dim('#ccd2da')]);
  }
}

// ---------------------------------------------------------------- Anzeigen

let stopKey = '';

function renderPanels() {
  if (!day) return;
  const measured = trains.filter((s) => s.delay != null);
  const punctual = measured.filter((s) => s.delay! < 180).length;
  const mean = measured.reduce((a, s) => a + Math.max(0, s.delay!), 0) / (measured.length || 1);
  $('st-running').textContent = String(trains.length);
  $('st-punctual').textContent = measured.length ? `${((punctual / measured.length) * 100).toFixed(1)} %` : '–';
  $('st-mean').textContent = measured.length ? `${(mean / 60).toFixed(1)} min` : '–';

  if (selected < 0) {
    const top = measured.slice().sort((a, b) => b.delay! - a.delay!).slice(0, 7);
    $('top-list').innerHTML = top.map((s) => {
      const dest = day.stops[s.trip.s[s.trip.s.length - 1]].n;
      return `<li data-id="${esc(s.trip.id)}"><span class="badge">${esc(s.trip.l)}</span>`
        + `<span class="dest">${esc(dest)}</span><span class="delay">${dot(s.delay)}${delayText(s.delay)}</span></li>`;
    }).join('') || '<li>Keine Züge unterwegs</li>';
    return;
  }

  const s = stateAt(day, selected, simT);
  if (!s) return;
  const t = s.trip, n = t.s.length, name = (i: number) => esc(day.stops[t.s[i]].n);
  $('tr-line').textContent = t.l;
  $('tr-dest').textContent = `nach ${day.stops[t.s[n - 1]].n}`;
  const kind = t.m === 1 ? 'Tram' : t.m === 2 ? 'Bus' : `Zug ${t.nr}`;
  $('tr-meta').textContent = `${t.o} · ${kind}${t.rt ? '' : ' · keine Messung'}`;
  const eta = t.aa[s.nextStop] - simT;
  $('tr-status').innerHTML = s.moving
    ? `Nächster Halt: <b>${name(s.nextStop)}</b><small>Ankunft ${clock(t.aa[s.nextStop])} · in ${Math.max(1, Math.round(eta / 60))} min · `
      + `${dot(s.delay)}${delayText(s.delay)}</small>`
    : `Hält in <b>${name(s.nextStop)}</b><small>${s.nextStop < n - 1 ? `Abfahrt ${clock(t.ad[s.nextStop])}` : 'Endstation'} · `
      + `${dot(s.delay)}${delayText(s.delay)}</small>`;
  for (const a of alertsByTrip.get(t.id) ?? []) {
    $('tr-status').insertAdjacentHTML('beforeend', `<small class="warn">⚠ ${esc(causeText(a))}: ${esc(a.title)}</small>`);
  }

  const key = `${selected}:${s.nextStop}:${s.moving}`;
  if (key === stopKey) return;
  if (!stopKey.startsWith(`${selected}:`)) renderPhoto(t);
  renderFormation(t, t.s[s.nextStop]);
  const tracks = new Map<number, string>();
  for (const f of t.fo ?? []) for (const st of f.stops) if (st.track) tracks.set(st.id, st.track);
  stopKey = key;
  $('tr-stops').innerHTML = t.s.map((_, i) => {
    const last = i === n - 1;
    const d = t.rt ? (last ? t.aa[i] - t.pa[i] : t.ad[i] - t.pd[i]) : null;
    const cls = i < s.nextStop || (i === s.nextStop && !s.moving && !last && simT >= t.ad[i]) ? 'past' : i === s.nextStop ? 'next' : '';
    const track = tracks.get(day.stops[t.s[i]].id);
    return `<li class="${cls}"><time>${clock(last ? t.pa[i] : t.pd[i])}</time><span>${name(i)}${track ? ` <small>Gl. ${esc(track)}</small>` : ''}</span>`
      + `<span class="delay">${dot(d)}${delayText(d)}</span></li>`;
  }).join('');
}

// Kürzel der Bahnen beim Train Formation Service
const EVU: Record<string, string> = {
  SBB: 'SBBP', 'BLS-bls': 'BLSP', 'SOB-sob': 'SOB', THURBO: 'THURBO', RhB: 'RhB', ZB: 'ZB', TPF: 'TPF', MBC: 'MBC', 'TRN-cmn': 'TRN',
};

/** Tatsächliche Wagenreihung des Zuges nachladen (einmal je Fahrt, nur wenn der Server sie anbietet). */
async function loadFormation(t: Trip) {
  const evu = EVU[t.o];
  if (t.m || !evu || t.fo !== undefined || !/^\d+$/.test(t.nr)) return;
  t.fo = null;
  try {
    const r = await fetch(`api/formation?evu=${evu}&train=${t.nr}&date=${day.date}`, { cache: 'no-store' });
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return;
    const data = (await r.json()) as { formations: Formation[] };
    if (data.formations?.length) { t.fo = data.formations; stopKey = ''; }
  } catch { /* ohne Formationsdaten weiter */ }
}

/** Wagenreihung als Reihe von Kästchen: Klasse, Restaurant, geschlossen; darunter Sektoren. */
function renderFormation(t: Trip, nextStopIndex: number) {
  const box = $('tr-formation');
  const stopId = day.stops[nextStopIndex]?.id;
  const f = t.fo?.find((x) => x.stops.some((st) => st.id === stopId)) ?? t.fo?.[0];
  box.hidden = !f;
  if (!f) return;
  const cars = f.cars.map((c) => {
    const label = c.x ? '✕' : c.r && !c.c1 && !c.c2 ? 'R' : c.c1 && c.c2 ? '1·2' : c.c1 ? '1' : c.c2 ? '2' : '–';
    const kind = c.x ? 'closed' : c.c1 && !c.c2 ? 'first' : c.r ? 'rest' : c.c1 + c.c2 ? 'second' : 'none';
    const extra = [c.r && (c.c1 || c.c2) ? 'Restaurant' : '', c.f ? 'Familienzone' : '', c.b ? 'Velo' : ''].filter(Boolean).join(', ');
    return `<span class="car ${kind}" title="${esc(`${c.t}${c.n ? ` · Wagen ${c.n}` : ''}${extra ? ` · ${extra}` : ''}`)}">${label}`
      + `<small>${esc(c.s || ' ')}</small></span>`;
  }).join('');
  box.innerHTML = `<b>Wagenreihung</b> <small>${f.cars.length} Wagen · ${Math.round(f.length)} m`
    + `${f.seats ? ` · ${f.seats.toLocaleString('de-CH')} Sitzplätze` : ''}</small><div class="cars">${cars}</div>`
    + '<small>1, 2 = Klasse · R = Restaurant · ✕ = geschlossen · Buchstaben = Sektor am ersten Halt</small>';
}

function renderPhoto(t: Trip) {
  const fig = $('tr-photo');
  const hit = vehicleOf(t);
  fig.hidden = !hit;
  if (!hit) return;
  const { v, exact } = hit;
  const note = exact ? `geplante Formation ${t.vb}` : 'Symbolbild, genauer Typ nicht in den offenen Daten';
  fig.innerHTML = (v.photo ? `<img src="${esc(v.photo)}" alt="${esc(v.name)}" loading="lazy">` : '')
    + `<figcaption><b>${esc(v.name)}</b> · ${esc(note)}`
    + (v.photo ? `<br><a href="${esc(v.page!)}" target="_blank" rel="noopener">Foto: ${esc(v.author!)}, ${esc(v.licence!)}, Wikimedia Commons</a>` : '')
    + '</figcaption>';
}

let chartWired = false;

function buildChart() {
  if (live) {
    profile = liveSeries.length ? liveSeries : [sample(day, simT, modes)];
    chartMin = profile[0].t;
    chartMax = Math.max(profile[profile.length - 1].t, chartMin + 1800);
  } else {
    profile = dayProfile(day, modes);
    chartMin = day.tMin;
    chartMax = day.tMax;
  }
  const svg = document.querySelector<SVGSVGElement>('#chart svg')!;
  const share = (b: (typeof profile)[number]) => (b.running >= 20 ? b.late / b.running : 0);
  const top = Math.max(0.1, Math.ceil(Math.max(...profile.map(share)) * 20) / 20);
  const x = (t: number) => ((t - chartMin) / (chartMax - chartMin)) * 1000;
  const y = (v: number) => 100 - (v / top) * 96;
  const pts = profile.map((b) => `${x(b.t).toFixed(1)},${y(share(b)).toFixed(1)}`).join(' L');
  svg.setAttribute('viewBox', '0 0 1000 100');
  svg.innerHTML = `<line class="grid" x1="0" x2="1000" y1="${y(top)}" y2="${y(top)}"/>`
    + `<line class="grid" x1="0" x2="1000" y1="${y(top / 2)}" y2="${y(top / 2)}"/>`
    + `<path class="area" d="M${x(profile[0].t)},100 L${pts} L${x(profile[profile.length - 1].t)},100 Z"/>`
    + `<path class="line" d="M${pts}"/>`
    + `<line class="grid" x1="0" x2="1000" y1="100" y2="100"/>`
    + `<line class="hover" id="ch-hover" y1="0" y2="100" visibility="hidden"/><line class="head" id="ch-head" y1="0" y2="100"/>`;
  document.querySelector('.chart-title')!.textContent =
    `Anteil Fahrzeuge mit ≥ 3 min Verspätung ${live ? 'seit Seitenaufruf' : 'im Tagesverlauf'} (obere Linie: ${Math.round(top * 100)} %)`;

  const axis = $('chart-axis');
  axis.innerHTML = '';
  const tick = chartMax - chartMin > 21600 ? 7200 : chartMax - chartMin > 3600 ? 1800 : 600;
  for (let h = Math.ceil(chartMin / tick) * tick; h <= chartMax; h += tick) {
    if (x(h) > 20 && x(h) < 980) axis.insertAdjacentHTML('beforeend', `<span style="left:${x(h) / 10}%">${clock(h)}</span>`);
  }

  if (chartWired) return;
  chartWired = true;
  const chart = $('chart'), tip = $('chart-tip');
  const hover = () => document.getElementById('ch-hover')!;
  const share2 = (b: (typeof profile)[number]) => (b.running >= 20 ? b.late / b.running : 0);
  const timeAt = (e: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return { f, t: chartMin + f * (chartMax - chartMin) };
  };
  const scrub = (e: PointerEvent) => { if (live) return; simT = timeAt(e).t; stopKey = ''; };
  chart.addEventListener('pointerdown', (e) => { chart.setPointerCapture(e.pointerId); scrub(e); });
  chart.addEventListener('pointermove', (e) => {
    const { f, t } = timeAt(e);
    if (e.buttons & 1) scrub(e);
    const b = profile.reduce((best, p) => (Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best), profile[0]);
    tip.hidden = false;
    tip.style.left = `${f * 100}%`;
    tip.textContent = `${clock(b.t)} · ${(share2(b) * 100).toFixed(1)} % verspätet · ${b.running} Fahrzeuge · Ø ${(b.mean / 60).toFixed(1)} min`;
    hover().setAttribute('x1', String(f * 1000));
    hover().setAttribute('x2', String(f * 1000));
    hover().setAttribute('visibility', 'visible');
  });
  chart.addEventListener('pointerleave', () => { tip.hidden = true; hover().setAttribute('visibility', 'hidden'); });
}

// ----------------------------------------------------------------- Ablauf

function wireUi() {
  $('play').addEventListener('click', () => { playing = !playing; $('play').textContent = playing ? '❚❚' : '▶'; });
  document.querySelectorAll<HTMLElement>('.speeds button').forEach((b) => b.addEventListener('click', () => setSpeed(Number(b.dataset.speed))));
  document.querySelectorAll<HTMLElement>('.styles button').forEach((b) => b.addEventListener('click', () => setBaseStyle(b.dataset.style!)));
  document.querySelectorAll<HTMLElement>('.modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)));
  $('tr-close').addEventListener('click', () => select(-1));
  document.querySelectorAll<HTMLElement>('.filters button[data-m]').forEach((b) => b.addEventListener('click', () => {
    const m = Number(b.dataset.m);
    modes[m] = !modes[m];
    b.classList.toggle('on', modes[m]);
    b.setAttribute('aria-pressed', String(modes[m]));
    buildChart();
    loadVisibleChunks();
  }));
  const views: Record<string, maplibregl.CameraOptions> = {
    ch: { center: [8.23, 46.82], zoom: 7.3, pitch: 40, bearing: 0 },
    bern: { center: [7.444, 46.948], zoom: 13.2, pitch: 55, bearing: 15 },
  };
  document.querySelectorAll<HTMLElement>('.filters button[data-view]').forEach((b) => b.addEventListener('click', () => {
    if (mode !== 'free') setMode('free');
    map.flyTo({ ...views[b.dataset.view!], duration: 2500 });
  }));
  $('top-list').addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-id]');
    if (li) select(indexOfTrip(li.dataset.id!), 'follow');
  });
  addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).closest?.('input, dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); $('play').click(); }
    if (e.code === 'Escape') { select(-1); closeBoard(); }
    if (e.key === '/') { e.preventDefault(); $<HTMLInputElement>('search').focus(); }
    if (e.key === '?') { e.preventDefault(); openInfo(); }
  });
  $('info-open').addEventListener('click', openInfo);
  $('info-close').addEventListener('click', () => $<HTMLDialogElement>('info').close());
  $('share').addEventListener('click', async () => {
    writeHash();
    try {
      await navigator.clipboard.writeText(location.href);
      toast('Link auf diese Ansicht kopiert');
    } catch {
      toast('Link steht in der Adresszeile');
    }
  });
  map.on('moveend', () => writeHash());

  map.on('click', 'oev-alerts', (e) => {
    const f = e.features?.[0];
    if (!f) return;
    const at = (f.geometry as GeoJSON.Point).coordinates as [number, number];
    // Marker links der Mitte platzieren, damit das Seitenpanel die Sprechblase nicht verdeckt
    if (mode !== 'free') setMode('free');
    map.easeTo({ center: at, offset: [innerWidth > 760 ? -170 : 0, 90], duration: 500 });
    showAlerts(Number(f.properties.id), at);
  });
  map.on('mouseenter', 'oev-alerts', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'oev-alerts', () => { map.getCanvas().style.cursor = ''; });
  $('alert-list').addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-alert]');
    const alert = li && alerts.find((a) => a.id === li.dataset.alert);
    if (!alert) return;
    if (!alert.stops.length) {
      // Linienmeldung: eine gerade fahrende Fahrt der Linie zeigen
      const ids = new Set(alert.trips);
      const running = trains.find((s) => ids.has(s.trip.id));
      if (running) select(running.index, 'follow');
      return;
    }
    const stop = day.stops.find((s) => s.id === alert.stops[0]);
    if (!stop) return;
    if (mode !== 'free') setMode('free');
    map.flyTo({ center: stop.p, zoom: Math.max(map.getZoom(), 13.5), duration: 1800 });
    showAlerts(stop.id, stop.p);
  });
  for (const layer of ['oev-stops', 'oev-stops-local']) {
    map.on('click', layer, (e) => {
      // Fahrzeuge und Störungsmarker haben Vorrang
      if (map.queryRenderedFeatures(e.point, { layers: ['oev-trains', 'oev-alerts'].filter((l) => map.getLayer(l)) }).length) return;
      const id = e.features?.[0]?.properties?.id;
      if (id != null) openBoard(Number(id));
    });
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }
  $('bd-close').addEventListener('click', () => closeBoard());
  $('bd-table').addEventListener('click', (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-id]');
    if (tr) select(indexOfTrip(tr.dataset.id!), 'follow');
  });
  wireSearch();
  map.on('click', 'oev-trains', (e) => {
    const id = e.features?.[0]?.properties?.id;
    if (id != null) select(indexOfTrip(String(id)), mode === 'free' ? 'free' : mode);
  });
  map.on('mouseenter', 'oev-trains', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'oev-trains', () => { map.getCanvas().style.cursor = ''; });
  // Wer die Karte selbst verschiebt, übernimmt die Kamera wieder.
  map.on('dragstart', (e) => { if ((e as any).originalEvent && mode !== 'free') setMode('free'); });
  document.querySelector('.styles button[data-style="light"]')!.classList.add('on');
}

let liveClock = () => simT;

// ------------------------------------------------------- Hilfe, Links, Meldungen

function toast(text: string) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout((toast as any).timer);
  (toast as any).timer = setTimeout(() => { el.hidden = true; }, 2600);
}

function openInfo() {
  const [y, m, d] = day.date.split('-');
  $('info-data').textContent = live
    ? `Fahrplan vom ${d}.${m}.${y}, Verspätungen live (alle 30 s), Störungen alle 5 Minuten.`
    : `Wiedergabe der gemessenen Fahrten vom ${d}.${m}.${y}.`;
  $<HTMLDialogElement>('info').showModal();
}

function splash(step: string, error = false) {
  $('splash-step').textContent = step;
  $('splash').classList.toggle('error', error);
}

/**
 * Teilbarer Link: Ansicht und Auswahl im Adress-Anker, z. B.
 * #8.54000,47.37800,14.5,55,20 (Länge, Breite, Zoom, Neigung, Richtung) und &h=8503000 (Haltestelle) oder &f=<Fahrt>.
 */
let hashReady = false;
function writeHash() {
  if (!hashReady || !day) return;
  const c = map.getCenter();
  let h = `#${c.lng.toFixed(5)},${c.lat.toFixed(5)},${map.getZoom().toFixed(1)},${map.getPitch().toFixed(0)},${map.getBearing().toFixed(0)}`;
  if (selected >= 0 && day.trips[selected]) h += `&f=${encodeURIComponent(day.trips[selected].id)}`;
  else if (boardStop != null) h += `&h=${boardStop}`;
  history.replaceState(null, '', h);
}

/** Ansicht und Auswahl aus dem Adress-Anker übernehmen (beim Start). */
async function readHash() {
  const raw = location.hash.slice(1);
  if (!raw) return;
  const [view, ...rest] = raw.split('&');
  const v = view.split(',').map(Number);
  if (v.length >= 3 && v.every((x) => Number.isFinite(x))) {
    map.jumpTo({ center: [v[0], v[1]], zoom: v[2], pitch: v[3] ?? 0, bearing: v[4] ?? 0 });
  }
  const opts = new Map(rest.map((p) => p.split('=') as [string, string]));
  if (opts.has('h')) openBoard(Number(opts.get('h')));
  const tripId = opts.get('f') && decodeURIComponent(opts.get('f')!);
  if (tripId) {
    // Trams und Busse stehen erst nach dem Nachladen der Kacheln zur Verfügung
    for (let k = 0; k < 40 && !day.byId.has(tripId); k++) await new Promise((r) => setTimeout(r, 250));
    const t = day.byId.get(tripId);
    if (t) {
      if (!live && (simT < t.start || simT > t.end)) simT = t.start + 40;
      select(day.trips.indexOf(t), 'follow');
    }
  }
}

// ------------------------------------------------------------- Haltestellen

/** Haltestellenverzeichnis für die Suche: [Nummer, Name, lon, lat, Verkehrsmittel-Bits] */
let places: [number, string, number, number, number][] = [];
let boardStop: number | null = null;
let boardKey = '';
let boardIndex: { trip: Trip; i: number }[] = [];

const stopFeatures = (): GeoJSON.Feature[] => day.stops.map((s) => ({
  type: 'Feature', properties: { n: s.n, m: s.m ?? 0, id: s.id }, geometry: { type: 'Point', coordinates: s.p },
}));

function openBoard(stopId: number) {
  if (selected >= 0) select(-1);
  boardStop = stopId;
  boardKey = '';
  alertPopup?.remove();
  $('board').hidden = false;
  $('top').hidden = true;
  $('alerts').hidden = true;
  renderBoard();
  writeHash();
}

function closeBoard() {
  boardStop = null;
  $('board').hidden = true;
  $('top').hidden = selected >= 0;
  $('alerts').hidden = selected >= 0 || !alerts.length;
  writeHash();
}

/** Abfahrtstafel: die nächsten Abfahrten an der Haltestelle mit Ist-Zeit, Verspätung, Ziel und Gleis. */
function renderBoard() {
  if (boardStop == null || !day) return;
  // Abfahrten der Haltestelle einmal sammeln; neu, wenn Kacheln dazukommen oder wegfallen
  const key = `${boardStop}|${day.trips.length}`;
  if (key !== boardKey) {
    boardKey = key;
    boardIndex = [];
    for (const trip of day.trips) {
      for (let i = 0; i < trip.s.length - 1; i++) {
        if (day.stops[trip.s[i]].id === boardStop) boardIndex.push({ trip, i });
      }
    }
  }
  const place = places.find((p) => p[0] === boardStop);
  const name = place?.[1] ?? day.stops.find((s) => s.id === boardStop)?.n ?? '';
  $('bd-name').textContent = name;
  const rows = boardIndex
    .filter(({ trip, i }) => (trip.x ? trip.pd[i] : trip.ad[i]) >= simT - 30)
    .sort((a, b) => a.trip.pd[a.i] - b.trip.pd[b.i]) // wie auf der Anzeigetafel: nach Fahrplanzeit
    .slice(0, 16);
  $('bd-meta').textContent = boardIndex.length
    ? `${clock(simT)} · ${rows.length ? 'nächste Abfahrten' : 'heute keine weiteren Abfahrten'}`
    : 'Keine Abfahrten geladen (für Trams und Busse hineinzoomen)';
  const body = document.querySelector('#bd-table tbody')!;
  body.innerHTML = rows.map(({ trip, i }) => {
    const d = trip.rt ? trip.ad[i] - trip.pd[i] : null;
    const dest = day.stops[trip.s[trip.s.length - 1]].n;
    const q = trip.q?.[i] ?? -1;
    const track = q >= 0 ? day.quayTracks[q] ?? '' : '';
    const status = trip.x ? '<td class="gone">fällt aus</td>' : `<td class="delay">${dot(d)}${delayText(d)}</td>`;
    return `<tr data-id="${esc(trip.id)}"><td>${clock(trip.pd[i])}</td>${status}`
      + `<td><span class="badge">${esc(trip.l)}</span></td><td class="dest">${esc(dest)}</td><td>${esc(track)}</td></tr>`;
  }).join('');
  const list = alertsByStop.get(boardStop) ?? [];
  $('bd-alerts').innerHTML = list.filter((a) => !a.planned).slice(0, 3)
    .map((a) => `<small class="warn">⚠ ${esc(a.title)}</small>`).join('');
}

// ------------------------------------------------------------------- Suche

const fold = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
let foldedPlaces: string[] = [];

interface Hit { label: string; note: string; run: () => void }

// Deutsche Namen für Orte, die im Fahrplan anders heissen
const ALIASES: Record<string, string> = {
  genf: 'geneve', neuenburg: 'neuchatel', freiburg: 'fribourg', sitten: 'sion', siders: 'sierre', pruntrut: 'porrentruy',
  delsberg: 'delemont', milan: 'milano', mailand: 'milano', bellenz: 'bellinzona', lauis: 'lugano', iferten: 'yverdon',
  murten: 'murten', 'st gallen': 'st gallen', 'st moritz': 'st moritz',
};

function searchHits(query: string): Hit[] {
  let q = fold(query);
  for (const [de, local] of Object.entries(ALIASES)) if (q.startsWith(de)) { q = local + q.slice(de.length); break; }
  if (!q) return [];
  const hits: Hit[] = [];
  // Zugnummer oder Linie unter den gerade fahrenden Fahrzeugen
  const raw = query.trim().toLowerCase();
  const number = raw.replace(/\s+/g, '').replace(/^(zug|ic|ir|re|s|ec|ice|tgv)/, '');
  if (/^\d{2,6}$/.test(number)) {
    const running = trains.find((s) => s.trip.nr === number && !s.trip.m);
    const trip = running?.trip ?? day.trips.find((t) => t.nr === number && !t.m && !t.x);
    if (trip) {
      const dest = day.stops[trip.s[trip.s.length - 1]].n;
      const when = running ? 'unterwegs' : `ab ${clock(trip.pd[0])}`;
      hits.push({
        label: `${trip.l} · Zug ${trip.nr}`, note: `nach ${dest} · ${when}`,
        run: () => {
          if (running) return select(running.index, 'follow');
          if (!live) { simT = trip.start + 40; select(day.trips.indexOf(trip), 'follow'); return; } // Replay: zur Abfahrt springen
          const first = day.stops[trip.s[0]];
          map.flyTo({ center: first.p, zoom: 15, duration: 1600 });
          openBoard(first.id); // Live: Zug fährt noch nicht, Abfahrtstafel am Startbahnhof
        },
      });
    }
  }
  const lines = new Map<string, TrainState[]>();
  for (const s of trains) if (fold(s.trip.l) === q) lines.set(`${s.trip.l}|${s.trip.o}`, [...(lines.get(`${s.trip.l}|${s.trip.o}`) ?? []), s]);
  const c = map.getCenter();
  for (const [key, list] of [...lines].slice(0, 4)) {
    const near = list.reduce((a, b) => (Math.hypot(a.lon - c.lng, a.lat - c.lat) <= Math.hypot(b.lon - c.lng, b.lat - c.lat) ? a : b));
    const [line, op] = key.split('|');
    hits.push({ label: `Linie ${line}`, note: `${list.length} unterwegs · ${op}`, run: () => select(near.index, 'follow') });
  }
  // Haltestellen: genauer Name, dann Namensanfang, dann Wortanfang, dann enthaltener Text;
  // innerhalb gleicher Güte Bahnhöfe vor Tram- und Bushaltestellen und kürzere Namen zuerst
  const scored: [number, number][] = [];
  for (let k = 0; k < foldedPlaces.length; k++) {
    const f = foldedPlaces[k];
    const rank = f === q ? 0 : f.startsWith(q + ' ') ? 1 : f.startsWith(q) ? 2 : f.includes(` ${q}`) ? 3 : f.includes(q) ? 4 : -1;
    if (rank < 0) continue;
    scored.push([k, rank * 1000 + (places[k][4] & 1 ? 0 : 200) + Math.min(199, f.length)]);
  }
  scored.sort((a, b) => a[1] - b[1]);
  for (const [k] of scored.slice(0, 8)) {
    const [id, name, lon, lat, bits] = places[k];
    const modes = [bits & 1 ? 'Zug' : '', bits & 2 ? 'Tram' : '', bits & 4 ? 'Bus' : ''].filter(Boolean).join(' · ');
    hits.push({
      label: name, note: modes,
      run: () => {
        if (mode !== 'free') setMode('free');
        map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 15), duration: 1600 });
        openBoard(id);
      },
    });
  }
  return hits;
}

function wireSearch() {
  const input = $<HTMLInputElement>('search'), list = $('search-results');
  let hits: Hit[] = [], active = 0;
  const show = () => {
    hits = searchHits(input.value);
    active = 0;
    list.hidden = !hits.length;
    list.innerHTML = hits.map((h, k) => `<li role="option" data-k="${k}" aria-selected="${k === active}">${esc(h.label)}<small>${esc(h.note)}</small></li>`).join('');
  };
  const pick = (k: number) => {
    const h = hits[k];
    if (!h) return;
    list.hidden = true;
    input.value = h.label;
    input.blur();
    h.run();
  };
  input.addEventListener('input', show);
  input.addEventListener('focus', show);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // Leertaste und Escape nicht an die Karte
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % Math.max(1, hits.length);
      list.querySelectorAll('li').forEach((li, k) => li.setAttribute('aria-selected', String(k === active)));
    } else if (e.key === 'Enter') { e.preventDefault(); pick(active); }
    else if (e.key === 'Escape') { list.hidden = true; input.blur(); }
  });
  list.addEventListener('mousedown', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-k]');
    if (li) { e.preventDefault(); pick(Number(li.dataset.k)); }
  });
  input.addEventListener('blur', () => { setTimeout(() => { list.hidden = true; }, 150); });
}

async function loadPlaces(date: string, kind: string) {
  try {
    const r = await fetch(`data/${kind}-${date}-stations.json`);
    if (r.ok && (r.headers.get('content-type') ?? '').includes('json')) places = await r.json();
  } catch { /* ohne Verzeichnis: Suche nur über geladene Haltestellen */ }
  if (!places.length) {
    const seen = new Map<number, [number, string, number, number, number]>();
    for (const s of day.stops) if (!seen.has(s.id)) seen.set(s.id, [s.id, s.n, s.p[0], s.p[1], 1 << (s.m ?? 0)]);
    places = [...seen.values()].sort((a, b) => a[1].localeCompare(b[1]));
  }
  foldedPlaces = places.map((p) => fold(p[1]));
}
let alertPopup: maplibregl.Popup | null = null;

/** Meldungen einer Haltestelle als Sprechblase auf der Karte. */
function showAlerts(stopId: number, at: [number, number]) {
  const list = alertsByStop.get(stopId) ?? [];
  if (!list.length) return;
  const name = day.stops.find((s) => s.id === stopId)?.n ?? '';
  const sorted = [...list].sort((a, b) => Number(a.planned) - Number(b.planned) || a.start - b.start);
  const meta = (a: Alert) => (a.planned ? `Geplant ab ${when(a.start)} · ${causeText(a)}`
    : `${causeText(a)}${a.end ? ` · bis ${when(a.end)}` : ''}`);
  const html = `<div class="alert-pop"><h3>${esc(name)}</h3>` + sorted.slice(0, 6).map((a) =>
    `<p class="${a.planned ? 'planned' : ''}"><b>${esc(a.title)}</b><small>${esc(meta(a))}</small>${esc(a.text)}</p>`).join('')
    + (list.length > 6 ? `<p><small>und ${list.length - 6} weitere</small></p>` : '') + '</div>';
  alertPopup?.remove();
  alertPopup = new maplibregl.Popup({ maxWidth: '340px', offset: 12 }).setLngLat(at).setHTML(html).addTo(map);
}

const indexOfTrip = (id: string) => {
  const t = day.byId.get(id);
  return t ? day.trips.indexOf(t) : -1;
};

// ----------------------------------------------------------- Nachladen

let lastLive: LivePayload | null = null;
let loadingChunks = false;

/** Tram- und Buskacheln im Bildausschnitt (plus eine Kachel Rand) nachladen. */
async function loadVisibleChunks() {
  if (loadingChunks || map.getZoom() < 10 || (!modes[1] && !modes[2])) return;
  const b = map.getBounds();
  const [cw, ch] = day.cell;
  const keys: string[] = [];
  for (let i = Math.floor(b.getWest() / cw) - 1; i <= Math.floor(b.getEast() / cw) + 1; i++) {
    for (let j = Math.floor(b.getSouth() / ch) - 1; j <= Math.floor(b.getNorth() / ch) + 1; j++) {
      const k = `${i}_${j}`;
      if (k in day.chunks && !day.loaded.has(k)) keys.push(k);
    }
  }
  if (!keys.length) return;
  loadingChunks = true;
  const selectedTrip = selected >= 0 ? day.trips[selected] : null;
  $('loading').hidden = false;
  try {
    const added = (await Promise.all(keys.map((k) => day.loadChunk(k)))).flat();
    if (!added.length) return;
    // Speicher begrenzen: weit entfernte Kacheln wieder freigeben (ausser der des gewählten Fahrzeugs)
    if (day.loaded.size > 40) {
      const c = map.getCenter();
      const far = [...day.loaded].map((k) => {
        const [i, j] = k.split('_').map(Number);
        return { k, d: Math.hypot((i + 0.5) * cw - c.lng, ((j + 0.5) * ch - c.lat) * 1.4) };
      }).sort((a, b) => b.d - a.d);
      for (const { k } of far.slice(0, day.loaded.size - 30)) {
        if (selectedTrip?.k !== k) day.unloadChunk(k);
      }
    }
    // Indizes haben sich durch das Einsortieren verschoben
    if (selectedTrip) selected = day.trips.indexOf(selectedTrip);
    if (lastLive) applyLive(day, lastLive);
    src('oev-stops')?.setData({
      type: 'FeatureCollection',
      features: stopFeatures(),
    });
    if (alerts.length) drawAlertMarkers();
  } finally {
    loadingChunks = false;
    $('loading').hidden = true;
  }
  loadVisibleChunks(); // falls sich die Ansicht inzwischen bewegt hat
}

async function refreshAlerts() {
  let payload: { alerts: Alert[] } | null = null;
  try {
    const r = await fetch('api/alerts', { cache: 'no-store' });
    if (r.ok) payload = await r.json();
  } catch { /* ohne Störungsdaten weiter */ }
  if (!payload) return;
  alerts = payload.alerts;
  alertsByStop.clear();
  alertsByTrip.clear();
  for (const a of alerts) {
    for (const s of a.stops) alertsByStop.set(s, [...(alertsByStop.get(s) ?? []), a]);
    if (!a.planned) for (const t of a.trips) alertsByTrip.set(t, [...(alertsByTrip.get(t) ?? []), a]);
  }
  drawAlertMarkers();
  // Liste: Meldungen mit Ort, akute Ursachen vor Bauarbeiten
  renderAlertList();
}

function drawAlertMarkers() {
  const byId = new Map(day.stops.map((s) => [s.id, s]));
  src('oev-alerts')?.setData({
    type: 'FeatureCollection',
    features: [...alertsByStop.keys()].filter((id) => byId.has(id)).map((id) => ({
      type: 'Feature',
      properties: { id, p: alertsByStop.get(id)!.every((a) => a.planned) ? 1 : 0 },
      geometry: { type: 'Point', coordinates: byId.get(id)!.p },
    })),
  });
}

function renderAlertList() {
  const rank = (a: Alert) => (a.cause === 'CONSTRUCTION' || a.cause === 'MAINTENANCE' ? 1 : 0);
  // gleichlautende Meldungen (z. B. je Richtung oder Fahrplanjahr) nur einmal auflisten
  const seen = new Set<string>();
  const current = alerts.filter((a) => !a.planned).sort((a, b) => rank(a) - rank(b))
    .filter((a) => !seen.has(a.title) && seen.add(a.title));
  const planned = alerts.filter((a) => a.planned).length;
  $('alert-list').innerHTML = current.slice(0, 10).map((a) => {
    const where = a.stops.length ? causeText(a)
      : a.lines.length ? `Linie ${a.lines.join(', ')} · ${causeText(a)}`
      : `${a.trips.length === 1 ? 'Einzelne Fahrt' : `${a.trips.length} Fahrten`} · ${causeText(a)}`;
    return `<li data-alert="${esc(a.id)}"><span class="warn-dot">!</span><span><b>${esc(a.title)}</b><small>${esc(where)}</small></span></li>`;
  }).join('') + (current.length > 10 ? `<li class="more">und ${current.length - 10} weitere, siehe Marker auf der Karte</li>` : '')
    + (planned ? `<li class="more"><span class="warn-dot planned"></span>${planned} geplante Meldungen in den nächsten 7 Tagen (blasse Marker)</li>` : '');
  document.querySelector('#alerts h2')!.textContent = `Störungen und Hinweise (${current.length})`;
  $('alerts').hidden = selected >= 0 || !alerts.length;
}

async function fetchLive(): Promise<LivePayload | null> {
  try {
    const r = await fetch('api/live', { cache: 'no-store' });
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null;
    return (await r.json()) as LivePayload;
  } catch {
    return null;
  }
}

function liveSubtitle(p: LivePayload): string {
  const at = new Date(p.feedTime * 1000).toLocaleTimeString('de-CH', { timeZone: 'Europe/Zurich' });
  const matched = Object.keys(p.trips).length;
  return `● Live · Verspätungen von ${at} · ${matched.toLocaleString('de-CH')} Fahrten mit Messung`;
}

async function start() {
  splash('Netz, Karte und Fahrplan werden geladen …');
  const [network, index] = await Promise.all([
    loadNetwork(),
    fetch('data/index.json').then((r) => r.json()) as Promise<{ days: string[]; live?: string }>,
    new Promise<void>((resolve) => { map.once('load', () => resolve()); }),
  ]);
  // Live-Modus, wenn ein heutiger Fahrplan vorliegt und der Server antwortet (sonst Replay).
  const probe = index.live ? await fetchLive() : null;
  const first = params.get('mode') === 'replay' ? null : probe;
  live = !!first;
  const date = live ? index.live! : params.get('day') ?? index.days[index.days.length - 1];
  splash(live ? 'Fahrplan von heute wird geladen …' : 'Gemessene Fahrten werden geladen …');
  day = await loadDay(date, network.raw, live ? 'schedule' : 'day');
  loadPlaces(date, live ? 'schedule' : 'day');
  if (first) applyLive(day, first);
  lastLive = first;
  document.querySelectorAll<HTMLElement>('.runmode button').forEach((b) => {
    b.classList.toggle('on', (b.dataset.run === 'live') === live);
    b.hidden = b.dataset.run === 'live' && !probe;
    b.addEventListener('click', () => {
      const u = new URL(location.href);
      u.searchParams.set('mode', b.dataset.run!);
      location.href = u.toString();
    });
  });
  $('play').hidden = live;
  document.querySelector<HTMLElement>('.speeds')!.hidden = live;
  vehicles = await fetch('data/vehicles.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));

  const stops: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: stopFeatures(),
  };
  addOverlay(network, stops);

  const [y, m, d] = date.split('-');
  const running = day.trips.filter((t) => !t.x).length;
  const suffix = online ? '' : ' · Vorschau ohne Kartenhintergrund';
  $('subtitle').textContent = live ? liveSubtitle(first!) + suffix
    : `Ist-Daten vom ${d}.${m}.${y} · ${running.toLocaleString('de-CH')} Fahrten${suffix}`;
  document.querySelector<HTMLElement>('.styles')!.hidden = !online;
  if (params.get('view') === 'bern') map.jumpTo({ center: [7.444, 46.948], zoom: 13.2, pitch: 55, bearing: 15 });
  $('st-cancelled').textContent = String(day.trips.length - running);
  if (live) document.querySelector('#head h1 span')!.innerHTML = 'Live · ganze Schweiz';

  // Start zur aktuellen Uhrzeit ("gestern um diese Zeit") oder ?t=HH:MM
  const now = new Date();
  const [hh, mm] = (params.get('t') ?? `${now.getHours()}:${now.getMinutes()}`).split(':').map(Number);
  simT = live ? first!.now : Math.max(day.tMin, Math.min(day.tMax, hh * 3600 + (mm || 0) * 60));

  wireUi();
  setSpeed(speed);
  map.on('moveend', () => { loadVisibleChunks(); updateBuildings(); });
  buildingLayer.loadIndex().then((ok) => { if (ok) updateBuildings(); });
  loadVisibleChunks();
  if (live) liveSeries.push(sample(day, simT, modes));
  buildChart();

  if (live) {
    let syncedAt = performance.now(), syncedT = first!.now;
    setInterval(async () => {
      const payload = await fetchLive();
      if (!payload) { $('subtitle').textContent = 'Live-Server nicht erreichbar, zeige zuletzt bekannte Verspätungen'; return; }
      applyLive(day, payload);
      lastLive = payload;
      syncedAt = performance.now();
      syncedT = payload.now;
      simT = syncedT;
      liveSeries.push(sample(day, simT, modes));
      if (liveSeries.length > 720) liveSeries.shift();
      $('subtitle').textContent = liveSubtitle(payload) + suffix;
      stopKey = '';
      buildChart();
    }, 30_000);
    refreshAlerts();
    setInterval(refreshAlerts, 300_000);
    // Zwischen zwei Abrufen läuft die Uhr in Echtzeit weiter.
    liveClock = () => syncedT + (performance.now() - syncedAt) / 1000;
  }

  let last = performance.now(), lastUi = 0, lastLook = -1e9;
  const frame = (nowMs: number) => {
    const dt = Math.min(0.25, (nowMs - last) / 1000);
    last = nowMs;
    if (live) simT = liveClock(); else {
      if (playing) simT += dt * speed;
      if (simT > day.tMax) simT = day.tMin;
    }
    if (nowMs - lastLook > 1500) { lastLook = nowMs; updateLook(); }
    updateMap(dt);
    $('clock').textContent = clock(simT, true);
    const head = document.getElementById('ch-head')!;
    const hx = String(Math.min(1000, ((simT - chartMin) / (chartMax - chartMin)) * 1000));
    head.setAttribute('x1', hx);
    head.setAttribute('x2', hx);
    if (nowMs - lastUi > 250) { lastUi = nowMs; renderPanels(); renderBoard(); }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // Für Tests und zum Ausprobieren in der Konsole.
  Object.assign(window, { oev: { map, day, live, layer: trainLayer, buildings: buildingLayer, trainLine: (s: TrainState) => trainLine(day, s, vehicle3d(s.trip).spec.length), updateLook, getLook: () => look, select, setMode, setSpeed, setTime: (t: number) => { simT = t; }, trains: () => trains } });
}

start().then(async () => {
  $('splash').classList.add('done');
  setTimeout(() => $('splash').remove(), 500);
  await readHash();
  hashReady = true;
  writeHash();
}).catch((err) => {
  console.error(err);
  const missing = /index\.json|Unexpected token|JSON/.test(String(err?.message));
  splash(missing
    ? 'Es sind noch keine Fahrplandaten vorhanden. Bitte die Aufbereitung ausführen (siehe README).'
    : `Fehler beim Laden: ${err.message}`, true);
  $('subtitle').textContent = `Fehler beim Laden: ${err.message}`;
});
