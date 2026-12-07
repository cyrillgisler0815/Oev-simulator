#!/usr/bin/env python3
"""Bereitet Schweizer Open Data für den ÖV-Simulator auf.

Quellen (alle frei nutzbar, Quellenangabe nötig):
  * Schienennetz: BAV / swisstopo, ch.bav.schienennetz (GeoPackage, LV95)
  * Ist-Daten:    opentransportdata.swiss, Datensatz "ist-daten-v2"
                  (Soll- und Ist-Zeiten aller Fahrten eines Betriebstages)
  * Haltestellen: opentransportdata.swiss, Dienststellen-Verzeichnis (Koordinaten)
  * Fahrzeuge:    data.sbb.ch, Jahresformation (geplanter Fahrzeugtyp je Zugnummer)
  * Bahnsteige:   data.sbb.ch, Perron (Mittelpunkt, Länge, Fläche je Perron)
  * Strassen:     swisstopo, swissTNE Base (Strassennetz für die Busse, optional mit --roads)
  * Gleise:       swisstopo, swissTLM3D (Einzelgleise in Bahnhöfen, optional mit --tracks)

Ausgabe (public/data/):
  * network.json         Streckensegmente als Polylinien (WGS84)
  * day-YYYY-MM-DD.json  Zugfahrten des Tages mit Soll-Zeiten und Verspätungen
  * index.json           Liste der vorhandenen Tage

Aufruf:
  python3 pipeline/build_data.py                 # neuester Tag (Replay), lädt Daten herunter
  python3 pipeline/build_data.py --gtfs DIR      # heutiger Fahrplan für den Live-Modus
  python3 pipeline/build_data.py --ist datei.csv --net netz.gpkg

Nur Standardbibliothek, keine Abhängigkeiten.
"""
from __future__ import annotations

import argparse
import csv
import heapq
import json
import math
import re
import shutil
import sqlite3
import struct
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import platforms

NET_URL = "https://data.geo.admin.ch/ch.bav.schienennetz/schienennetz/schienennetz_2056_de.gpkg"
IST_URL = "https://data.opentransportdata.swiss/dataset/ist-daten-v2/permalink"

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache"
OUT = ROOT / "public" / "data"

# Fahrten gelten als Zug, wenn PRODUKT_ID einem dieser Werte entspricht.
RAIL_PRODUCTS = {"Zug", "Zahnradbahn"}
# Verkehrsmittel-Code in der Ausgabe: 0 Zug (weggelassen), 1 Tram, 2 Bus.
LOCAL_PRODUCTS = {"Tram": 1, "Bus": 2, "BUS": 2}
# Trams und Busse: ganze Schweiz samt Grenzgebiet (lon/lat-Rahmen).
LOCAL_BBOX = (5.9, 45.8, 10.5, 47.85)
# Trams und Busse werden in Kacheln dieser Grösse (Grad lon/lat, rund 15 km) aufgeteilt und im Browser nachgeladen.
CELL = (0.2, 0.14)
STOPS_URL = "https://data.opentransportdata.swiss/dataset/service-point-v2/permalink"  # immer die aktuelle Tagesdatei
FORMATION_URL = ("https://data.sbb.ch/api/explore/v2.1/catalog/datasets/jahresformation/exports/csv"
                 "?select=zug%2Cblock_bezeichnung%2Ccount(*)%20as%20n&group_by=zug%2Cblock_bezeichnung&limit=-1")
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
        self.adj: dict[str, list[tuple[str, int, float, bool]]] = defaultdict(list)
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
                "gauge": gauge, "tram": op in TRAM_OPERATORS, "len": ln, "a": a, "b": b,
            })
            tram = op in TRAM_OPERATORS
            self.adj[a].append((b, idx + 1, ln, tram))
            self.adj[b].append((a, -(idx + 1), ln, tram))
        self._cache: dict[tuple, list[int] | None] = {}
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

    def route(self, a: str, b: str, tram: bool = False) -> list[int] | None:
        """Kürzester Weg als Liste vorzeichenbehafteter Kantennummern (1-basiert).

        Grosse Bahnhöfe bestehen im Netz aus mehreren Knoten je Infrastruktur
        ("Bern" / "Bern RBS", "Aarau" / "Aarau AVA"). Findet sich vom eigentlichen
        Knoten kein plausibler Weg, werden die Nachbarknoten im Umkreis probiert.
        """
        key = (a, b, tram)
        if key in self._cache:
            return self._cache[key]
        ax, ay = self.node_xy[a]
        bx, by = self.node_xy[b]
        direct = math.hypot(bx - ax, by - ay)
        best = self._dijkstra(a, b, tram)
        if best is None or best[0] > direct * 1.6 + 1000:
            for a2 in self._siblings(a):
                for b2 in self._siblings(b):
                    if (a2, b2) == (a, b) or a2 == b2:
                        continue
                    alt = self._dijkstra(a2, b2, tram)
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

    def _dijkstra(self, a: str, b: str, tram: bool) -> tuple[float, list[int]] | None:
        # Züge meiden Tramgleise, Trams meiden Vollbahngleise (ohne Verbot:
        # Linie 6 fährt z. B. auf RBS-Gleisen nach Worb).
        own, other = (1.5, 1.0) if tram else (1.0, 8.0)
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
            for v, e, ln, is_tram in self.adj[u]:
                nd = du + ln * (other if is_tram else own)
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


