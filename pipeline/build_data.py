#!/usr/bin/env python3
"""Bereitet Schweizer Open Data für den ÖV-Simulator auf.

Quellen (alle frei nutzbar, Quellenangabe nötig):
  * Schienennetz: BAV / swisstopo, ch.bav.schienennetz (GeoPackage, LV95)
  * Ist-Daten:    opentransportdata.swiss, Datensatz "ist-daten-v2"
                  (Soll- und Ist-Zeiten aller Fahrten eines Betriebstages)

Ausgabe (public/data/):
  * network.json         Streckensegmente als Polylinien (WGS84)
  * day-YYYY-MM-DD.json  Zugfahrten des Tages mit Soll-Zeiten und Verspätungen
  * index.json           Liste der vorhandenen Tage

Aufruf:
  python3 pipeline/build_data.py                 # neuester Tag, lädt Daten herunter
  python3 pipeline/build_data.py --ist datei.csv --net netz.gpkg

Nur Standardbibliothek, keine Abhängigkeiten.
"""
from __future__ import annotations

import argparse
import csv
import heapq
import json
import math
import sqlite3
import struct
import sys
import urllib.request
from collections import defaultdict
from datetime import datetime
from pathlib import Path

NET_URL = "https://data.geo.admin.ch/ch.bav.schienennetz/schienennetz/schienennetz_2056_de.gpkg"
IST_URL = "https://data.opentransportdata.swiss/dataset/ist-daten-v2/permalink"

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache"
OUT = ROOT / "public" / "data"

# Fahrten gelten als Zug, wenn PRODUKT_ID einem dieser Werte entspricht.
RAIL_PRODUCTS = {"Zug", "Zahnradbahn"}
# Segmente reiner Tram-/Stadtbahnbetreiber werden für Züge nicht befahren.
TRAM_OPERATORS = {"VBZ", "BVB", "TPG", "SVB", "VBG", "TL"}


# ---------------------------------------------------------------- Geometrie

def lv95_to_wgs84(e: float, n: float) -> tuple[float, float]:
    """Näherungsformel von swisstopo (Genauigkeit ca. 1 m)."""
    y = (e - 2_600_000) / 1_000_000
    x = (n - 1_200_000) / 1_000_000
    lon = (2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x
           - 0.0436 * y ** 3)
    lat = (16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x
           - 0.0447 * y * y * x - 0.0140 * x ** 3)
    return round(lon * 100 / 36, 6), round(lat * 100 / 36, 6)


def parse_gpkg_geom(blob: bytes):
    """GeoPackage-Blob -> ('Point', (x, y)) oder ('Line', [[(x, y), ...], ...])."""
    if blob is None or blob[:2] != b"GP":
        return None
    flags = blob[3]
    env = {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}[(flags >> 1) & 7]
    pos = 8 + env

    def read_geom(pos):
        bo = "<" if blob[pos] == 1 else ">"
        (gtype,) = struct.unpack_from(bo + "I", blob, pos + 1)
        pos += 5
        has_z = bool(gtype & 0x80000000) or 1000 <= gtype % 10000 < 2000 or gtype % 10000 >= 3000
        has_m = bool(gtype & 0x40000000) or gtype % 10000 >= 2000
        dims = 2 + has_z + has_m
        base = (gtype & 0x0FFFFFFF) % 1000
        if base == 1:
            vals = struct.unpack_from(bo + "d" * dims, blob, pos)
            return ("Point", (vals[0], vals[1])), pos + 8 * dims
        if base in (2, 8):  # LineString / CircularString
            (cnt,) = struct.unpack_from(bo + "I", blob, pos)
            pos += 4
            vals = struct.unpack_from(bo + "d" * (dims * cnt), blob, pos)
            pts = [(vals[i * dims], vals[i * dims + 1]) for i in range(cnt)]
            if base == 8:
                pts = densify_arcs(pts)
            return ("Line", [pts]), pos + 8 * dims * cnt
        if base == 9:  # CompoundCurve: Teilstücke hängen aneinander
            (cnt,) = struct.unpack_from(bo + "I", blob, pos)
            pos += 4
            pts = []
            for _ in range(cnt):
                (_, sub), pos = read_geom(pos)
                for part in sub:
                    pts.extend(part[1:] if pts else part)
            return ("Line", [pts]), pos
        if base == 4:  # MultiPoint: erster Punkt genügt
            (cnt,) = struct.unpack_from(bo + "I", blob, pos)
            first = None
            pos += 4
            for _ in range(cnt):
                sub, pos = read_geom(pos)
                first = first or sub
            return first, pos
        if base in (5, 11):  # MultiLineString / MultiCurve
            (cnt,) = struct.unpack_from(bo + "I", blob, pos)
            pos += 4
            parts = []
            for _ in range(cnt):
                (_, sub), pos = read_geom(pos)
                parts.extend(sub)
            return ("Line", parts), pos
        raise ValueError(f"Geometrietyp {gtype} nicht unterstützt")

    return read_geom(pos)[0]


