// 3D-Fahrzeuge als eigene Ebene der Karte (WebGL, ohne zusätzliche Bibliothek).
//
// Jeder Zug wird als Band entlang seiner Mittellinie aufgebaut: Wagen mit Unterboden, Zierband,
// Fensterbändern (ein- oder doppelstöckig), Türen, Dach (Dachmitte = Verspätungsfarbe),
// Faltenbälgen, Drehgestellen, Stromabnehmern, Lokomotive und Stirnseite mit Scheibe und Lichtern.
// Die Beleuchtung (Sonne, Umgebungslicht, Nacht) wird pro Fläche vorberechnet, daher genügt
// ein sehr einfacher Shader.

import * as maplibregl from 'maplibre-gl';
import type { Look } from './sun';
import type { Band, Livery, Spec } from './vehicles3d';

type V3 = [number, number, number];

export interface Body {
  /** Mittellinie als [lon, lat], vom Zugende zur Spitze */
  line: number[][];
  spec: Spec;
  livery: Livery;
  /** Farbe der Dachmitte (Verspätung) */
  accent: V3;
}

type Part = Band | 'roof' | 'accent';
interface Profile { pts: [number, number][]; parts: Part[] }

const profiles = new WeakMap<[number, Band][], Map<number, Profile>>();
/** Querschnitt: (Anteil der halben Breite, Höhe); a > 0 liegt links in Fahrtrichtung. */
function profileOf(spec: Spec): Profile {
  let byRoof = profiles.get(spec.sides);
  if (!byRoof) profiles.set(spec.sides, (byRoof = new Map()));
  let p = byRoof.get(spec.roof);
  if (!p) {
    const n = spec.sides.length;
    const pts: [number, number][] = [], parts: Part[] = [];
    for (let i = 0; i < n; i++) { pts.push([1, spec.sides[i][0]]); if (i) parts.push(spec.sides[i][1]); }
    pts.push([0.7, spec.roof], [-0.7, spec.roof]);
    parts.push('roof', 'accent', 'roof');
    for (let i = n - 1; i >= 0; i--) { pts.push([-1, spec.sides[i][0]]); if (i) parts.push(spec.sides[i][1]); }
    byRoof.set(spec.roof, (p = { pts, parts }));
  }
  return p;
}

const VERT = `#version 300 es
in vec3 a_pos; in vec4 a_col; uniform mat4 u_m; out vec4 v_col;
void main() { gl_Position = u_m * vec4(a_pos, 1.0); v_col = a_col; }`;
const FRAG = `#version 300 es
precision mediump float; in vec4 v_col; out vec4 o_col;
void main() { o_col = vec4(v_col.rgb, 1.0); }`;

