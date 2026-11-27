"""Einzelgleise in Bahnhöfen aus swissTLM3D (swisstopo, Ebene tlm_oev_eisenbahn).

Das BAV-Netz kennt je Strecke nur eine Mittellinie, die in grossen Bahnhöfen weit neben den Gleisen liegen kann.
Für jeden Halt mit bekannter Haltekante wird deshalb ein "Zufahrtsstück" auf den echten Gleisen berechnet:
vom Gleis an der Haltekante bis zu dem Punkt, an dem es rund 900 m weiter wieder auf die Mittellinie trifft,
dazu 250 m über die Haltekante hinaus. Die App setzt daraus und aus der Mittellinie die Fahrt zusammen.

Benötigt: pyogrio, shapely, numpy.
"""
from __future__ import annotations

import heapq
import math
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import pyogrio
import shapely

TLM_URL = ("https://data.geo.admin.ch/ch.swisstopo.swisstlm3d/swisstlm3d_2026-02/"
           "swisstlm3d_2026-02_2056_5728.gpkg.zip")
JOIN = 900.0       # Abstand der Einmündung in die Mittellinie, gemessen entlang der Mittellinie
JOIN_SNAP = 25.0   # so nah muss ein Gleis der Mittellinie an der Einmündung kommen
QUAY_SNAP = 6.0    # so nah muss das Gleis an der Haltekante liegen
BEYOND = 250.0     # Gleis über die Haltekante hinaus (für die Haltestellung langer Züge)


def _key(x: float, y: float) -> tuple[int, int]:
    return round(x * 5), round(y * 5)  # Endpunkte auf 0,2 m zusammenfassen


