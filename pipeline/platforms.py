"""Bahnsteige als Flächen für die 3D-Karte.

SBB-Bahnhöfe: Datensatz "perron" (data.sbb.ch) mit Mittelpunkt, Länge, Fläche und Typ je Perron.
Die Fläche wird entlang des nächsten Gleisverlaufs gelegt. Da das Netz nur eine Mittellinie je
Strecke kennt, werden Perrons, die auf der Mittellinie lägen, daneben geschoben.
Übrige Haltestellen (andere Bahnen, Trams): schematisch zwei Seitenperrons.
"""
from __future__ import annotations

import json
import math
from collections import defaultdict
from pathlib import Path

PERRON_URL = "https://data.sbb.ch/api/explore/v2.1/catalog/datasets/perron/exports/json"
TRACK_CLEARANCE = 1.9  # Abstand Gleisachse – Perronkante in Metern


def wgs84_to_lv95(lon: float, lat: float) -> tuple[float, float]:
    """Näherungsformel von swisstopo."""
    p = (lat * 3600 - 169028.66) / 10000
    l = (lon * 3600 - 26782.5) / 10000
    e = 2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3
    n = 1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3
    return e, n


def _cum(pts):
    out = [0.0]
    for a, b in zip(pts, pts[1:]):
        out.append(out[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
    return out


def _project(pts, cum, x, y):
    """Nächster Punkt auf der Polylinie: (Abstand, Lage entlang, seitlicher Versatz mit Vorzeichen)."""
    best = (math.inf, 0.0, 0.0)
    for i in range(len(pts) - 1):
        ax, ay = pts[i]
        dx, dy = pts[i + 1][0] - ax, pts[i + 1][1] - ay
        seg = dx * dx + dy * dy or 1e-9
        t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / seg))
        px, py = ax + dx * t, ay + dy * t
        dist = math.hypot(x - px, y - py)
        if dist < best[0]:
            side = 1 if dx * (y - ay) - dy * (x - ax) > 0 else -1  # links der Laufrichtung positiv
            best = (dist, cum[i] + math.sqrt(seg) * t, side * dist)
    return best


def _slice(pts, cum, s0, s1):
    s0, s1 = max(0.0, s0), min(cum[-1], s1)
    out = []

    def at(s):
        for i in range(len(pts) - 1):
            if cum[i + 1] >= s:
                f = (s - cum[i]) / ((cum[i + 1] - cum[i]) or 1)
                return (pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f)
        return pts[-1]

    out.append(at(s0))
    out += [p for p, c in zip(pts, cum) if s0 < c < s1]
    out.append(at(s1))
    return out