def read_service_points(path: Path) -> dict[int, tuple[str, float, float]]:
    """Dienststellen-Verzeichnis: Nummer -> (Name, lon, lat)."""
    out = {}
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh, delimiter=";"):
            if row["wgs84East"] and row["wgs84North"]:
                out[int(row["number"])] = (row["designationOfficial"],
                                           round(float(row["wgs84East"]), 6), round(float(row["wgs84North"]), 6))
    return out


def classify_vehicle(block: str) -> str | None:
    """Ordnet eine Formationsbezeichnung der SBB einer Fahrzeugfamilie zu."""
    rules = [
        ("giruno", r"RABe501"), ("fvdosto", r"RAB(D)?e502"), ("astoro", r"RABe503|ETR610"),
        ("icn", r"^ICN"), ("kiss", r"RABe51[12]|KISS"), ("dtz", r"RABe514"), ("dpz", r"DPZ"),
        ("gtw_sbb", r"RABe520"), ("flirt", r"RABe52[1-4]"), ("thurbo", r"RABe526"),
        ("domino", r"Domino"), ("ice4", r"ICE4"), ("tgv", r"TGV"), ("railjet", r"Tf1116"),
        ("regiolis", r"Z31500"), ("ic2000", r"\(2E\)"), ("ewiv", r"Re460|Bpm|[AB]4|Apm"), ("re420", r"Re420"),
    ]
    for family, pattern in rules:
        if re.search(pattern, block):
            return family
    return None


def read_formations(path: Path) -> dict[str, tuple[str, str]]:
    """SBB-Jahresformation: Zugnummer -> (Fahrzeugfamilie, häufigste Formationsbezeichnung)."""
    best: dict[str, tuple[int, str]] = {}
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh, delimiter=";"):
            if not row["zug"] or not row["block_bezeichnung"]:
                continue
            number, n = str(int(float(row["zug"]))), int(row["n"])
            if n > best.get(number, (0, ""))[0]:
                best[number] = (n, row["block_bezeichnung"])
    out = {}
    for number, (_, block) in best.items():
        family = classify_vehicle(block)
        if family:
            out[number] = (family, block)
    return out


