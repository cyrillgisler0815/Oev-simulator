// 3D-Fahrzeuge als eigene Ebene der Karte (WebGL, ohne zusätzliche Bibliothek).
//
// Jeder Zug wird als Band entlang seiner Mittellinie aufgebaut: Wagen mit Unterboden,
// Sockel, Fensterband, Dachkante und Dach (Dachfarbe = Verspätung), Stirnseite mit
// Scheibe und Scheinwerfern. Die Beleuchtung (Sonne, Umgebungslicht, Nacht) wird pro
// Fläche vorberechnet, daher genügt ein sehr einfacher Shader.

import * as maplibregl from 'maplibre-gl';
import type { Look } from './sun';

type V3 = [number, number, number];

export interface Body {
  /** Mittellinie als [lon, lat], vom Zugende zur Spitze */
  line: number[][];
  kind: 'rail' | 'tram' | 'bus';
  lower: V3;
  upper: V3;
  /** Farbe der Dachmitte (Verspätung) */
  accent: V3;
}

interface Dims { car: number; gap: number; hw: number; h: [number, number, number, number, number, number]; nose: number; segs: number }

const DIMS: Record<Body['kind'], Dims> = {
  rail: { car: 26, gap: 0.5, hw: 1.5, h: [0.55, 1.0, 1.5, 2.75, 3.45, 3.9], nose: 3.4, segs: 3 },
  tram: { car: 14, gap: 0, hw: 1.3, h: [0.4, 0.8, 1.2, 2.45, 3.15, 3.5], nose: 2.2, segs: 3 },
  bus: { car: 9, gap: 0, hw: 1.28, h: [0.35, 0.7, 1.05, 2.25, 2.85, 3.05], nose: 0, segs: 2 },
};

// Querschnitt: (Anteil der halben Breite, Höhenindex); a > 0 liegt links in Fahrtrichtung.
const PROFILE: [number, number][] = [
  [1, 0], [1, 1], [1, 2], [1, 3], [1, 4], [0.72, 5], [-0.72, 5], [-1, 4], [-1, 3], [-1, 2], [-1, 1], [-1, 0],
];
// Teilfläche i zwischen PROFILE[i] und PROFILE[i + 1]: 0 Unterboden, 1 Sockel, 2 Fenster, 3 Oberteil, 4/6 Dachschräge, 5 Dachmitte
const BAND = ['under', 'lower', 'glass', 'upper', 'roof', 'accent', 'roof', 'upper', 'glass', 'lower', 'under'] as const;

const VERT = `#version 300 es
in vec3 a_pos; in vec4 a_col; uniform mat4 u_m; out vec4 v_col;
void main() { gl_Position = u_m * vec4(a_pos, 1.0); v_col = a_col; }`;
const FRAG = `#version 300 es
precision mediump float; in vec4 v_col; out vec4 o_col;
void main() { o_col = vec4(v_col.rgb, 1.0); }`;