def densify_arcs(pts: list, step: float = 5.0) -> list:
    """Kreisbögen (Start, Zwischenpunkt, Ende, …) in Polylinien umwandeln."""
    out = [pts[0]]
    for i in range(0, len(pts) - 2, 2):
        (x1, y1), (x2, y2), (x3, y3) = pts[i], pts[i + 1], pts[i + 2]
        d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2))
        if abs(d) < 1e-6:  # praktisch gerade
            out += [(x2, y2), (x3, y3)]
            continue
        s1, s2, s3 = x1 * x1 + y1 * y1, x2 * x2 + y2 * y2, x3 * x3 + y3 * y3
        cx = (s1 * (y2 - y3) + s2 * (y3 - y1) + s3 * (y1 - y2)) / d
        cy = (s1 * (x3 - x2) + s2 * (x1 - x3) + s3 * (x2 - x1)) / d
        r = math.hypot(x1 - cx, y1 - cy)
        a1 = math.atan2(y1 - cy, x1 - cx)
        a2 = math.atan2(y2 - cy, x2 - cx)
        a3 = math.atan2(y3 - cy, x3 - cx)
        ccw = (a2 - a1) % math.tau < (a3 - a1) % math.tau
        sweep = (a3 - a1) % math.tau if ccw else -((a1 - a3) % math.tau)
        n = max(2, int(abs(sweep) * r / step))
        out += [(cx + r * math.cos(a1 + sweep * k / n), cy + r * math.sin(a1 + sweep * k / n))
                for k in range(1, n)]
        out.append((x3, y3))
    return out