const M_PER_DEG = 111_320;
const DARK: V3 = [0.15, 0.15, 0.16];
const ROOF: V3 = [0.6, 0.62, 0.64];
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const mix = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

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
  private pos = new Float32Array(1 << 19);
  private col = new Uint8Array((1 << 19) / 3 * 4);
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
    while ((this.count + vertices) * 3 > this.pos.length) {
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
    this.ensure(3);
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
    // Nachts leuchten die Fahrzeuge selbst (Innenbeleuchtung), sonst gehen sie auf der dunklen Karte unter.
    const glow = 0.55 * L.night;
    return [0, 1, 2].map((i) => base[i] * (L.ambient[i] * 0.78 + L.sunColor[i] * sun * 0.62 + glow)) as V3;
  }

  /**
   * Alle Fahrzeuge neu aufbauen; Koordinaten sind Meter relativ zur Kartenmitte.
   * `detail` steuert die Feinheit (ab 1.5 mit Türen, Drehgestellen, Stromabnehmern),
   * `grow` vergrössert die Fahrzeuge aus der Ferne, `far` färbt Fenster dann in Lackfarbe.
   */
  setBodies(bodies: Body[], detail: number, grow = 1, far = 0): void {
    if (!this.look) return;
    const center = this.map.getCenter();
    this.origin = { lon: center.lng, lat: center.lat };
    this.count = 0;
    const kx = M_PER_DEG * Math.cos((center.lat * Math.PI) / 180), ky = M_PER_DEG;
    const night = this.look.night;
    const glass: V3 = [0.2 + 0.8 * night, 0.26 + 0.6 * night, 0.33 + 0.22 * night];
    const fine = detail >= 1.5;

    for (const body of bodies) {
      const spec = body.spec, livery = body.livery;
      const prof = profileOf(spec);
      const NP = prof.pts.length;
      const HW = spec.hw * grow;
      const glassB = mix(glass, body.livery.body, far * 0.85);

      // Mittellinie in Metern, mit Höhe aus dem Gelände
      const pts = body.line.map((p) => [(p[0] - this.origin.lon) * kx, (p[1] - this.origin.lat) * ky]);
      if (pts.length < 2) continue;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const total = cum[cum.length - 1];
      if (total < 3) continue;
      const elev = (u: number): number => {
        const i = Math.min(body.line.length - 1, Math.round(clamp01(u / total) * (body.line.length - 1)));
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
      type Frame = ReturnType<typeof frame>;

      /** Querschnitt an der Stelle u; `squeeze` verkleinert ihn (Faltenbalg). */
      const section = (u: number, squeeze = 1): V3[] => {
        const f = frame(u);
        const toEnd = Math.min(u, total - u);
        const t = spec.nose > 0 ? clamp01(toEnd / spec.nose) : 1;
        const w = (0.58 + 0.42 * Math.sqrt(t)) * squeeze;
        const drop = (1 - t) * 0.5;
        const topSide = spec.sides[spec.sides.length - 1][0];
        return prof.pts.map(([a, h]) => {
          const hh = (h >= topSide ? h - drop * (h - topSide + 0.55) : h) * (squeeze < 1 && h > 1 ? 0.96 : 1) * grow;
          const lat = a * HW * w;
          return [f.x - f.dy * lat, f.y + f.dx * lat, f.z + hh] as V3;
        });
      };
      const strip = (prev: V3[], cur: V3[], color: (part: Part) => V3 | null) => {
        const ax = (cur[0][0] + cur[NP - 1][0]) / 2, ay = (cur[0][1] + cur[NP - 1][1]) / 2, az = cur[0][2] + 2 * grow;
        for (let i = 0; i < NP - 1; i++) {
          const base = color(prof.parts[i]);
          if (!base) { this.quad(prev[i], prev[i + 1], cur[i + 1], cur[i], glassB); continue; }
          const e = [prev[i + 1][0] - prev[i][0], prev[i + 1][1] - prev[i][1], prev[i + 1][2] - prev[i][2]];
          const al = [cur[i][0] - prev[i][0], cur[i][1] - prev[i][1], cur[i][2] - prev[i][2]];
          let n: V3 = [e[1] * al[2] - e[2] * al[1], e[2] * al[0] - e[0] * al[2], e[0] * al[1] - e[1] * al[0]];
          const len = Math.hypot(n[0], n[1], n[2]) || 1;
          n = [n[0] / len, n[1] / len, n[2] / len];
          // nach aussen ausrichten: Mittelpunkt der Fläche relativ zur Mittelachse
          const mx = (cur[i][0] + cur[i + 1][0]) / 2 - ax, my = (cur[i][1] + cur[i + 1][1]) / 2 - ay, mz = (cur[i][2] + cur[i + 1][2]) / 2 - az;
          if (n[0] * mx + n[1] * my + n[2] * mz < 0) n = [-n[0], -n[1], -n[2]];
          this.quad(prev[i], prev[i + 1], cur[i + 1], cur[i], this.lit(base, n));
        }
      };
      const box = (f: Frame, u0: number, u1: number, lat0: number, lat1: number, z0: number, z1: number, color: V3) => {
        const a = frame(u0), b = frame(u1);
        const p = (g: Frame, lat: number, z: number): V3 => [g.x - g.dy * lat, g.y + g.dx * lat, g.z + z * grow];
        const side = (lat: number, sign: number) =>
          this.quad(p(a, lat, z0), p(a, lat, z1), p(b, lat, z1), p(b, lat, z0), this.lit(color, [-f.dy * sign, f.dx * sign, 0]));
        side(lat0, -1);
        side(lat1, 1);
        this.quad(p(a, lat0, z1), p(a, lat1, z1), p(b, lat1, z1), p(b, lat0, z1), this.lit(color, [0, 0, 1]));
      };

      const cars = Math.max(1, Math.round(total / spec.car));
      const carLen = total / cars;
      const maxSeg = 26 / Math.max(1, Math.round(3 * detail));
      const topSide = spec.sides[spec.sides.length - 1][0];

      for (let c = 0; c < cars; c++) {
        const u0 = c * carLen + spec.gap / 2, u1 = (c + 1) * carLen - spec.gap / 2;
        const isLoco = spec.loco && c === cars - 1;
        // Abschnitte des Wagens: Türen als eigene Stücke, lange Stücke für Kurven unterteilen
        const marks: [number, boolean][] = [[u0, false]];
        if (fine && !isLoco) {
          for (const d of spec.doors) {
            const m = u0 + (u1 - u0) * d;
            if (m - 0.75 > marks[marks.length - 1][0] + 0.3 && m + 0.75 < u1 - 0.3) marks.push([m - 0.75, true], [m + 0.75, false]);
          }
        }
        marks.push([u1, false]);
        let prev = section(u0);
        for (let s = 0; s < marks.length - 1; s++) {
          const [a, door] = marks[s], b = marks[s + 1][0];
          const pieces = Math.max(1, Math.ceil((b - a) / maxSeg));
          for (let q = 1; q <= pieces; q++) {
            const u = a + ((b - a) * q) / pieces;
            const cur = section(u);
            const mid = u - (b - a) / pieces / 2;
            const inNose = spec.nose > 0 && Math.min(mid, total - mid) < spec.nose * 0.85;
            strip(prev, cur, (part) => {
              if (part === 'under') return DARK;
              if (part === 'roof') return ROOF;
              if (part === 'accent') return body.accent;
              if (isLoco) return part === 'stripe' ? DARK : livery.nose;
              if (part === 'glass') return door ? mix(livery.door, DARK, 0.25) : null;
              if (door) return livery.door;
              if (inNose) return livery.nose;
              return part === 'stripe' ? livery.stripe : livery.body;
            });
            prev = cur;
          }
        }

        if (fine) {
          const f = frame((u0 + u1) / 2);
          // Drehgestelle
          if (spec.bogies) {
            for (const at of spec.bellows ? [0.04, 0.96] : [0.16, 0.84]) {
              const m = u0 + (u1 - u0) * at;
              box(f, m - 1.3, m + 1.3, -HW * 0.8, HW * 0.8, 0.05, spec.sides[1][0], [0.11, 0.11, 0.12]);
            }
          }
          // Stromabnehmer
          if (spec.panto.some((p) => (p < 0 ? cars + p : p) === c)) {
            const m = (u0 + u1) / 2, top = spec.roof + 1.25;
            const steel: V3 = [0.2, 0.2, 0.22];
            box(f, m - 0.12, m + 0.12, -HW * 0.62, HW * 0.62, top - 0.08, top, steel);
            const a = frame(m - 1.5), b = frame(m);
            for (const lat of [-0.3, 0.3]) {
              const p0: V3 = [a.x - a.dy * lat, a.y + a.dx * lat, a.z + spec.roof * grow];
              const p1: V3 = [b.x - b.dy * lat, b.y + b.dx * lat, b.z + (top - 0.08) * grow];
              this.quad(p0, [p0[0], p0[1], p0[2] + 0.1], [p1[0], p1[1], p1[2] + 0.1], p1, this.lit(steel, [0, 0, 1]));
            }
          }
        }

        // Faltenbalg zum nächsten Wagen
        if (spec.gap > 0 && spec.bellows && c < cars - 1) {
          const next = (c + 1) * carLen + spec.gap / 2;
          strip(section(u1, 0.88), section(next, 0.88), (part) => (part === 'accent' ? body.accent : [0.2, 0.2, 0.21]));
        }

        // Stirnflächen: an jedem Wagenende, an den Zugenden mit Scheibe und Lichtern
        const capAt = (u: number, forward: boolean, end: 'head' | 'tail' | null) => {
          const sec = section(u);
          const f = frame(u);
          const sign = forward ? 1 : -1;
          const n: V3 = [f.dx * sign, f.dy * sign, 0];
          const cx = (sec[0][0] + sec[NP - 1][0]) / 2, cy = (sec[0][1] + sec[NP - 1][1]) / 2;
          const mid: V3 = [cx, cy, f.z + ((spec.sides[0][0] + topSide) / 2) * grow];
          const wall = this.lit(end ? livery.nose : mix(livery.body, DARK, 0.3), n);
          for (let i = 0; i < NP - 1; i++) this.tri(mid, sec[i], sec[i + 1], wall);
          if (!end) return;
          // Frontscheibe und Lichter, minimal vor der Fläche
          const off = 0.05 * sign;
          const at = (a: number, h: number): V3 => {
            const lat = a * HW * 0.58;
            return [f.x + f.dx * off - f.dy * lat, f.y + f.dy * off + f.dx * lat, f.z + h * grow];
          };
          const wy0 = topSide * 0.47, wy1 = topSide * 0.86;
          this.quad(at(0.9, wy0), at(0.78, wy1), at(-0.78, wy1), at(-0.9, wy0), glassB);
          const lamp: V3 = end === 'head' ? [1, 0.97 - 0.1 * night, 0.82 - 0.2 * night] : [1, 0.12, 0.1];
          const ly = spec.sides[1][0] + 0.1;
          for (const a of [-0.68, 0.68]) this.quad(at(a - 0.16, ly), at(a - 0.16, ly + 0.26), at(a + 0.16, ly + 0.26), at(a + 0.16, ly), lamp);
          if (end === 'head') this.quad(at(-0.12, wy1 + 0.12), at(-0.12, wy1 + 0.32), at(0.12, wy1 + 0.32), at(0.12, wy1 + 0.12), lamp);
        };
        capAt(u0, false, c === 0 ? 'tail' : null);
        capAt(u1, true, c === cars - 1 ? 'head' : null);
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
    // Die Matrix der Karte rechnet horizontal in Bildpunkten der Weltkarte (512 * 2^Zoom) und in der
    // Höhe in Metern. Die Verschiebung wird in doppelter Genauigkeit berechnet, damit nichts zittert.
    const c = args.modelViewProjectionMatrix as unknown as ArrayLike<number>;
    const o = maplibregl.MercatorCoordinate.fromLngLat({ lng: this.origin.lon, lat: this.origin.lat }, 0);
    const world = 512 * Math.pow(2, this.map.getZoom());
    const s = world * o.meterInMercatorCoordinateUnits();
    const m = new Float32Array(16);
    for (let r = 0; r < 4; r++) {
      m[r] = c[r] * s;
      m[4 + r] = -c[4 + r] * s;
      m[8 + r] = c[8 + r];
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
