#!/usr/bin/env python3
"""Echte Dachformen: swissBUILDINGS3D 3.0 (swisstopo) für die grossen Städte in Kacheln für den Browser.

Je Stadt werden die Kartenblätter rund um das Zentrum geladen (je Blatt rund 50–80 MB), mit GDAL (ogr2ogr)
die Gebäudekörper (Ebene Building_solid, Dreiecksflächen) gelesen und in Kacheln von 1 km zerlegt:

  public/data/b3d/<Ost-km>_<Nord-km>.bin   Int16: Anzahl Dreiecke, dann je Ecke x, y, z in 5 cm ab Kachelursprung
  public/data/b3d/index.json               Kacheln mit Ursprung (LV95, Höhe) und abgedeckte Gebiete

Böden (nach unten zeigende Flächen) werden weggelassen.

Aufruf: python3 pipeline/buildings.py [Stadt …]     (ohne Angabe alle Städte unten)
Benötigt: ogr2ogr (gdal-bin)
"""
from __future__ import annotations

import csv
import json
import math
import re
import struct
import subprocess
import sys
import urllib.request
import zipfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "b3d"
OUT = ROOT / "public" / "data" / "b3d"
STAC = "https://data.geo.admin.ch/api/stac/v1/collections/ch.swisstopo.swissbuildings3d_3_0/items?limit=100"
TILE = 1000.0   # Kachelgrösse in Metern (LV95)
SCALE = 0.05    # Auflösung der Koordinaten in Metern
RADIUS = 2500.0  # Umkreis um das Stadtzentrum, für den Blätter geladen werden

# Stadtzentren (lon, lat)
CITIES = {
    "Bern": (7.4395, 46.9485), "Zürich": (8.5400, 47.3780), "Basel": (7.5895, 47.5475),
    "Genève": (6.1425, 46.2100), "Lausanne": (6.6290, 46.5170), "Luzern": (8.3100, 47.0500),
    "Winterthur": (8.7240, 47.5000), "St. Gallen": (9.3700, 47.4230), "Lugano": (8.9470, 46.0050),
    "Biel/Bienne": (7.2470, 47.1330),
}


def wgs84_to_lv95(lon: float, lat: float) -> tuple[float, float]:
    p = (lat * 3600 - 169028.66) / 10000
    l = (lon * 3600 - 26782.5) / 10000
    e = 2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3
    n = 1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3
    return e, n


def sheets() -> dict[str, dict]:
    """Neueste Ausgabe je Kartenblatt (Blätter heissen swissbuildings3d_3_0_<Jahr>_<Blatt>)."""
    cache = CACHE / "items.json"
    if cache.exists():
        return json.loads(cache.read_text())
    url, items = STAC, []
    while url:
        data = json.load(urllib.request.urlopen(url, timeout=60))
        items += data["features"]
        url = next((link["href"] for link in data.get("links", []) if link["rel"] == "next"), None)
    latest: dict[str, tuple[str, dict]] = {}
    for item in items:
        parts = item["id"].split("_")
        if len(parts) != 5:
            continue  # landesweite Ausgaben
        year, sheet = parts[3], parts[4]
        if sheet not in latest or year > latest[sheet][0]:
            gdb = next(h["href"] for k, h in item["assets"].items() if k.endswith(".gdb.zip"))
            latest[sheet] = (year, {"bbox": item["bbox"], "gdb": gdb})
    result = {k: v[1] for k, v in latest.items()}
    CACHE.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(result))
    return result


def triangles(gdb_zip: Path):
    """Dreiecke aller Gebäude eines Blatts als ((x, y, z) × 3)."""
    folder = gdb_zip.with_suffix("")
    if not folder.exists():
        zipfile.ZipFile(gdb_zip).extractall(folder)
    gdb = next(folder.glob("*.gdb"))
    csv.field_size_limit(10 ** 9)
    number = re.compile(r"-?\d+(?:\.\d+)?")
    # Gebäudekörper bis zur Traufe und Dachkörper sind getrennte Ebenen
    for layer in ("Building_solid", "Roof_solid"):
        out_csv = folder / f"{layer}.csv"
        if not out_csv.exists():
            subprocess.run(["ogr2ogr", "-f", "CSV", "-lco", "GEOMETRY=AS_WKT", "-select", "OBJEKTART",
                            str(out_csv), str(gdb), layer], check=True, capture_output=True)
        with open(out_csv, newline="") as fh:
            reader = csv.reader(fh)
            next(reader)
            for row in reader:
                for tri in row[0].split("((")[1:]:
                    v = [float(x) for x in number.findall(tri)]
                    if len(v) >= 9:
                        yield (v[0], v[1], v[2]), (v[3], v[4], v[5]), (v[6], v[7], v[8])