const M_PER_DEG = 111_320;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export class TrainLayer implements maplibregl.CustomLayerInterface {
  id = 'oev-bodies3d';
  type = 'custom' as const;
  renderingMode = '3d' as const;

  private map!: maplibregl.Map;
  private gl!: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private vao!: WebGLVertexArrayObject;
  private posBuf!: WebGLBuffer;
  private colBuf!: WebGLBuffer;
  private pos = new Float32Array(1 << 18);
  private col = new Uint8Array(1 << 17);
  private count = 0;
  private dirty = false;
  private origin = { lon: 0, lat: 0 };
  private look: Look | null = null;
  triangles = 0;

  setLook(look: Look): void { this.look = look; }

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
    this.vao = gl.createVertexArray()!;
    this.posBuf = gl.createBuffer()!;
    this.colBuf = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    const aPos = gl.getAttribLocation(this.program, 'a_pos');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
    const aCol = gl.getAttribLocation(this.program, 'a_col');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuf);
    gl.enableVertexAttribArray(aCol);
    gl.vertexAttribPointer(aCol, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindVertexArray(null);
  }

  onRemove(): void {
    const gl = this.gl;
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.posBuf);
    gl.deleteBuffer(this.colBuf);
    gl.deleteVertexArray(this.vao);
  }

  // ----------------------------------------------------------- Geometrie

  private ensure(vertices: number): void {
    if ((this.count + vertices) * 3 > this.pos.length) {
      const grown = new Float32Array(this.pos.length * 2);
      grown.set(this.pos);
      this.pos = grown;
      const grownCol = new Uint8Array(this.col.length * 2);
      grownCol.set(this.col);
      this.col = grownCol;
    }
  }

  private vertex(p: V3, c: V3): void {
    const i = this.count++;
    this.pos[3 * i] = p[0]; this.pos[3 * i + 1] = p[1]; this.pos[3 * i + 2] = p[2];
    this.col[4 * i] = clamp01(c[0]) * 255; this.col[4 * i + 1] = clamp01(c[1]) * 255;
    this.col[4 * i + 2] = clamp01(c[2]) * 255; this.col[4 * i + 3] = 255;
  }

  private tri(a: V3, b: V3, c: V3, color: V3): void {
    this.vertex(a, color); this.vertex(b, color); this.vertex(c, color);
  }

  private quad(a: V3, b: V3, c: V3, d: V3, color: V3): void {
    this.tri(a, b, c, color);
    this.tri(a, c, d, color);
  }

  /** Grundfarbe mit Sonne und Umgebungslicht; n ist die nach aussen zeigende Flächennormale. */
  private lit(base: V3, n: V3): V3 {
    const L = this.look!;
    const sun = Math.max(0, n[0] * L.sunDir[0] + n[1] * L.sunDir[1] + n[2] * L.sunDir[2]);
    return [0, 1, 2].map((i) => base[i] * (L.ambient[i] * 0.78 + L.sunColor[i] * sun * 0.62)) as V3;
  }

  /** Alle Fahrzeuge neu aufbauen; Koordinaten sind Meter relativ zur Kartenmitte. */
  /** `grow` vergrössert die Fahrzeuge aus der Ferne, damit sie lesbar bleiben (1 = Originalgrösse). */
  setBodies(bodies: Body[], detail: number, grow = 1, far = 0): void {
    if (!this.look) return;
    const center = this.map.getCenter();
    this.origin = { lon: center.lng, lat: center.lat };
    this.count = 0;
    const kx = M_PER_DEG * Math.cos((center.lat * Math.PI) / 180), ky = M_PER_DEG;
    const L = this.look;
    const night = L.night;
    const glass: V3 = [0.2 + 0.8 * night, 0.26 + 0.6 * night, 0.33 + 0.22 * night];
    const under: V3 = [0.16, 0.16, 0.17];
    const roofGrey: V3 = [0.62, 0.64, 0.66];

    for (const body of bodies) {
      const dims = DIMS[body.kind];
      const H = dims.h.map((v) => v * grow) as Dims['h'];
      const HW = dims.hw * grow;
      const glassB: V3 = [0, 1, 2].map((i) => glass[i] + (body.upper[i] * 0.8 - glass[i]) * far) as V3;
      // Mittellinie in Metern, mit Höhe aus dem Gelände
      const pts = body.line.map((p) => [(p[0] - this.origin.lon) * kx, (p[1] - this.origin.lat) * ky]);
      if (pts.length < 2) continue;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const total = cum[cum.length - 1];
      if (total < 3) continue;
      const elev = (u: number): number => {
        const f = clamp01(u / total);
        const i = Math.min(body.line.length - 1, Math.round(f * (body.line.length - 1)));
        return this.map.queryTerrainElevation({ lng: body.line[i][0], lat: body.line[i][1] }) ?? 0;
      };
      const e0 = elev(0), e1 = total > 60 ? elev(total / 2) : e0, e2 = elev(total);
      const ground = (u: number) => (u < total / 2 ? e0 + (e1 - e0) * (u / (total / 2)) : e1 + (e2 - e1) * ((u - total / 2) / (total / 2)));

      let k = 0;
      const frame = (u: number) => {
        u = Math.max(0, Math.min(total, u));
        while (k < pts.length - 2 && cum[k + 1] < u) k++;
        while (k > 0 && cum[k] > u) k--;
        const span = cum[k + 1] - cum[k] || 1;
        const f = (u - cum[k]) / span;
        const dx = pts[k + 1][0] - pts[k][0], dy = pts[k + 1][1] - pts[k][1];
        const n = Math.hypot(dx, dy) || 1;
        return { x: pts[k][0] + dx * f, y: pts[k][1] + dy * f, z: ground(u), dx: dx / n, dy: dy / n };
      };

      const cars = Math.max(1, Math.round(total / dims.car));
      const carLen = total / cars;
      const nSeg = Math.max(1, Math.round(dims.segs * detail));
      const colors = {
        under, glass: glassB, roof: roofGrey, lower: body.lower, upper: body.upper, accent: body.accent,
      } as Record<(typeof BAND)[number], V3>;

      const section = (u: number) => {
        const f = frame(u);
        const toEnd = Math.min(u, total - u);
        const w = dims.nose > 0 ? 0.6 + 0.4 * Math.sqrt(clamp01(toEnd / dims.nose)) : 1;
        const roofDrop = dims.nose > 0 ? 0.25 * grow * (1 - clamp01(toEnd / dims.nose)) : 0;
        return PROFILE.map(([a, hi]) => {
          const h = H[hi] - (hi >= 4 ? roofDrop : 0);
          const lat = a * HW * w;
          return [f.x - f.dy * lat, f.y + f.dx * lat, f.z + h] as V3;
        });
      };

      this.ensure(cars * (nSeg * 66 + 80) + 200);
      for (let c = 0; c < cars; c++) {
        const u0 = c * carLen + dims.gap / 2, u1 = (c + 1) * carLen - dims.gap / 2;
        let prev = section(u0);
        for (let s = 1; s <= nSeg; s++) {
          const cur = section(u0 + ((u1 - u0) * s) / nSeg);
          for (let i = 0; i < PROFILE.length - 1; i++) {
            const band = BAND[i];
            // Normale der Teilfläche: Querschnitts-Kante gedreht, nach aussen
            const da = cur[i + 1][0] - cur[i][0], db = cur[i + 1][1] - cur[i][1], dz = cur[i + 1][2] - cur[i][2];
            const e0v = [prev[i + 1][0] - prev[i][0], prev[i + 1][1] - prev[i][1], prev[i + 1][2] - prev[i][2]];
            const along = [cur[i][0] - prev[i][0], cur[i][1] - prev[i][1], cur[i][2] - prev[i][2]];
            let n: V3 = [
              e0v[1] * along[2] - e0v[2] * along[1], e0v[2] * along[0] - e0v[0] * along[2], e0v[0] * along[1] - e0v[1] * along[0],
            ];
            const len = Math.hypot(...n) || 1;
            n = [n[0] / len, n[1] / len, n[2] / len];
            // nach aussen ausrichten: Mittelpunkt der Fläche relativ zur Mittelachse
            const mx = (cur[i][0] + cur[i + 1][0]) / 2 - (cur[0][0] + cur[PROFILE.length - 1][0]) / 2;
            const my = (cur[i][1] + cur[i + 1][1]) / 2 - (cur[0][1] + cur[PROFILE.length - 1][1]) / 2;
            const mz = (cur[i][2] + cur[i + 1][2]) / 2 - (cur[0][2] + 2);
            if (n[0] * mx + n[1] * my + n[2] * mz < 0) n = [-n[0], -n[1], -n[2]];
            void da; void db; void dz;
            const color = band === 'glass' ? glassB : this.lit(colors[band], n);
            this.quad(prev[i], prev[i + 1], cur[i + 1], cur[i], color);
          }
          prev = cur;
        }
        // Stirnflächen: bei Einzelwagen an jedem Wagenende, sonst nur an den Zugenden
        const capAt = (u: number, forward: boolean, end: 'head' | 'tail' | null) => {
          const sec = section(u);
          const f = frame(u);
          const sign = forward ? 1 : -1;
          const n: V3 = [f.dx * sign, f.dy * sign, 0];
          const cx = (sec[0][0] + sec[PROFILE.length - 1][0]) / 2, cy = (sec[0][1] + sec[PROFILE.length - 1][1]) / 2;
          const mid: V3 = [cx, cy, f.z + (H[0] + H[4]) / 2];
          const wall = this.lit(end ? body.lower : [body.upper[0] * 0.85, body.upper[1] * 0.85, body.upper[2] * 0.85], n);
          for (let i = 0; i < PROFILE.length - 1; i++) this.tri(mid, sec[i], sec[i + 1], wall);
          if (!end) return;
          // Frontscheibe und Lichter, minimal vor der Fläche
          const off = 0.04 * sign;
          const at = (a: number, h: number): V3 => {
            const lat = a * HW * 0.62;
            return [f.x + f.dx * off - f.dy * lat, f.y + f.dy * off + f.dx * lat, f.z + h];
          };
          const wy0 = H[2] - 0.05, wy1 = H[3] + 0.35;
          this.quad(at(1, wy0), at(1, wy1), at(-1, wy1), at(-1, wy0), glassB);
          const lamp = end === 'head' ? ([1, 0.97 - 0.1 * night, 0.82 - 0.2 * night] as V3) : ([1, 0.12, 0.1] as V3);
          const size = 0.1;
          for (const a of [-1.45, 1.45]) {
            this.quad(at(a - size * 2, H[1] - 0.02), at(a - size * 2, H[1] + 0.25), at(a + size * 2, H[1] + 0.25), at(a + size * 2, H[1] - 0.02), lamp);
          }
        };
        if (dims.gap > 0) {
          capAt(u0, false, c === 0 ? 'tail' : null);
          capAt(u1, true, c === cars - 1 ? 'head' : null);
        } else {
          if (c === 0) capAt(u0, false, 'tail');
          if (c === cars - 1) capAt(u1, true, 'head');
        }
      }
    }
    this.triangles = this.count / 3;
    this.dirty = true;
  }

  // ------------------------------------------------------------- Zeichnen

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    if (!this.count) return;
    if (this.dirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.pos.subarray(0, this.count * 3), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.col.subarray(0, this.count * 4), gl.DYNAMIC_DRAW);
      this.dirty = false;
    }
    // Matrix: Meter (Osten, Norden, oben) relativ zur Kartenmitte -> Bildschirm.
    // Die Matrix der Karte rechnet horizontal in Bildpunkten der Weltkarte (512 * 2^Zoom), die Verschiebung
    // wird in doppelter Genauigkeit berechnet, damit nichts zittert.
    const c = args.modelViewProjectionMatrix as unknown as ArrayLike<number>;
    const o = maplibregl.MercatorCoordinate.fromLngLat({ lng: this.origin.lon, lat: this.origin.lat }, 0);
    const world = 512 * Math.pow(2, this.map.getZoom());
    const s = world * o.meterInMercatorCoordinateUnits();
    const m = new Float32Array(16);
    for (let r = 0; r < 4; r++) {
      m[r] = c[r] * s;
      m[4 + r] = -c[4 + r] * s;
      m[8 + r] = c[8 + r]; // die Höhe rechnet die Karte in Metern
      m[12 + r] = c[r] * o.x * world + c[4 + r] * o.y * world + c[12 + r];
    }
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.program, 'u_m'), false, m);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, this.count);
    gl.bindVertexArray(null);
  }
}
