#!/usr/bin/env python3
"""Live-Server für den ÖV-Simulator.

Ruft alle 30 Sekunden die Echtzeit-Verspätungen (GTFS-RT) von opentransportdata.swiss ab,
ordnet sie den Fahrten des heutigen Fahrplans zu und stellt sie als /api/live bereit.
Liefert ausserdem die gebaute App aus dist/ aus. Der API-Schlüssel bleibt auf dem Server.

  pip install gtfs-realtime-bindings
  export OEV_API_KEY=...            # Schlüssel von api-manager.opentransportdata.swiss
  npm run build && python3 pipeline/build_data.py --gtfs <entpackter-GTFS-Ordner>
  python3 server/live.py            # http://localhost:8787

Nur Standardbibliothek plus gtfs-realtime-bindings.
"""
from __future__ import annotations

import gzip
import http.server
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from google.transit import gtfs_realtime_pb2 as pb

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
RT_URL = "https://api.opentransportdata.swiss/la/gtfs-rt"
POLL_SECONDS = 30
MAX_DELAY = 3 * 3600  # grössere Werte sind in den Daten Ausreisser (z. B. Testfahrten)
TZ = ZoneInfo("Europe/Zurich")

KEY = os.environ.get("OEV_API_KEY", "")
STATE: dict = {"payload": b"", "gzip": b"", "error": "noch keine Daten"}
LOCK = threading.Lock()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # Weiterleitung selbst behandeln
        return None


def fetch_feed() -> pb.FeedMessage:
    """Die API leitet auf eine signierte Adresse weiter; dort darf kein Schlüssel mitgesendet werden."""
    opener = urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(RT_URL, headers={"Authorization": f"Bearer {KEY}", "User-Agent": "oev-simulator"})
    try:
        body = opener.open(request, timeout=60).read()
    except urllib.error.HTTPError as err:
        if err.code not in (301, 302, 303, 307, 308):
            raise
        target = urllib.request.Request(err.headers["Location"], headers={"User-Agent": "oev-simulator"})
        body = urllib.request.urlopen(target, timeout=120).read()
    feed = pb.FeedMessage()
    feed.ParseFromString(body)
    return feed


class Schedule:
    """Heutiger Fahrplan: pro Fahrt die Haltestellen-Nummern in Reihenfolge."""

    def __init__(self, data_dir: Path):
        index = json.loads((data_dir / "index.json").read_text())
        self.date = index["live"]
        data = json.loads((data_dir / f"schedule-{self.date}.json").read_text())
        stops = data["stops"]
        self.trips = {t["id"]: ([stops[i]["id"] for i in t["s"]], t["pa"], t["pd"]) for t in data["trips"]}
        self.midnight = datetime.strptime(self.date, "%Y-%m-%d")


def stop_number(stop_id: str) -> int | None:
    """GTFS-Haltestellen-Kennung (SLOID oder Nummer) -> Haltestellen-Nummer (BPUIC)."""
    if stop_id.startswith("ch:1:sloid:"):
        part = stop_id.split(":")[3]
        if part.isdigit():
            n = int(part)
            return 8_500_000 + n if n < 100_000 else n
        return None
    return int(stop_id) if stop_id.isdigit() else None


def build_payload(feed: pb.FeedMessage, schedule: Schedule) -> dict:
    ymd = schedule.date.replace("-", "")
    trips: dict[str, list] = {}
    cancelled: list[str] = []
    for entity in feed.entity:
        if not entity.HasField("trip_update"):
            continue
        update = entity.trip_update
        trip_id = update.trip.trip_id
        known = schedule.trips.get(trip_id)
        if known is None or (update.trip.start_date and update.trip.start_date != ymd):
            continue
        if update.trip.schedule_relationship == pb.TripDescriptor.CANCELED:
            cancelled.append(trip_id)
            continue
        numbers, planned_arr, planned_dep = known
        arrivals: list = [None] * len(numbers)
        departures: list = [None] * len(numbers)
        pointer = 0
        for stu in update.stop_time_update:
            if stu.schedule_relationship == pb.TripUpdate.StopTimeUpdate.NO_DATA:
                continue
            number = stop_number(stu.stop_id)
            j = next((k for k in range(pointer, len(numbers)) if numbers[k] == number), None)
            if j is None:
                continue
            pointer = j
            for event, plan, out in ((stu.arrival, planned_arr, arrivals), (stu.departure, planned_dep, departures)):
                if event.HasField("delay"):
                    delay = event.delay
                elif event.time:
                    delay = event.time - int(schedule.midnight.replace(tzinfo=TZ).timestamp()) - plan[j]
                else:
                    continue
                if abs(delay) <= MAX_DELAY:
                    out[j] = delay
        if any(v is not None for v in arrivals + departures):
            trips[trip_id] = [arrivals, departures]

    now = datetime.now(TZ).replace(tzinfo=None)
    return {
        "date": schedule.date,
        "feedTime": feed.header.timestamp,
        "now": (now - schedule.midnight).total_seconds(),
        "cancelled": cancelled,
        "trips": trips,
    }


def poll_forever() -> None:
    schedule = None
    while True:
        try:
            today = datetime.now(TZ).strftime("%Y-%m-%d")
            if schedule is None or schedule.date != today:
                schedule = Schedule(DIST / "data" if (DIST / "data" / "index.json").exists() else ROOT / "public" / "data")
            payload = build_payload(fetch_feed(), schedule)
            raw = json.dumps(payload, separators=(",", ":")).encode()
            with LOCK:
                STATE.update(payload=raw, gzip=gzip.compress(raw, 6), error=None)
            print(f"{time.strftime('%H:%M:%S')} {len(payload['trips'])} Fahrten mit Verspätungsdaten, "
                  f"{len(payload['cancelled'])} ausgefallen, {len(raw) / 1e3:.0f} kB", flush=True)
        except Exception as err:  # Netzwerkfehler dürfen den Server nicht beenden
            with LOCK:
                STATE["error"] = f"{type(err).__name__}: {err}"
            print(f"{time.strftime('%H:%M:%S')} Fehler: {err}", file=sys.stderr, flush=True)
        time.sleep(POLL_SECONDS)


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def do_GET(self):
        if self.path.split("?")[0] != "/api/live":
            return super().do_GET()
        with LOCK:
            raw, packed, error = STATE["payload"], STATE["gzip"], STATE["error"]
        if not raw:
            body = json.dumps({"error": error}).encode()
            self.send_response(503)
            headers = {"Content-Type": "application/json"}
        else:
            use_gzip = "gzip" in self.headers.get("Accept-Encoding", "")
            body = packed if use_gzip else raw
            self.send_response(200)
            headers = {"Content-Type": "application/json", **({"Content-Encoding": "gzip"} if use_gzip else {})}
        for key, value in {**headers, "Cache-Control": "no-store", "Content-Length": str(len(body))}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # ruhige Ausgabe
        pass


def main() -> None:
    if not KEY:
        print("Hinweis: OEV_API_KEY ist nicht gesetzt.", file=sys.stderr)
    threading.Thread(target=poll_forever, daemon=True).start()
    port = int(os.environ.get("PORT", "8787"))
    print(f"ÖV-Simulator läuft auf http://localhost:{port}", flush=True)
    http.server.ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