def simplify(pts: list, tol: float) -> list:
    """Douglas-Peucker in Metern (LV95)."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = pts[a]
        bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy) or 1e-9
        worst, idx = 0.0, -1
        for i in range(a + 1, b):
            px, py = pts[i]
            d = abs(dx * (py - ay) - dy * (px - ax)) / norm
            if d > worst:
                worst, idx = d, i
        if worst > tol:
            keep[idx] = True
            stack.append((a, idx))
            stack.append((idx, b))
    return [p for p, k in zip(pts, keep) if k]


def length(pts: list) -> float:
    return sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts, pts[1:]))


# ------------------------------------------------------------------- Netz

class Network:
    def __init__(self, gpkg: Path):
        db = sqlite3.connect(gpkg)
        self.node_xy: dict[str, tuple[float, float]] = {}
        self.node_name: dict[str, str] = {}
        self.bp_to_node: dict[int, str] = {}
        for oid, num, name, geom in db.execute(
                "select interlis_oid, Betriebspunkt_Nummer, Betriebspunkt_Name, geom from Netzknoten"):
            g = parse_gpkg_geom(geom)
            if not g:
                continue
            self.node_xy[oid] = g[1]
            self.node_name[oid] = name
            if num:
                self.bp_to_node[int(num)] = oid

        # Kanten: Geometrie verläuft immer vom Anfangs- zum Endknoten.
        self.edges: list[dict] = []
        self.adj: dict[str, list[tuple[str, int, float]]] = defaultdict(list)
        for geom, op, tracks, gauge, a, b in db.execute(
                "select geom, Infrastrukturbetr_TUAbkuerzung, AnzahlStreckengleise, Spurweite,"
                " rAnfangsknoten, rEndknoten from Netzsegment"):
            g = parse_gpkg_geom(geom)
            if not g or a not in self.node_xy or b not in self.node_xy:
                continue
            pts = self._join(g[1])
            if len(pts) < 2:
                continue
            ax, ay = self.node_xy[a]
            if math.hypot(pts[0][0] - ax, pts[0][1] - ay) > math.hypot(pts[-1][0] - ax, pts[-1][1] - ay):
                pts.reverse()
            ln = length(pts)
            idx = len(self.edges)
            self.edges.append({
                "pts": simplify(pts, 1.5), "op": op, "tracks": tracks or 1,
                "gauge": gauge, "tram": op in TRAM_OPERATORS, "len": ln,
            })
            # Tramstrecken für Züge unattraktiv machen, aber nicht verbieten.
            cost = ln * (8 if op in TRAM_OPERATORS else 1)
            self.adj[a].append((b, idx + 1, cost))
            self.adj[b].append((a, -(idx + 1), cost))
        self._cache: dict[tuple[str, str], list[int] | None] = {}
        self._sib: dict[str, list[str]] = {}

    @staticmethod
    def _join(parts: list) -> list:
        """Mehrteilige Linien zu einer Polylinie verketten."""
        parts = [p[:] for p in parts if len(p) >= 2]
        if not parts:
            return []
        line = parts.pop(0)
        while parts:
            best = None
            for i, p in enumerate(parts):
                for rev in (False, True):
                    q = p[::-1] if rev else p
                    d_end = math.hypot(q[0][0] - line[-1][0], q[0][1] - line[-1][1])
                    d_start = math.hypot(q[-1][0] - line[0][0], q[-1][1] - line[0][1])
                    for d, at_end in ((d_end, True), (d_start, False)):
                        if best is None or d < best[0]:
                            best = (d, i, q, at_end)
            _, i, q, at_end = best
            parts.pop(i)
            line = line + q if at_end else q + line
        return line

    def route(self, a: str, b: str) -> list[int] | None:
        """Kürzester Weg als Liste vorzeichenbehafteter Kantennummern (1-basiert).

        Grosse Bahnhöfe bestehen im Netz aus mehreren Knoten je Infrastruktur
        ("Bern" / "Bern RBS", "Aarau" / "Aarau AVA"). Findet sich vom eigentlichen
        Knoten kein plausibler Weg, werden die Nachbarknoten im Umkreis probiert.
        """
        key = (a, b)
        if key in self._cache:
            return self._cache[key]
        ax, ay = self.node_xy[a]
        bx, by = self.node_xy[b]
        direct = math.hypot(bx - ax, by - ay)
        best = self._dijkstra(a, b)
        if best is None or best[0] > direct * 1.6 + 1000:
            for a2 in self._siblings(a):
                for b2 in self._siblings(b):
                    if (a2, b2) == (a, b) or a2 == b2:
                        continue
                    alt = self._dijkstra(a2, b2)
                    if alt is None:
                        continue
                    alt = (alt[0] + 1500 * ((a2 != a) + (b2 != b)), alt[1])
                    if best is None or alt[0] < best[0]:
                        best = alt
        self._cache[key] = best[1] if best else None
        return self._cache[key]

    def _siblings(self, node: str, radius: float = 250.0) -> list[str]:
        if node not in self._sib:
            x, y = self.node_xy[node]
            self._sib[node] = [node] + [o for o, (ox, oy) in self.node_xy.items()
                                        if o != node and math.hypot(ox - x, oy - y) < radius]
        return self._sib[node]

    def _dijkstra(self, a: str, b: str) -> tuple[float, list[int]] | None:
        ax, ay = self.node_xy[a]
        bx, by = self.node_xy[b]
        direct = math.hypot(bx - ax, by - ay)
        limit = direct * 3 + 5000
        dist = {a: 0.0}
        prev: dict[str, tuple[str, int]] = {}
        heap = [(direct, a)]
        while heap:
            f, u = heapq.heappop(heap)
            du = dist[u]
            ux, uy = self.node_xy[u]
            if f - 1e-6 > du + math.hypot(bx - ux, by - uy):
                continue
            if u == b:
                path = []
                while u != a:
                    u, e = prev[u]
                    path.append(e)
                return du, path[::-1]
            for v, e, w in self.adj[u]:
                nd = du + w
                if nd < dist.get(v, math.inf) and nd < limit:
                    dist[v] = nd
                    prev[v] = (u, e)
                    vx, vy = self.node_xy[v]
                    heapq.heappush(heap, (nd + math.hypot(bx - vx, by - vy), v))
        return None


# -------------------------------------------------------------- Ist-Daten

def parse_time(text: str, day: datetime) -> int | None:
    """'25.11.2026 06:32[:15]' -> Sekunden seit Mitternacht des Betriebstages."""
    if not text:
        return None
    fmt = "%d.%m.%Y %H:%M:%S" if len(text) > 16 else "%d.%m.%Y %H:%M"
    return int((datetime.strptime(text, fmt) - day).total_seconds())


def read_trips(ist_csv: Path, net: Network):
    raw: dict[str, list] = defaultdict(list)
    meta: dict[str, tuple] = {}
    day = None
    with open(ist_csv, encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh, delimiter=";")
        col = {name: i for i, name in enumerate(next(reader))}
        c = lambda row, name: row[col[name]]
        for row in reader:
            if c(row, "PRODUKT_ID") not in RAIL_PRODUCTS:
                continue
            if day is None:
                day = datetime.strptime(c(row, "BETRIEBSTAG"), "%d.%m.%Y")
            bp = c(row, "BPUIC")
            node = net.bp_to_node.get(int(bp[:7])) if bp[:7].isdigit() else None
            if node is None:
                continue  # Halt ausserhalb des Schweizer Netzes
            tid = c(row, "FAHRT_BEZEICHNER")
            pa = parse_time(c(row, "ANKUNFTSZEIT"), day)
            pd = parse_time(c(row, "ABFAHRTSZEIT"), day)
            if pa is None and pd is None:
                continue
            ok = ("REAL", "PROGNOSE", "GESCHAETZT")
            aa = parse_time(c(row, "AN_PROGNOSE"), day) if c(row, "AN_PROGNOSE_STATUS") in ok else None
            ad = parse_time(c(row, "AB_PROGNOSE"), day) if c(row, "AB_PROGNOSE_STATUS") in ok else None
            raw[tid].append({
                "node": node, "name": c(row, "HALTESTELLEN_NAME"), "bp": int(bp[:7]),
                "pa": pa if pa is not None else pd, "pd": pd if pd is not None else pa,
                "da": None if aa is None or pa is None else aa - pa,
                "dd": None if ad is None or pd is None else ad - pd,
                "cancel": c(row, "FAELLT_AUS_TF") == "true",
                "pass": c(row, "DURCHFAHRT_TF") == "true",
            })
            if tid not in meta:
                meta[tid] = (c(row, "LINIEN_TEXT"), c(row, "VERKEHRSMITTEL_TEXT"),
                             c(row, "BETREIBER_ABK"), c(row, "LINIEN_ID"))
    return day, raw, meta


def build(ist_csv: Path, gpkg: Path) -> None:
    print("Lese Schienennetz …")
    net = Network(gpkg)
    print(f"  {len(net.node_xy)} Knoten, {len(net.edges)} Segmente")

    print("Lese Ist-Daten …")
    day, raw, meta = read_trips(ist_csv, net)
    print(f"  {len(raw)} Zugfahrten am {day:%d.%m.%Y}")

    stops: list[dict] = []
    stop_idx: dict[str, int] = {}
    pairs: list[list[int]] = []
    pair_idx: dict[tuple[str, str], int] = {}
    trips = []
    unrouted = 0

    for tid, rows in raw.items():
        rows.sort(key=lambda r: (r["pd"], r["pa"]))
        all_cancelled = all(r["cancel"] for r in rows)
        if not all_cancelled:
            rows = [r for r in rows if not r["cancel"]]
        # aufeinanderfolgende Duplikate entfernen
        rows = [r for i, r in enumerate(rows) if i == 0 or r["node"] != rows[i - 1]["node"]]
        if len(rows) < 2:
            continue

        s, pa, pd, da, dd, pr = [], [], [], [], [], []
        last_delay = None
        for i, r in enumerate(rows):
            if r["node"] not in stop_idx:
                lon, lat = lv95_to_wgs84(*net.node_xy[r["node"]])
                stop_idx[r["node"]] = len(stops)
                stops.append({"id": r["bp"], "n": r["name"] or net.node_name[r["node"]], "p": [lon, lat]})
            s.append(stop_idx[r["node"]])
            pa.append(r["pa"])
            pd.append(max(r["pd"], r["pa"]))
            da.append(r["da"])
            dd.append(r["dd"])
            if i:
                key = (rows[i - 1]["node"], r["node"])
                if key not in pair_idx:
                    path = net.route(*key)
                    if path is None:
                        unrouted += 1
                    pair_idx[key] = len(pairs)
                    pairs.append(path or [])
                pr.append(pair_idx[key])

        line, cat, op, number = meta[tid]
        trip = {"id": tid, "l": line, "c": cat, "o": op, "nr": number,
                "s": s, "pa": pa, "pd": pd, "pr": pr}
        if any(v is not None for v in da + dd):
            trip["da"], trip["dd"] = da, dd
        if all_cancelled:
            trip["x"] = 1
        trips.append(trip)

    trips.sort(key=lambda t: t["pd"][0])
    print(f"  {len(trips)} Fahrten im Schweizer Netz, {len(stops)} Haltestellen, "
          f"{len(pairs)} Abschnitte ({unrouted} ohne Route → Luftlinie)")

    OUT.mkdir(parents=True, exist_ok=True)
    dump = lambda obj, path: path.write_text(
        json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    network = {
        "source": "© BAV / swisstopo – ch.bav.schienennetz",
        "edges": [{
            "p": [c for pt in e["pts"] for c in lv95_to_wgs84(*pt)],
            "o": e["op"], "t": e["tracks"], "g": e["gauge"], **({"tram": 1} if e["tram"] else {}),
        } for e in net.edges],
    }
    dump(network, OUT / "network.json")

    date = f"{day:%Y-%m-%d}"
    dump({"date": date, "source": "© opentransportdata.swiss – Ist-Daten",
          "stops": stops, "pairs": pairs, "trips": trips}, OUT / f"day-{date}.json")

    index_path = OUT / "index.json"
    days = set(json.loads(index_path.read_text())["days"]) if index_path.exists() else set()
    days = sorted(d for d in days | {date} if (OUT / f"day-{d}.json").exists())
    dump({"days": days}, index_path)
    for name in ("network.json", f"day-{date}.json"):
        print(f"  {name}: {(OUT / name).stat().st_size / 1e6:.1f} MB")


def download(url: str, target: Path) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        print(f"Lade {url} …")
        req = urllib.request.Request(url, headers={"User-Agent": "oev-simulator-pipeline"})
        with urllib.request.urlopen(req) as resp, open(target, "wb") as out:
            while chunk := resp.read(1 << 20):
                out.write(chunk)
    return target


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ist", type=Path, help="Ist-Daten-CSV (sonst Download des neuesten Tages)")
    ap.add_argument("--net", type=Path, help="Schienennetz-GeoPackage (sonst Download)")
    args = ap.parse_args()
    gpkg = args.net or download(NET_URL, CACHE / "schienennetz.gpkg")
    ist = args.ist or download(IST_URL, CACHE / f"istdaten-{datetime.now():%Y-%m-%d}.csv")
    build(ist, gpkg)


if __name__ == "__main__":
    sys.exit(main())
