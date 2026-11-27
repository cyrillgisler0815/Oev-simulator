"""Busse auf Strassen: Routing zwischen Haltestellen über das Strassennetz swissTNE Base (swisstopo).

Das Netz hat Kanten mit Anfangs- und Endknoten (bn_edge), daraus wird ein Graph gebaut. Jede Haltestelle
wird auf die nächste Strasse eingerastet; zwischen zwei Haltestellen sucht A* den kürzesten Weg.
Ergebnisse werden in .cache/bus_routes.json gespeichert, damit die tägliche Aufbereitung schnell bleibt.

Benötigt: pyogrio, shapely, numpy (pip install pyogrio shapely numpy).
"""
from __future__ import annotations

import heapq
import json
import math
import time
from pathlib import Path

import numpy as np
import pyogrio
import shapely

TNE_URL = ("https://data.geo.admin.ch/ch.swisstopo.swisstne-base/swisstne-base_2026-02-24/"
           "swisstne-base_2026-02-24_swisstnebase_2056_5728.gpkg.zip")
ROAD_TYPES = (1, 11)      # Strasse, TLM-Verbindung Strasse
SNAP_LIMIT = 150.0        # Haltestellen weiter weg von einer Strasse bleiben in gerader Linie
DETOUR_LIMIT = 3.0        # Umweg höchstens dreimal die Luftlinie (plus 1,5 km)


