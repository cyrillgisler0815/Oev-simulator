// Echte Dachformen: Gebäude aus swissBUILDINGS3D (swisstopo) als eigene 3D-Ebene der Karte.
//
// Die Aufbereitung (pipeline/buildings.py) legt Kacheln von 1 km im Schweizer Landeskoordinatensystem (LV95) ab.
// Jede Kachel enthält Dreiecke mit Ganzzahl-Koordinaten (5 cm) ab ihrem Ursprung. Hier werden die Kacheln im
// Bildausschnitt geladen und mit Sonnenlicht schattiert; Dächer, Flachdächer und Wände bekommen eigene Farben.

import * as maplibregl from 'maplibre-gl';
import type { Look } from './sun';

const SCALE = 0.05;
const TILE = 1000;
const MAX_TILES = 48;

interface Index { tiles: Record<string, [number, number, number]>; areas: number[][] }
interface Tile { vao: WebGLVertexArrayObject; buffers: WebGLBuffer[]; count: number; matrixBase: number[]; used: number }

const VERT = `#version 300 es
in vec3 a_pos; in vec3 a_normal;
uniform mat4 u_m;
out vec3 v_normal;
void main() { gl_Position = u_m * vec4(a_pos, 1.0); v_normal = a_normal; }`;
const FRAG = `#version 300 es
precision mediump float;
in vec3 v_normal;
uniform vec3 u_sun; uniform vec3 u_sunColor; uniform vec3 u_ambient;
out vec4 o_col;
void main() {
  vec3 n = normalize(v_normal);
  vec3 wall = vec3(0.89, 0.86, 0.81);
  vec3 roof = vec3(0.62, 0.33, 0.24);
  vec3 flat_ = vec3(0.60, 0.60, 0.58);
  vec3 base = n.z > 0.97 ? flat_ : (n.z > 0.25 ? roof : wall);
  float sun = max(dot(n, u_sun), 0.0);
  o_col = vec4(base * (u_ambient * 0.92 + u_sunColor * sun * 0.55), 1.0);
}`;

/** LV95 -> WGS84 (Näherungsformel von swisstopo) */
export function lv95ToWgs84(e: number, n: number): [number, number] {
  const y = (e - 2_600_000) / 1_000_000, x = (n - 1_200_000) / 1_000_000;
  const lon = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3;
  const lat = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.014 * x ** 3;
  return [(lon * 100) / 36, (lat * 100) / 36];
}

/** WGS84 -> LV95 (Näherungsformel von swisstopo) */
export function wgs84ToLv95(lon: number, lat: number): [number, number] {
  const p = (lat * 3600 - 169028.66) / 10000, l = (lon * 3600 - 26782.5) / 10000;
  return [
    2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3,
    1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3,
  ];
}

export class BuildingLayer implements maplibregl.CustomLayerInterface {
  id = 'oev-b3d';
  type = 'custom' as const;
  renderingMode = '3d' as const;

  private map!: maplibregl.Map;
  private gl!: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private index: Index | null = null;
  private tiles = new Map<string, Tile>();
  private loading = new Set<string>();
  private look: Look | null = null;
  /** true, wenn im Bildausschnitt vermessene Gebäude gezeigt werden */
  active = false;

  setLook(look: Look): void { this.look = look; }

  async loadIndex(): Promise<boolean> {
    try {
      const r = await fetch('data/b3d/index.json');
      if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return false;
      this.index = await r.json();
      return true;
    } catch {
      return false;
    }
  }