def build(cities: list[str]) -> None:
    catalogue = sheets()
    wanted: dict[str, dict] = {}
    for city in cities:
        lon, lat = CITIES[city]
        e, n = wgs84_to_lv95(lon, lat)
        for name, sheet in catalogue.items():
            x0, y0 = wgs84_to_lv95(sheet["bbox"][0], sheet["bbox"][1])
            x1, y1 = wgs84_to_lv95(sheet["bbox"][2], sheet["bbox"][3])
            if x0 - RADIUS <= e <= x1 + RADIUS and y0 - RADIUS <= n <= y1 + RADIUS:
                wanted[name] = sheet
    print(f"{len(wanted)} Kartenblätter für {', '.join(cities)}")

    OUT.mkdir(parents=True, exist_ok=True)
    index_path = OUT / "index.json"
    index = json.loads(index_path.read_text()) if index_path.exists() else {"tiles": {}, "areas": [], "sheets": []}
    for name, sheet in sorted(wanted.items()):
        if name in index["sheets"]:
            continue  # schon umgewandelt
        target = CACHE / f"{name}.gdb.zip"
        if not target.exists():
            print(f"  lade Blatt {name} …", flush=True)
            urllib.request.urlretrieve(sheet["gdb"], target)
        tiles: dict[tuple[int, int], list] = defaultdict(list)
        count = 0
        for a, b, c in triangles(target):
            ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
            vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
            nz = ux * vy - uy * vx
            norm = math.sqrt((uy * vz - uz * vy) ** 2 + (uz * vx - ux * vz) ** 2 + nz ** 2) or 1
            if nz / norm < -0.5:
                continue  # Boden
            cx, cy = (a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3
            tiles[(int(cx // TILE), int(cy // TILE))].append((a, b, c))
            count += 1
        for (i, j), tris in tiles.items():
            key = f"{i}_{j}"
            x0, y0 = i * TILE, j * TILE
            z0 = math.floor(min(p[2] for t in tris for p in t))
            # Kachel kann aus mehreren Blättern stammen: anhängen
            path = OUT / f"{key}.bin"
            old = []
            if path.exists() and key in index["tiles"]:
                ox, oy, oz = index["tiles"][key]
                raw = path.read_bytes()
                n = struct.unpack_from("<I", raw, 0)[0]
                vals = struct.unpack_from(f"<{n * 9}h", raw, 4)
                old = [tuple((ox + vals[k + 3 * m] * SCALE, oy + vals[k + 3 * m + 1] * SCALE, oz + vals[k + 3 * m + 2] * SCALE)
                             for m in range(3)) for k in range(0, len(vals), 9)]
                z0 = min(z0, oz)
            data = []
            for t in old + tris:
                for p in t:
                    data += [round((p[0] - x0) / SCALE), round((p[1] - y0) / SCALE), round((p[2] - z0) / SCALE)]
            data = [max(-32768, min(32767, v)) for v in data]
            path.write_bytes(struct.pack("<I", len(data) // 9) + struct.pack(f"<{len(data)}h", *data))
            index["tiles"][key] = [x0, y0, z0]
        bbox = sheet["bbox"]
        if bbox not in index["areas"]:
            index["areas"].append(bbox)
        index["sheets"].append(name)
        print(f"  Blatt {name}: {count} Dreiecke in {len(tiles)} Kacheln", flush=True)
        index_path.write_text(json.dumps(index, separators=(",", ":")))
    size = sum(p.stat().st_size for p in OUT.glob("*.bin"))
    print(f"b3d: {len(index['tiles'])} Kacheln, {size / 1e6:.0f} MB")


if __name__ == "__main__":
    build(sys.argv[1:] or list(CITIES))