class Roads:
    def __init__(self, gpkg: Path, cache: Path):
        t0 = time.time()
        self.cache_path = cache
        self.cache: dict[str, list | None] = json.loads(cache.read_text()) if cache.exists() else {}
        _, _, geom, fields = pyogrio.raw.read(
            gpkg, layer="bn_edge", columns=["from_node_object_id", "to_node_object_id", "basetype"],
            where=f"basetype IN {ROAD_TYPES}")
        lines = shapely.from_wkb(geom)
        lines = shapely.force_2d(lines)
        lines = shapely.simplify(lines, 1.0)
        self.lines = lines
        a_ids, b_ids = fields[0], fields[1]
        # Knoten-Kennungen in fortlaufende Nummern
        index: dict[str, int] = {}
        self.a = np.array([index.setdefault(x, len(index)) for x in a_ids], dtype=np.int32)
        self.b = np.array([index.setdefault(x, len(index)) for x in b_ids], dtype=np.int32)
        n = len(index)
        start = shapely.get_point(lines, 0)
        end = shapely.get_point(lines, -1)
        self.xy = np.zeros((n, 2))
        self.xy[self.a] = shapely.get_coordinates(start)
        self.xy[self.b] = shapely.get_coordinates(end)
        self.length = shapely.length(lines)
        # Nachbarschaft als CSR: je Knoten (Nachbar, Kante, vorwärts?)
        src = np.concatenate([self.a, self.b])
        dst = np.concatenate([self.b, self.a])
        edge = np.concatenate([np.arange(len(lines)), np.arange(len(lines))])
        fwd = np.concatenate([np.ones(len(lines), bool), np.zeros(len(lines), bool)])
        order = np.argsort(src, kind="stable")
        self.nb, self.ne, self.nf = dst[order], edge[order], fwd[order]
        self.ptr = np.searchsorted(src[order], np.arange(n + 1))
        self.tree = shapely.STRtree(lines)
        self.snapped: dict[int, tuple | None] = {}
        print(f"  Strassennetz: {len(lines)} Kanten, {n} Knoten ({time.time() - t0:.0f} s)")

    def snap(self, number: int, x: float, y: float):
        """Haltestelle auf die nächste Strasse: (Kante, Lage entlang der Kante) oder None."""
        if number not in self.snapped:
            idx = self.tree.query_nearest(shapely.Point(x, y), max_distance=SNAP_LIMIT, return_distance=False)
            if len(idx):
                e = int(idx[0])
                self.snapped[number] = (e, float(shapely.line_locate_point(self.lines[e], shapely.Point(x, y))))
            else:
                self.snapped[number] = None
        return self.snapped[number]

    def _astar(self, sources: dict[int, float], targets: dict[int, float], limit: float):
        tx, ty = np.mean([self.xy[t] for t in targets], axis=0)
        dist = dict(sources)
        prev: dict[int, tuple[int, int, bool]] = {}
        heap = [(d + math.hypot(*(self.xy[s] - (tx, ty))), s) for s, d in sources.items()]
        heapq.heapify(heap)
        best, best_node = math.inf, None
        while heap:
            f, u = heapq.heappop(heap)
            if f >= best or f > limit:
                break
            du = dist[u]
            if u in targets and du + targets[u] < best:
                best, best_node = du + targets[u], u
            for k in range(self.ptr[u], self.ptr[u + 1]):
                v, e = int(self.nb[k]), int(self.ne[k])
                nd = du + self.length[e]
                if nd < dist.get(v, math.inf):
                    dist[v] = nd
                    prev[v] = (u, e, bool(self.nf[k]))
                    heapq.heappush(heap, (nd + math.hypot(self.xy[v][0] - tx, self.xy[v][1] - ty), v))
        if best_node is None:
            return None
        chain, u = [], best_node
        while u not in sources or (u in prev and dist[u] < sources[u]):
            if u not in prev:
                break
            p, e, fwd = prev[u]
            chain.append((e, fwd))
            u = p
        return u, best_node, chain[::-1]

    def route(self, a: tuple, b: tuple, to_wgs84) -> list[float] | None:
        """Weg zwischen zwei Haltestellen ((Nummer, x, y), …) als [lon, lat, lon, lat, …] oder None."""
        key = f"{a[0]}-{b[0]}"
        if key in self.cache:
            return self.cache[key]
        result = None
        sa, sb = self.snap(*a), self.snap(*b)
        if sa and sb:
            ea, ta = sa
            eb, tb = sb
            la, lb = self.length[ea], self.length[eb]
            if ea == eb and tb >= ta:
                coords = self._sub(ea, ta, tb)
            else:
                sources = {int(self.a[ea]): ta, int(self.b[ea]): la - ta}
                targets = {int(self.a[eb]): tb, int(self.b[eb]): lb - tb}
                direct = math.hypot(a[1] - b[1], a[2] - b[2])
                found = self._astar(sources, targets, direct * DETOUR_LIMIT + 1500)
                coords = None
                if found:
                    first, last, chain = found
                    coords = self._sub(ea, ta, 0.0) if first == int(self.a[ea]) else self._sub(ea, ta, la)
                    for e, fwd in chain:
                        c = shapely.get_coordinates(self.lines[e])
                        coords = np.vstack([coords, c if fwd else c[::-1]])
                    tail = self._sub(eb, 0.0, tb) if last == int(self.a[eb]) else self._sub(eb, lb, tb)
                    coords = np.vstack([coords, tail])
            if coords is not None and len(coords) >= 2:
                coords = np.vstack([[a[1], a[2]], coords, [b[1], b[2]]])
                line = shapely.simplify(shapely.LineString(coords), 2.0)
                result = [round(float(v), 6) for x, y in shapely.get_coordinates(line) for v in to_wgs84(float(x), float(y))]
        self.cache[key] = result
        return result

    def _sub(self, e: int, t0: float, t1: float) -> np.ndarray:
        """Teilstück einer Kante zwischen zwei Lagen (auch rückwärts)."""
        line = self.lines[e]
        lo, hi = sorted((t0, t1))
        piece = shapely.get_coordinates(shapely.line_interpolate_point(line, np.linspace(lo, hi, 2)))
        inner = [p for p in shapely.get_coordinates(line)
                 if lo < shapely.line_locate_point(line, shapely.Point(p)) < hi]
        pts = np.vstack([piece[:1], np.array(inner).reshape(-1, 2), piece[1:]])
        return pts if t1 >= t0 else pts[::-1]

    def save(self) -> None:
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(json.dumps(self.cache, separators=(",", ":")))