def read_trips_gtfs(gtfs: Path, date: datetime, net: Network, points: dict):
    """Liest den Fahrplan eines Tages aus dem statischen GTFS (ohne Ist-Zeiten).

    Liefert dieselben Strukturen wie read_trips, die Fahrt-Kennung ist die GTFS-trip_id,
    damit die Echtzeit-Verspätungen (GTFS-RT) später zugeordnet werden können.
    """
    ymd = f"{date:%Y%m%d}"
    weekday = date.strftime("%A").lower()
    operators = json.loads((Path(__file__).parent / "operators.json").read_text(encoding="utf-8"))
    x0, y0, x1, y1 = LOCAL_BBOX

    active: set[str] = set()
    with open(gtfs / "calendar.txt", encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if r[weekday] == "1" and r["start_date"] <= ymd <= r["end_date"]:
                active.add(r["service_id"])
    with open(gtfs / "calendar_dates.txt", encoding="utf-8") as fh:
        needle = f'"{ymd}"'
        for line in fh:
            if needle in line:
                service, _, kind = (p.strip('"\r\n') for p in line.split(","))
                (active.add if kind == "1" else active.discard)(service)
    print(f"  {len(active)} Fahrplan-Gültigkeiten am {date:%d.%m.%Y}")

    def mode_of(route_type: int) -> int | None:
        if 100 <= route_type <= 117:
            return 0
        if route_type == 900:
            return 1
        if 700 <= route_type <= 715:
            return 2
        return None

    routes = {}
    with open(gtfs / "routes.txt", encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            m = mode_of(int(r["route_type"]))
            if m is not None:
                routes[r["route_id"]] = (m, r["route_short_name"], r["route_desc"], r["agency_id"])

    wanted: dict[str, tuple] = {}
    with open(gtfs / "trips.txt", encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if r["service_id"] in active and r["route_id"] in routes:
                m, short, desc, agency = routes[r["route_id"]]
                wanted[r["trip_id"]] = (short, desc or short, operators.get(agency, agency), r["trip_short_name"], m, r["route_id"],
                                       r.get("original_trip_id", ""))
    print(f"  {len(wanted)} Fahrten (Zug, Tram, Bus) in Betrieb")

    stop_info: dict[str, tuple] = {}
    region: set[str] = set()
    with open(gtfs / "stops.txt", encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if not r["didok"].isdigit():
                continue
            # Haltekante (z. B. ch:1:sloid:7000:4:8 = Bern, Gleis 8) mit Koordinate; Bahnhof allein hat 4 Teile
            track = re.match(r"\d+", r.get("platform_code") or "")
            quay = ((round(float(r["stop_lon"]), 6), round(float(r["stop_lat"]), 6), track.group() if track else "")
                    if r["stop_id"].count(":") >= 5 else None)
            stop_info[r["stop_id"]] = (int(r["didok"]), r["stop_name"], quay)
            if x0 <= float(r["stop_lon"]) <= x1 and y0 <= float(r["stop_lat"]) <= y1:
                region.add(r["stop_id"])

    def secs(text: str) -> int:
        h, m, sec = text.split(":")
        return int(h) * 3600 + int(m) * 60 + int(sec)

    raw: dict[str, list] = {}
    meta: dict[str, tuple] = {}
    originals: dict[str, str] = {}  # Fahrt-Kennung der Ist-Daten -> GTFS-trip_id (nur Züge)

    def flush(tid: str | None, rows: list) -> None:
        if tid is None or not rows:
            return
        short, cat, op, number, mode, route, original = wanted[tid]
        if mode and sum(1 for r in rows if r[3] in region) < 2:
            return  # Tram/Bus mit weniger als zwei Halten im Gebiet
        out = []
        for seq, arr, dep, stop_id in sorted(rows):
            bpuic, name, quay = stop_info.get(stop_id, (None, "", None))
            if bpuic is None:
                continue
            node = net.bp_to_node.get(bpuic) if mode < 2 else None
            if node is None and mode and bpuic in points:
                node = f"sp:{bpuic}"
            if node is None:
                continue
            out.append({"node": node, "name": name, "bp": bpuic, "pa": secs(arr), "pd": secs(dep),
                        "da": None, "dd": None, "cancel": False, "quay": quay if mode == 0 else None})
        if len(out) >= 2:
            raw[tid] = out
            meta[tid] = (short, cat, op, number, mode, route)
            if mode == 0 and original:
                originals[original] = tid

    current, rows = None, []
    with open(gtfs / "stop_times.txt", encoding="utf-8") as fh:
        next(fh)
        for line in fh:
            tid = line[1:line.index('"', 1)]
            if tid != current:
                flush(current, rows)
                current, rows = tid, []
            if tid in wanted:
                f = line.rstrip("\r\n").split('","')
                rows.append((int(f[4].strip('"')), f[1].strip('"'), f[2].strip('"'), f[3]))
    flush(current, rows)
    read_trips_gtfs.originals = originals
    return date, raw, meta


def read_trips(ist_csv: Path, net: Network, points: dict):
    """Liest alle Zug-, Tram- und Busfahrten.

    Haltestellen werden als Netzknoten (Schiene) oder als Dienststelle ("sp:Nummer") geführt.
    """
    x0, y0, x1, y1 = LOCAL_BBOX
    in_region = {num for num, (_, lon, lat) in points.items() if x0 <= lon <= x1 and y0 <= lat <= y1}

    # 1. Durchgang: Tram-/Busfahrten mit mindestens zwei Halten in der Region bestimmen.
    hits: dict[str, int] = defaultdict(int)
    with open(ist_csv, encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh, delimiter=";")
        col = {name: i for i, name in enumerate(next(reader))}
        i_prod, i_bp, i_trip = col["PRODUKT_ID"], col["BPUIC"], col["FAHRT_BEZEICHNER"]
        for row in reader:
            if row[i_prod] in LOCAL_PRODUCTS and row[i_bp][:7].isdigit() and int(row[i_bp][:7]) in in_region:
                hits[row[i_trip]] += 1
    local = {tid for tid, n in hits.items() if n >= 2}

    raw: dict[str, list] = defaultdict(list)
    meta: dict[str, tuple] = {}
    day = None
    with open(ist_csv, encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh, delimiter=";")
        col = {name: i for i, name in enumerate(next(reader))}
        c = lambda row, name: row[col[name]]
        for row in reader:
            product = c(row, "PRODUKT_ID")
            tid = c(row, "FAHRT_BEZEICHNER")
            mode = 0 if product in RAIL_PRODUCTS else LOCAL_PRODUCTS.get(product) if tid in local else None
            if mode is None:
                continue
            if day is None:
                day = datetime.strptime(c(row, "BETRIEBSTAG"), "%d.%m.%Y")
            bp = c(row, "BPUIC")
            number = int(bp[:7]) if bp[:7].isdigit() else None
            node = net.bp_to_node.get(number) if mode < 2 else None
            if node is None and mode and number in points:
                node = f"sp:{number}"
            if node is None:
                continue  # Halt ausserhalb des Schweizer Netzes
            pa = parse_time(c(row, "ANKUNFTSZEIT"), day)
            pd = parse_time(c(row, "ABFAHRTSZEIT"), day)
            if pa is None and pd is None:
                continue
            ok = ("REAL", "PROGNOSE", "GESCHAETZT")
            aa = parse_time(c(row, "AN_PROGNOSE"), day) if c(row, "AN_PROGNOSE_STATUS") in ok else None
            ad = parse_time(c(row, "AB_PROGNOSE"), day) if c(row, "AB_PROGNOSE_STATUS") in ok else None
            raw[tid].append({
                "node": node, "name": c(row, "HALTESTELLEN_NAME"), "bp": number,
                "pa": pa if pa is not None else pd, "pd": pd if pd is not None else pa,
                "da": None if aa is None or pa is None else aa - pa,
                "dd": None if ad is None or pd is None else ad - pd,
                "cancel": c(row, "FAELLT_AUS_TF") == "true",
            })
            if tid not in meta:
                meta[tid] = (c(row, "LINIEN_TEXT"), c(row, "VERKEHRSMITTEL_TEXT"),
                             c(row, "BETREIBER_ABK"), c(row, "LINIEN_ID"), mode)
    return day, raw, meta


def build(ist_csv: Path | None, gpkg: Path, stops_csv: Path, formation_csv: Path,
          gtfs_dir: Path | None = None, date: datetime | None = None, perron_json: Path | None = None,
          quays_gtfs: Path | None = None, roads_gpkg: Path | None = None, tracks_gpkg: Path | None = None) -> None:
    print("Lese Schienennetz …")
    net = Network(gpkg)
    roads = None
    if roads_gpkg:
        import roads as road_module  # braucht pyogrio, shapely, numpy
        print("Lese Strassennetz …")
        roads = road_module.Roads(roads_gpkg, CACHE / "bus_routes.json")
    print(f"  {len(net.node_xy)} Knoten, {len(net.edges)} Segmente")

    points = read_service_points(stops_csv)
    formations = read_formations(formation_csv)
    if gtfs_dir:
        print("Lese Fahrplan (GTFS) …")
        day, raw, meta = read_trips_gtfs(gtfs_dir, date, net, points)
    else:
        print("Lese Ist-Daten …")
        day, raw, meta = read_trips(ist_csv, net, points)
        if quays_gtfs:
            # Die Ist-Daten nennen nur den Bahnhof; die geplante Haltekante kommt aus dem Fahrplan desselben Tages.
            print("Lese geplante Haltekanten aus dem Fahrplan …")
            _, plan, _ = read_trips_gtfs(quays_gtfs, day, net, points)
            hits = 0
            for tid, rows in raw.items():
                planned = plan.get(read_trips_gtfs.originals.get(tid, ""))
                if not planned:
                    continue
                by_stop = {r["bp"]: r["quay"] for r in planned if r["quay"]}
                for r in rows:
                    r["quay"] = by_stop.get(r["bp"])
                    hits += r["quay"] is not None
            print(f"  {hits} Halte mit geplanter Haltekante")
    print(f"  {len(raw)} Fahrten am {day:%d.%m.%Y}, {len(formations)} Züge mit bekanntem Fahrzeugtyp")

    stops: list[dict] = []
    stop_idx: dict[str, int] = {}
    pairs: list[list[int]] = []
    pair_idx: dict[tuple[str, str], int] = {}
    quays: list[list[float]] = []
    quay_idx: dict[tuple, int] = {}
    quay_meta: list[tuple[int, str]] = []  # (Bahnhof, Gleis) je Haltekante
    trips = []
    unrouted = 0
    road_hits = 0

    for tid, rows in raw.items():
        rows.sort(key=lambda r: (r["pd"], r["pa"]))
        all_cancelled = all(r["cancel"] for r in rows)
        if not all_cancelled:
            rows = [r for r in rows if not r["cancel"]]
        # aufeinanderfolgende Duplikate entfernen
        rows = [r for i, r in enumerate(rows) if i == 0 or r["node"] != rows[i - 1]["node"]]
        if len(rows) < 2:
            continue

        line, cat, op, number, mode = meta[tid][:5]
        s, pa, pd, da, dd, pr, q = [], [], [], [], [], [], []
        last_delay = None
        for i, r in enumerate(rows):
            if r["node"] not in stop_idx:
                if r["node"].startswith("sp:"):
                    name, lon, lat = points[r["bp"]]
                else:
                    name = net.node_name[r["node"]]
                    lon, lat = lv95_to_wgs84(*net.node_xy[r["node"]])
                stop_idx[r["node"]] = len(stops)
                stops.append({"id": r["bp"], "n": r["name"] or name, "p": [lon, lat],
                              **({"m": mode} if mode else {})})
            s.append(stop_idx[r["node"]])
            quay = r.get("quay")
            if quay is not None and quay not in quay_idx:
                quay_idx[quay] = len(quays)
                quays.append([quay[0], quay[1]])
                quay_meta.append((r["bp"], quay[2]))
            q.append(quay_idx[quay] if quay is not None else -1)
            pa.append(r["pa"])
            pd.append(max(r["pd"], r["pa"]))
            da.append(r["da"])
            dd.append(r["dd"])
            if i:
                key = (rows[i - 1]["node"], r["node"])
                if key not in pair_idx:
                    on_rail = mode < 2 and not key[0].startswith("sp:") and not key[1].startswith("sp:")
                    path = net.route(*key, tram=mode == 1) if on_rail else None
                    if path is None and mode == 2 and roads is not None:
                        # Bus: Weg über das Strassennetz, als Koordinatenliste statt Gleiskanten
                        ends = []
                        for node, number in ((key[0], rows[i - 1]["bp"]), (key[1], r["bp"])):
                            lon, lat = stops[stop_idx[node]]["p"] if node in stop_idx else points[number][1:]
                            ends.append((number, *platforms.wgs84_to_lv95(lon, lat)))
                        coords = roads.route(ends[0], ends[1], lv95_to_wgs84)
                        if coords:
                            path = {"g": coords}
                            road_hits += 1
                    if path is None and mode < 2:
                        unrouted += 1
                    pair_idx[key] = len(pairs)
                    pairs.append(path or [])
                pr.append(pair_idx[key])

        trip = {"id": tid, "l": line, "c": cat, "o": op, "nr": number,
                "s": s, "pa": pa, "pd": pd, "pr": pr}
        if any(v >= 0 for v in q):
            trip["q"] = q  # Haltekante je Halt (Index in "quays"), -1 = unbekannt
        if len(meta[tid]) > 5:
            trip["r"] = meta[tid][5]  # Linien-ID aus dem Fahrplan, für Störungsmeldungen zu ganzen Linien
        if mode:
            trip["m"] = mode
        elif op == "SBB" and number in formations:
            trip["v"], trip["vb"] = formations[number]
        if any(v is not None for v in da + dd):
            trip["da"], trip["dd"] = da, dd
        if all_cancelled:
            trip["x"] = 1
        trips.append(trip)

    trips.sort(key=lambda t: t["pd"][0])
    counts = [sum(1 for t in trips if t.get("m", 0) == m) for m in (0, 1, 2)]
    print(f"  {counts[0]} Züge, {counts[1]} Tram- und {counts[2]} Busfahrten, "
          f"{sum(1 for t in trips if 'v' in t)} mit Fahrzeugtyp")
    print(f"  {len(trips)} Fahrten im Schweizer Netz, {len(stops)} Haltestellen, "
          f"{len(pairs)} Abschnitte ({unrouted} Schienenabschnitte ohne Route → Luftlinie, "
          f"{road_hits} Busabschnitte auf Strassen)")
    if roads is not None:
        roads.save()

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
    if perron_json:
        # Haltekanten, an denen Züge halten, je Bahnhof und Gleis (Sektoren gemittelt); Buskanten bleiben draussen
        rail_quays: dict[int, dict[str, list[float]]] = defaultdict(dict)
        for q, (bp, track) in zip(quays, quay_meta):
            if track:
                acc = rail_quays[bp].setdefault(track, [0.0, 0.0, 0])
                x, y = platforms.wgs84_to_lv95(q[0], q[1])
                acc[0] += x; acc[1] += y; acc[2] += 1
        platforms.build(net, stops, stop_idx, perron_json, OUT, lv95_to_wgs84,
                        {bp: {t: (a[0] / a[2], a[1] / a[2]) for t, a in tr.items()} for bp, tr in rail_quays.items()})
        # Gleisachse: 1,7 m von der Haltekante weg, auf der dem Perron abgewandten Seite.
        # Das dritte Feld 1 sagt der App, dass der Punkt schon auf dem Gleis liegt.
        shifted = 0
        for q, (bp, track) in zip(quays, quay_meta):
            center = platforms.build.centers.get((bp, track))
            if not center:
                continue
            kx = 111_320 * math.cos(math.radians(q[1]))
            dx, dy = (q[0] - center[0]) * kx, (q[1] - center[1]) * 111_320
            n = math.hypot(dx, dy)
            if 0.3 < n < 40:
                q[0] = round(q[0] + dx / n * 1.7 / kx, 7)
                q[1] = round(q[1] + dy / n * 1.7 / 111_320, 7)
                q.append(1)
                shifted += 1
        print(f"  {shifted} von {len(quays)} Haltekanten auf die Gleisachse neben dem Perron gelegt")

    # Einzelgleise: Zufahrtsstücke auf den echten Gleisen (swissTLM3D) für Halte mit bekannter Haltekante
    approaches: list[dict] = []
    if tracks_gpkg and quays:
        import tracks as track_module  # braucht pyogrio, shapely, numpy
        import numpy as np
        print("Lese Einzelgleise …")
        tlm = track_module.Tracks(tracks_gpkg)
        base_cache: dict[int, object] = {}
        done: dict[tuple, int] = {}

        def base(pair: int):
            if pair not in base_cache:
                pts = []
                for ref in pairs[pair] if isinstance(pairs[pair], list) else []:
                    c = net.edges[abs(ref) - 1]["pts"]
                    c = c if ref > 0 else c[::-1]
                    pts.extend(c[1:] if pts else c)
                base_cache[pair] = np.array(pts) if len(pts) >= 2 else None
            return base_cache[pair]

        for t in trips:
            q = t.get("q")
            if not q or t.get("m"):
                continue
            starts, ends = [], []
            for i, pair in enumerate(t["pr"]):
                for qi, at_end, out in ((q[i], False, starts), (q[i + 1], True, ends)):
                    key = (pair, qi, at_end)
                    if qi < 0:
                        out.append(-1)
                        continue
                    if key not in done:
                        b = base(pair)
                        found = tlm.approach(platforms.wgs84_to_lv95(*quays[qi][:2]), b, at_end) if b is not None else None
                        if found:
                            coords, join_u = found
                            import shapely
                            coords = shapely.get_coordinates(shapely.simplify(shapely.LineString(coords), 0.4))
                            approaches.append({"u": round(join_u, 1), "g": [round(float(v), 6) for x, y in coords
                                                                                for v in lv95_to_wgs84(float(x), float(y))]})
                            done[key] = len(approaches) - 1
                        else:
                            done[key] = -1
                    out.append(done[key])
            # An einem Halt unterwegs gilt die Zufahrt nur, wenn Ankunft und Abfahrt beide eine haben;
            # sonst würde der Zug beim Wechsel zwischen den beiden Darstellungen springen.
            for i in range(1, len(starts)):
                if (ends[i - 1] >= 0) != (starts[i] >= 0):
                    ends[i - 1] = starts[i] = -1
            if any(v >= 0 for v in starts + ends):
                t["as"], t["ae"] = starts, ends
        print(f"  {len(approaches)} Zufahrten auf Einzelgleisen, {sum(1 for v in done.values() if v < 0)} ohne passendes Gleis")

    date = f"{day:%Y-%m-%d}"
    prefix = "schedule" if gtfs_dir else "day"

    def pack(subset: list[dict]) -> dict:
        """Fahrten mit eigenen, fortlaufend nummerierten Haltestellen und Abschnitten."""
        smap: dict[int, int] = {}
        pmap: dict[int, int] = {}
        out = []
        for t in subset:
            t = dict(t, s=[smap.setdefault(i, len(smap)) for i in t["s"]], pr=[pmap.setdefault(i, len(pmap)) for i in t["pr"]])
            out.append(t)
        return {"stops": [stops[i] for i in smap], "pairs": [pairs[i] for i in pmap], "trips": out}

    # Züge in die Hauptdatei, Trams und Busse nach Kachel der mittleren Haltestelle
    cells: dict[str, list[dict]] = defaultdict(list)
    for t in trips:
        if t.get("m"):
            lon, lat = stops[t["s"][len(t["s"]) // 2]]["p"]
            cells[f"{math.floor(lon / CELL[0])}_{math.floor(lat / CELL[1])}"].append(t)
    main = pack([t for t in trips if not t.get("m")])
    main.update({"date": date, "source": "© opentransportdata.swiss – " + ("Fahrplan" if gtfs_dir else "Ist-Daten"),
                 "cell": CELL, "chunks": {k: len(v) for k, v in sorted(cells.items())}, "quays": quays,
                 "quayTracks": [track for _, track in quay_meta],
                 "approaches": approaches})
    dump(main, OUT / f"{prefix}-{date}.json")
    chunk_dir = OUT / f"{prefix}-{date}-local"
    if chunk_dir.exists():
        shutil.rmtree(chunk_dir)
    chunk_dir.mkdir(parents=True)
    for key, subset in cells.items():
        dump(pack(subset), chunk_dir / f"{key}.json")

    # Haltestellenverzeichnis für die Suche: Nummer, Name, Lage, Verkehrsmittel (Bits: 1 Zug, 2 Tram, 4 Bus)
    places: dict[int, list] = {}
    for t in trips:
        bit = 1 << t.get("m", 0)
        for i in t["s"]:
            st = stops[i]
            entry = places.setdefault(st["id"], [st["id"], st["n"], st["p"][0], st["p"][1], 0])
            entry[4] |= bit
    dump(sorted(places.values(), key=lambda e: e[1]), OUT / f"{prefix}-{date}-stations.json")
    size = sum(f.stat().st_size for f in chunk_dir.iterdir())
    print(f"  {len(cells)} Kacheln mit Trams und Bussen: {size / 1e6:.1f} MB, "
          f"grösste {max(f.stat().st_size for f in chunk_dir.iterdir()) / 1e6:.1f} MB")

    index_path = OUT / "index.json"
    index = json.loads(index_path.read_text()) if index_path.exists() else {}
    days = set(index.get("days", [])) | ({date} if not gtfs_dir else set())
    index["days"] = sorted(d for d in days if (OUT / f"day-{d}.json").exists())
    if gtfs_dir:
        index["live"] = date  # Fahrplan des Tages für den Live-Modus
    dump(index, index_path)
    for name in ("network.json", f"{prefix}-{date}.json"):
        print(f"  {name}: {(OUT / name).stat().st_size / 1e6:.1f} MB")


def download(url: str, target: Path) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        print(f"Lade {url} …")
        partial = target.with_suffix(target.suffix + ".part")
        for attempt in range(5):  # manche Server brechen Verbindungen gelegentlich ab
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "oev-simulator-pipeline"})
                with urllib.request.urlopen(req, timeout=300) as resp, open(partial, "wb") as out:
                    while chunk := resp.read(1 << 20):
                        out.write(chunk)
                partial.replace(target)
                break
            except (urllib.error.URLError, ConnectionError, TimeoutError) as err:
                if attempt == 4 or (isinstance(err, urllib.error.HTTPError) and err.code == 404):
                    raise
                print(f"  Abbruch ({err}), neuer Versuch …")
                time.sleep(3 * (attempt + 1))
    return target


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ist", type=Path, help="Ist-Daten-CSV (sonst Download des neuesten Tages)")
    ap.add_argument("--gtfs", type=Path, help="entpackter statischer GTFS-Fahrplan: baut den Fahrplan für den Live-Modus")
    ap.add_argument("--date", help="Fahrplantag für --gtfs (JJJJ-MM-TT, Standard: heute, Zeitzone Zürich)")
    ap.add_argument("--roads", type=Path, help="swissTNE Base als GeoPackage: Busse auf Strassen (sonst gerade Linien)")
    ap.add_argument("--tracks", type=Path, help="swissTLM3D als GeoPackage: Züge auf den Einzelgleisen der Bahnhöfe")
    ap.add_argument("--quays", type=Path, help="entpackter GTFS-Fahrplan: geplante Gleise (Haltekanten) für den Replay-Tag")
    ap.add_argument("--net", type=Path, help="Schienennetz-GeoPackage (sonst Download)")
    ap.add_argument("--stops", type=Path, help="Dienststellen-CSV (sonst Download)")
    ap.add_argument("--formation", type=Path, help="SBB-Jahresformation als CSV (sonst Download)")
    ap.add_argument("--perron", type=Path, help="SBB-Perrondaten als JSON (sonst Download)")
    args = ap.parse_args()
    gpkg = args.net or download(NET_URL, CACHE / "schienennetz.gpkg")
    ist = None if args.gtfs else args.ist or download(IST_URL, CACHE / f"istdaten-{datetime.now():%Y-%m-%d}.csv")
    stops = args.stops or download(STOPS_URL, CACHE / "dienststellen.csv")
    formation = args.formation or download(FORMATION_URL, CACHE / "jahresformation.csv")
    date = None
    if args.gtfs:
        from zoneinfo import ZoneInfo
        date = (datetime.strptime(args.date, "%Y-%m-%d") if args.date
                else datetime.now(ZoneInfo("Europe/Zurich")).replace(tzinfo=None, hour=0, minute=0, second=0, microsecond=0))
    perron = args.perron or download(platforms.PERRON_URL, CACHE / "perron.json")
    build(ist, gpkg, stops, formation, args.gtfs, date, perron, args.quays, args.roads, args.tracks)


if __name__ == "__main__":
    sys.exit(main())