class Tracks:
    def __init__(self, gpkg: Path, bbox=None):
        t0 = time.time()
        _, _, geom, _ = pyogrio.raw.read(gpkg, layer="tlm_oev_eisenbahn", columns=["objektart"], bbox=bbox)
        lines = shapely.force_2d(shapely.from_wkb(geom))
        lines = lines[shapely.get_type_id(lines) == 1]
        lines = self._node(lines)
        self.coords = [shapely.get_coordinates(g) for g in lines]
        self.lines = lines
        self.length = shapely.length(lines)
        # Endpunkte, die weniger als 1,5 m auseinander liegen, sind derselbe Knoten (Union-Find)
        ends = np.vstack([[c[0] for c in self.coords], [c[-1] for c in self.coords]])
        parent = list(range(len(ends)))

        def find(i: int) -> int:
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        pts = shapely.points(ends)
        for i, j in zip(*shapely.STRtree(pts).query(pts, predicate="dwithin", distance=1.5)):
            ri, rj = find(int(i)), find(int(j))
            if ri != rj:
                parent[ri] = rj
        roots: dict[int, int] = {}
        node_of = np.array([roots.setdefault(find(i), len(roots)) for i in range(len(ends))])
        nodes = roots
        self.a = node_of[:len(self.coords)]
        self.b = node_of[len(self.coords):]
        self.adj: dict[int, list[int]] = defaultdict(list)
        for i in range(len(lines)):
            self.adj[int(self.a[i])].append(i)
            self.adj[int(self.b[i])].append(i)
        self.tree = shapely.STRtree(lines)
        print(f"  Einzelgleise (swissTLM3D): {len(lines)} Linien, {len(nodes)} Knoten ({time.time() - t0:.0f} s)")

    @staticmethod
    def _node(lines: np.ndarray) -> np.ndarray:
        """Gleise an Weichen verbinden: Endet ein Gleis mitten auf einem anderen, wird jenes dort geteilt.

        Kreuzungen ohne gemeinsamen Punkt (Brücken, Unterführungen) bleiben getrennt.
        """
        tree = shapely.STRtree(lines)
        ends = shapely.points(np.vstack([shapely.get_coordinates(shapely.get_point(lines, 0)),
                                         shapely.get_coordinates(shapely.get_point(lines, -1))]))
        pairs = tree.query(ends, predicate="dwithin", distance=1.5)
        cuts: dict[int, list[float]] = defaultdict(list)
        for p, li in zip(*pairs):
            line = lines[li]
            t = float(shapely.line_locate_point(line, ends[p]))
            if 0.5 < t < float(shapely.length(line)) - 0.5:
                cuts[int(li)].append(t)
        out = []
        for i, line in enumerate(lines):
            if i not in cuts:
                out.append(line)
                continue
            c = shapely.get_coordinates(line)
            cum = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(c, axis=0), axis=1))])
            marks = [0.0] + sorted(set(round(t, 2) for t in cuts[i])) + [float(cum[-1])]
            for t0, t1 in zip(marks, marks[1:]):
                if t1 - t0 < 0.05:
                    continue
                inner = c[(cum > t0) & (cum < t1)]
                p0 = np.array([np.interp(t0, cum, c[:, 0]), np.interp(t0, cum, c[:, 1])])
                p1 = np.array([np.interp(t1, cum, c[:, 0]), np.interp(t1, cum, c[:, 1])])
                out.append(shapely.LineString(np.vstack([p0, inner.reshape(-1, 2), p1])))
        return np.array(out, dtype=object)

    # ------------------------------------------------------------ Hilfen

    def _oriented(self, e: int, from_node: int) -> np.ndarray:
        c = self.coords[e]
        return c if int(self.a[e]) == from_node else c[::-1]

    def _other(self, e: int, node: int) -> int:
        return int(self.b[e]) if int(self.a[e]) == node else int(self.a[e])

    def _straight_on(self, node: int, came: int, heading: np.ndarray) -> int | None:
        """Gleis, das am Knoten am geradesten weiterführt."""
        best, best_cos = None, 0.7
        for e in self.adj[node]:
            if e == came:
                continue
            c = self._oriented(e, node)
            d = c[min(len(c) - 1, 3)] - c[0]
            n = np.linalg.norm(d)
            if n < 1e-6:
                continue
            cos = float(np.dot(d / n, heading))
            if cos > best_cos:
                best, best_cos = e, cos
        return best

    def _walk(self, start: np.ndarray, e: int, toward: int, length: float) -> list[np.ndarray]:
        """Von `start` auf Gleis e in Richtung Knoten `toward` gehen, an Weichen geradeaus, bis `length` erreicht."""
        out = [start]
        c = self._oriented(e, self._other(e, toward))
        line = shapely.LineString(c)
        t = shapely.line_locate_point(line, shapely.Point(start))
        rest = [p for p, s in zip(c, np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(c, axis=0), axis=1))])) if s > t]
        done = 0.0
        node = toward
        while True:
            for p in rest:
                done += float(np.linalg.norm(p - out[-1]))
                out.append(p)
                if done >= length:
                    return out
            heading = out[-1] - out[-2] if len(out) >= 2 else np.array([1.0, 0.0])
            heading = heading / (np.linalg.norm(heading) or 1)
            nxt = self._straight_on(node, e, heading)
            if nxt is None:
                return out
            e = nxt
            rest = list(self._oriented(e, node)[1:])
            node = self._other(e, node)

    def _route(self, sources: dict[int, tuple[float, list]], targets: set[int], limit: float):
        """Kürzester Weg über die Gleise von mehreren Startknoten zu einem der Zielknoten."""
        dist = {n: d for n, (d, _) in sources.items()}
        prev: dict[int, tuple[int, int]] = {}
        heap = [(d, n) for n, d in dist.items()]
        heapq.heapify(heap)
        while heap:
            du, u = heapq.heappop(heap)
            if du > dist.get(u, math.inf) or du > limit:
                continue
            if u in targets:
                chain = []
                while u not in sources or u in prev:
                    if u not in prev:
                        break
                    p, e = prev[u]
                    chain.append((e, p))
                    u = p
                return u, chain[::-1]
            for e in self.adj[u]:
                v = self._other(e, u)
                nd = du + self.length[e]
                if nd < dist.get(v, math.inf):
                    dist[v] = nd
                    prev[v] = (u, e)
                    heapq.heappush(heap, (nd, v))
        return None

    # ------------------------------------------------------------ Zufahrt

    def approach(self, quay: tuple[float, float], base: np.ndarray, at_end: bool):
        """Zufahrtsstück für einen Halt an `quay` am Anfang (at_end=False) oder Ende eines Abschnitts.

        `base` ist die Mittellinie des Abschnitts (LV95, Fahrtrichtung). Ergebnis: (Koordinaten in Fahrtrichtung,
        Lage der Einmündung entlang der Mittellinie in Metern) oder None.
        """
        seg = np.linalg.norm(np.diff(base, axis=0), axis=1)
        total = float(seg.sum())
        if total < 300:
            return None
        join_u = min(JOIN, total * 0.45)
        line = shapely.LineString(base)
        if at_end:
            join_u = total - join_u
        join_pt = shapely.get_coordinates(shapely.line_interpolate_point(line, join_u))[0]

        q = shapely.Point(quay)
        near_q = self.tree.query_nearest(q, max_distance=QUAY_SNAP, return_distance=False)
        near_j = self.tree.query(shapely.Point(join_pt).buffer(JOIN_SNAP))
        if not len(near_q) or not len(near_j):
            return None
        eq = int(near_q[0])
        tq = float(shapely.line_locate_point(self.lines[eq], q))
        on_track = shapely.get_coordinates(shapely.line_interpolate_point(self.lines[eq], tq))[0]
        # Ziel: Knoten der Gleise bei der Einmündung, am nächsten zur Mittellinie
        targets = {int(n) for e in near_j for n in (self.a[e], self.b[e])}
        if not targets:
            return None
        la = float(self.length[eq])
        sources = {int(self.a[eq]): (tq, []), int(self.b[eq]): (la - tq, [])}
        found = self._route(sources, targets, JOIN * 3)
        if not found:
            return None
        first, chain = found
        # Weg vom Gleispunkt an der Haltekante bis zur Einmündung
        c_first = self._oriented(eq, self._other(eq, first))  # endet an `first`
        cum = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(c_first, axis=0), axis=1))])
        t_on = la - tq if int(self.a[eq]) == first else tq
        out = [on_track] + [p for p, s in zip(c_first, cum) if s > t_on + 0.01]
        for e, from_node in chain:
            out.extend(self._oriented(e, from_node)[1:])
        if len(out) < 2:
            return None
        to_join = np.array(out)
        # Einmündung: wo das Gleisende auf die Mittellinie trifft (die Gleisstücke können lang sein)
        end_pt = shapely.Point(to_join[-1])
        if shapely.distance(line, end_pt) > JOIN_SNAP:
            return None
        join_u = float(shapely.line_locate_point(line, end_pt))
        if (total - join_u if at_end else join_u) < 150:
            return None
        # Über die Haltekante hinaus: auf demselben Gleis in Gegenrichtung weitergehen
        away = to_join[1] - to_join[0]
        behind_node = self._other(eq, first)
        beyond = self._walk(on_track, eq, behind_node, BEYOND)
        coords = np.vstack([np.array(beyond[::-1]), to_join[1:]]) if len(beyond) > 1 else to_join
        del away
        if at_end:
            coords = coords[::-1]
        return coords, float(join_u)

    def _node_xy(self, n: int, e: int) -> np.ndarray:
        c = self.coords[e]
        return c[0] if int(self.a[e]) == n else c[-1]