def _offset(pts, d):
    """Parallele Linie im Abstand d (links positiv)."""
    out = []
    for i, (x, y) in enumerate(pts):
        a, b = pts[max(0, i - 1)], pts[min(len(pts) - 1, i + 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]
        n = math.hypot(dx, dy) or 1
        out.append((x - dy / n * d, y + dx / n * d))
    return out


def _band(line, d, width):
    left, right = _offset(line, d + width / 2), _offset(line, d - width / 2)
    return left + right[::-1] + [left[0]]


class _Tracks:
    def __init__(self, net):
        self.net = net
        self.grid = defaultdict(set)
        for i, e in enumerate(net.edges):
            for (ax, ay), (bx, by) in zip(e["pts"], e["pts"][1:]):
                steps = int(math.hypot(bx - ax, by - ay) // 150) + 1
                for k in range(steps + 1):
                    x, y = ax + (bx - ax) * k / steps, ay + (by - ay) * k / steps
                    self.grid[(int(x // 200), int(y // 200))].add(i)

    def near(self, x, y, tram=False):
        cx, cy = int(x // 200), int(y // 200)
        ids = set()
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                ids |= self.grid.get((cx + i, cy + j), set())
        best = None
        for i in ids:
            e = self.net.edges[i]
            if e["tram"] != tram:
                continue
            dist, s, d = _project(e["pts"], e["cum"], x, y)
            if best is None or dist < best[0]:
                best = (dist, i, s, d)
        return best

    def through(self, i):
        """Kante i, an beiden Enden um die geradeste Fortsetzung verlängert. Liefert (Punkte, Lage des Kantenanfangs)."""
        e = self.net.edges[i]
        pts = list(e["pts"])
        start = 0.0
        for end in (0, 1):
            node = e["a"] if end == 0 else e["b"]
            tip, inner = (pts[0], pts[1]) if end == 0 else (pts[-1], pts[-2])
            hx, hy = tip[0] - inner[0], tip[1] - inner[1]
            best = None
            for _, ref, _, tram in self.net.adj[node]:
                j = abs(ref) - 1
                if j == i or tram != e["tram"]:
                    continue
                other = self.net.edges[j]["pts"]
                other = other if ref > 0 else other[::-1]  # läuft vom Knoten weg
                ox, oy = other[1][0] - other[0][0], other[1][1] - other[0][1]
                cos = (hx * ox + hy * oy) / ((math.hypot(hx, hy) * math.hypot(ox, oy)) or 1)
                if best is None or cos > best[0]:
                    best = (cos, other)
            if best and best[0] > 0.5:
                if end == 0:
                    ext = best[1][::-1][:-1]
                    start = _cum(ext + [pts[0]])[-1]
                    pts = ext + pts
                else:
                    pts = pts + best[1][1:]
        return pts, start


def build(net, stops, stop_idx, perron_path: Path, out_dir: Path, to_wgs84) -> None:
    for e in net.edges:
        e["cum"] = _cum(e["pts"])
    tracks = _Tracks(net)
    features = []
    covered: set[int] = set()

    def add(ring, props):
        coords = [list(to_wgs84(x, y)) for x, y in ring]
        features.append({"type": "Feature", "properties": props, "geometry": {"type": "Polygon", "coordinates": [coords]}})

    def place(x, y, length, width, label, station, tram=False, roof=True, offset=None):
        hit = tracks.near(x, y, tram)
        if hit is None or hit[0] > 120:
            return False
        _, i, s, d = hit
        line, start = tracks.through(i)
        cum = _cum(line)
        mid = start + s
        if offset is not None:
            d = offset
        elif abs(d) < width / 2 + TRACK_CLEARANCE:
            d = math.copysign(width / 2 + TRACK_CLEARANCE, d or 1)
        body = _slice(line, cum, mid - length / 2, mid + length / 2)
        if len(body) < 2:
            return False
        add(_band(body, d, width), {"k": "p", "b": 0, "h": 0.55 if not tram else 0.3, "n": label, "s": station})
        if roof and length >= 120:
            cover = _slice(line, cum, mid - length * 0.22, mid + length * 0.22)
            add(_band(cover, d, max(2.2, width * 0.8)), {"k": "r", "b": 4.9, "h": 5.2})
        return True

    perrons = json.loads(perron_path.read_text(encoding="utf-8"))
    for p in perrons:
        pos = p.get("geopos")
        length = p.get("p_lange") or 0
        if not pos or length < 20:
            continue
        area = p.get("perronflach_brutto_m2") or length * 4
        width = max(2.5, min(12.0, area / length))
        x, y = wgs84_to_lv95(pos["lon"], pos["lat"])
        if place(x, y, length, width, p.get("p_nr") or "", p.get("bps_name") or ""):
            if str(p.get("bpuic") or "").isdigit():
                covered.add(int(p["bpuic"]))
    real = sum(1 for f in features if f["properties"]["k"] == "p")

    # Schematische Seitenperrons für Haltestellen ohne Perrondaten (andere Bahnen, Trams)
    for key, index in stop_idx.items():
        stop = stops[index]
        mode = stop.get("m", 0)
        if key.startswith("sp:") or mode == 2 or stop["id"] in covered:
            continue
        x, y = net.node_xy[key]
        length, width = (45, 2.6) if mode == 1 else (130, 3.6)
        clear = 1.6 if mode == 1 else TRACK_CLEARANCE
        for side in (1, -1):
            place(x, y, length, width, "", stop["n"], tram=mode == 1, roof=False, offset=side * (clear + width / 2))

    out = {"type": "FeatureCollection", "source": "Perrons: © SBB (data.sbb.ch), übrige schematisch", "features": features}
    path = out_dir / "platforms.json"
    path.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    schematic = sum(1 for f in features if f["properties"]["k"] == "p") - real
    print(f"  platforms.json: {real} SBB-Perrons, {schematic} schematische, {path.stat().st_size / 1e6:.1f} MB")