  /** Liegt der Punkt in einem Gebiet mit vermessenen Gebäuden? */
  covers(lon: number, lat: number): boolean {
    return !!this.index?.areas.some((b) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3]);
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'Shader');
      return s;
    };
    this.program = gl.createProgram()!;
    gl.attachShader(this.program, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(this.program, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(this.program);
    this.tiles.clear(); // beim Stilwechsel neu laden: neuer GL-Zustand
  }

  onRemove(): void {
    for (const t of this.tiles.values()) this.free(t);
    this.tiles.clear();
    this.gl.deleteProgram(this.program);
  }

  private free(t: Tile) {
    for (const b of t.buffers) this.gl.deleteBuffer(b);
    this.gl.deleteVertexArray(t.vao);
  }

  /** Kacheln im Bildausschnitt nachladen; aufrufen bei Kartenbewegung. */
  update(): void {
    if (!this.index || !this.map) return;
    const zoom = this.map.getZoom();
    const c = this.map.getCenter();
    this.active = zoom >= 14 && this.covers(c.lng, c.lat);
    if (!this.active) return;
    const b = this.map.getBounds();
    const corners = [b.getSouthWest(), b.getNorthEast(), b.getNorthWest(), b.getSouthEast()].map((p) => wgs84ToLv95(p.lng, p.lat));
    const [cx, cy] = wgs84ToLv95(c.lng, c.lat);
    // Bei schräger Ansicht reicht der Ausschnitt weit zum Horizont: auf 3 km um die Mitte begrenzen
    const clampX = (x: number) => Math.max(cx - 3000, Math.min(cx + 3000, x));
    const clampY = (y: number) => Math.max(cy - 3000, Math.min(cy + 3000, y));
    const xs = corners.map((p) => clampX(p[0])), ys = corners.map((p) => clampY(p[1]));
    const want: string[] = [];
    for (let i = Math.floor(Math.min(...xs) / TILE); i <= Math.floor(Math.max(...xs) / TILE); i++) {
      for (let j = Math.floor(Math.min(...ys) / TILE); j <= Math.floor(Math.max(...ys) / TILE); j++) {
        const key = `${i}_${j}`;
        if (this.index.tiles[key]) want.push(key);
      }
    }
    // nahe Kacheln zuerst
    want.sort((a, b2) => {
      const d = (k: string) => { const [i, j] = k.split('_').map(Number); return ((i + 0.5) * TILE - cx) ** 2 + ((j + 0.5) * TILE - cy) ** 2; };
      return d(a) - d(b2);
    });
    const now = performance.now();
    for (const key of want.slice(0, MAX_TILES)) {
      const t = this.tiles.get(key);
      if (t) t.used = now;
      else if (!this.loading.has(key) && this.loading.size < 4) this.load(key);
    }
    // älteste Kacheln freigeben
    if (this.tiles.size > MAX_TILES) {
      const old = [...this.tiles.entries()].sort((a, b2) => a[1].used - b2[1].used).slice(0, this.tiles.size - MAX_TILES);
      for (const [key, t] of old) { this.free(t); this.tiles.delete(key); }
    }
  }

  private async load(key: string) {
    this.loading.add(key);
    try {
      const r = await fetch(`data/b3d/${key}.bin`);
      if (!r.ok) return;
      const buf = await r.arrayBuffer();
      const n = new DataView(buf).getUint32(0, true);
      const pos = new Int16Array(buf, 4, n * 9);
      // flache Normalen je Dreieck
      const nor = new Int8Array(n * 9);
      for (let t = 0; t < n; t++) {
        const k = t * 9;
        const ux = pos[k + 3] - pos[k], uy = pos[k + 4] - pos[k + 1], uz = pos[k + 5] - pos[k + 2];
        const vx = pos[k + 6] - pos[k], vy = pos[k + 7] - pos[k + 1], vz = pos[k + 8] - pos[k + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
        if (nz < -0.05 || (Math.abs(nz) <= 0.05 && false)) { nx = -nx; ny = -ny; nz = -nz; }
        for (let m = 0; m < 3; m++) {
          nor[k + 3 * m] = Math.round(nx * 127); nor[k + 3 * m + 1] = Math.round(ny * 127); nor[k + 3 * m + 2] = Math.round(nz * 127);
        }
      }
      const gl = this.gl;
      if (!gl) return;
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      const pb = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, pb);
      gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
      const aPos = gl.getAttribLocation(this.program, 'a_pos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.SHORT, false, 0, 0);
      const nb = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, nb);
      gl.bufferData(gl.ARRAY_BUFFER, nor, gl.STATIC_DRAW);
      const aNor = gl.getAttribLocation(this.program, 'a_normal');
      gl.enableVertexAttribArray(aNor);
      gl.vertexAttribPointer(aNor, 3, gl.BYTE, true, 0, 0);
      gl.bindVertexArray(null);
      const [x0, y0, z0] = this.index!.tiles[key];
      this.tiles.set(key, { vao, buffers: [pb, nb], count: n * 3, matrixBase: [x0, y0, z0], used: performance.now() });
      this.map.triggerRepaint();
    } catch {
      /* Kachel fehlt: ohne sie weiter */
    } finally {
      this.loading.delete(key);
    }
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    if (!this.active || !this.tiles.size || !this.look) return;
    const c = args.modelViewProjectionMatrix as unknown as ArrayLike<number>;
    const world = 512 * Math.pow(2, this.map.getZoom());
    gl.useProgram(this.program);
    const L = this.look;
    // Wände nicht zu dunkel: die Sonne steht für die Schattierung mindestens 20° hoch
    const sun = [L.sunDir[0], L.sunDir[1], Math.max(L.sunDir[2], 0.34)];
    const sl = Math.hypot(sun[0], sun[1], sun[2]);
    gl.uniform3f(gl.getUniformLocation(this.program, 'u_sun'), sun[0] / sl, sun[1] / sl, sun[2] / sl);
    gl.uniform3f(gl.getUniformLocation(this.program, 'u_sunColor'), L.sunColor[0], L.sunColor[1], L.sunColor[2]);
    gl.uniform3f(gl.getUniformLocation(this.program, 'u_ambient'), L.ambient[0], L.ambient[1], L.ambient[2]);
    const uM = gl.getUniformLocation(this.program, 'u_m');
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    const m = new Float32Array(16);
    for (const t of this.tiles.values()) {
      const [x0, y0, z0] = t.matrixBase;
      const [lon, lat] = lv95ToWgs84(x0, y0);
      const o = maplibregl.MercatorCoordinate.fromLngLat({ lng: lon, lat }, 0);
      const s = world * o.meterInMercatorCoordinateUnits() * SCALE;
      // Drehung der LV95-Achsen gegenüber Geografisch-Nord (Meridiankonvergenz)
      const [lon2, lat2] = lv95ToWgs84(x0 + 1000, y0);
      const theta = Math.atan2((lat2 - lat) * 111_320, (lon2 - lon) * 111_320 * Math.cos((lat * Math.PI) / 180));
      const cs = Math.cos(theta), sn = Math.sin(theta);
      for (let r = 0; r < 4; r++) {
        m[r] = c[r] * s * cs - c[4 + r] * s * sn;
        m[4 + r] = -c[r] * s * sn - c[4 + r] * s * cs;
        m[8 + r] = c[8 + r] * SCALE;
        m[12 + r] = c[r] * o.x * world + c[4 + r] * o.y * world + c[8 + r] * z0 + c[12 + r];
      }
      gl.uniformMatrix4fv(uM, false, m);
      gl.bindVertexArray(t.vao);
      gl.drawArrays(gl.TRIANGLES, 0, t.count);
    }
    gl.bindVertexArray(null);
  }
}
