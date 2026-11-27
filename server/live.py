#!/usr/bin/env python3
"""Live-Server für den ÖV-Simulator.

Ruft alle 30 Sekunden die Echtzeit-Verspätungen (GTFS-RT) von opentransportdata.swiss ab,
ordnet sie den Fahrten des heutigen Fahrplans zu und stellt sie als /api/live bereit.
Störungsmeldungen (GTFS-SA) kommen alle 5 Minuten dazu und stehen unter /api/alerts.
Liefert ausserdem die gebaute App aus dist/ aus. Die API-Schlüssel bleiben auf dem Server.

  pip install gtfs-realtime-bindings
  export OEV_API_KEY=...            # Token für GTFS-RT von api-manager.opentransportdata.swiss
  export OEV_SA_KEY=...             # Token für GTFS-SA (optional, ohne ihn gibt es keine Störungsmeldungen)
  export OEV_FORMATION_KEY=...      # Token für den Train Formation Service (optional): Wagenreihung je Zug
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
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from google.transit import gtfs_realtime_pb2 as pb

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
RT_URL = "https://api.opentransportdata.swiss/la/gtfs-rt"
SA_URL = "https://api.opentransportdata.swiss/la/gtfs-sa?format=JSON"
FORMATION_URL = "https://api.opentransportdata.swiss/formation/v2/formations_full"
FORMATION_EVUS = {"BLSP", "SBBP", "MBC", "OeBB", "RhB", "SOB", "THURBO", "TPF", "TRN", "VDBB", "ZB"}
FORMATION_CACHE_SECONDS = 900
POLL_SECONDS = 30
ALERT_POLL_SECONDS = 300
MAX_DELAY = 3 * 3600  # grössere Werte sind in den Daten Ausreisser (z. B. Testfahrten)
TZ = ZoneInfo("Europe/Zurich")

KEY = os.environ.get("OEV_API_KEY", "")
SA_KEY = os.environ.get("OEV_SA_KEY", "")
FORMATION_KEY = os.environ.get("OEV_FORMATION_KEY", "")
FORMATIONS: dict[tuple, tuple[float, bytes]] = {}
# je Endpunkt: fertige Antwort (roh und gepackt) oder Fehlertext
STATE: dict = {
    "/api/live": {"raw": b"", "gzip": b"", "error": "noch keine Daten"},
    "/api/alerts": {"raw": b"", "gzip": b"", "error": "noch keine Daten"},
}
LOCK = threading.Lock()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # Weiterleitung selbst behandeln
        return None


def fetch(url: str, key: str) -> bytes:
    """Die API leitet auf eine signierte Adresse weiter; dort darf kein Schlüssel mitgesendet werden."""
    opener = urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}", "User-Agent": "oev-simulator"})
    try:
        return opener.open(request, timeout=60).read()
    except urllib.error.HTTPError as err:
        if err.code not in (301, 302, 303, 307, 308):
            raise
        target = urllib.request.Request(err.headers["Location"], headers={"User-Agent": "oev-simulator"})
        return urllib.request.urlopen(target, timeout=180).read()


def fetch_feed() -> pb.FeedMessage:
    feed = pb.FeedMessage()
    feed.ParseFromString(fetch(RT_URL, KEY))
    return feed


def publish(endpoint: str, payload: dict) -> int:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    with LOCK:
        STATE[endpoint] = {"raw": raw, "gzip": gzip.compress(raw, 6), "error": None}
    return len(raw)


class Schedule:
    """Heutiger Fahrplan: pro Fahrt die Haltestellen-Nummern in Reihenfolge."""

    def __init__(self, data_dir: Path):
        index = json.loads((data_dir / "index.json").read_text())
        self.date = index["live"]
        data = json.loads((data_dir / f"schedule-{self.date}.json").read_text())
        stops = data["stops"]
        self.trips = {t["id"]: ([stops[i]["id"] for i in t["s"]], t["pa"], t["pd"]) for t in data["trips"]}
        self.stop_numbers = {s["id"] for s in stops}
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


def build_alerts(feed: dict, schedule: Schedule) -> dict:
    """Aktuelle Störungsmeldungen, beschränkt auf Haltestellen und Fahrten des heutigen Fahrplans."""
    now = time.time()
    alerts = []
    for entity in feed.get("entity", []):
        alert = entity.get("alert") or {}
        periods = alert.get("activePeriod") or []
        current = [p for p in periods if int(p.get("start") or 0) <= now <= int(p.get("end") or 9e12)]
        if periods and not current:
            continue
        stops: set[int] = set()
        trips: set[str] = set()
        for informed in alert.get("informedEntity") or []:
            number = stop_number(informed.get("stopId") or "")
            if number in schedule.stop_numbers:
                stops.add(number)
            trip_id = (informed.get("trip") or {}).get("tripId")
            if trip_id in schedule.trips:
                trips.add(trip_id)
        if not stops and not trips:
            continue

        def german(field: str) -> str:
            texts = (alert.get(field) or {}).get("translation") or []
            return next((t["text"] for t in texts if t.get("language") == "de"), texts[0]["text"] if texts else "")

        alerts.append({
            "id": entity.get("id"), "cause": alert.get("cause", "UNKNOWN_CAUSE"),
            "title": german("headerText"), "text": german("descriptionText"),
            "end": max((int(p.get("end") or 0) for p in current), default=0),
            "stops": sorted(stops)[:60], "trips": sorted(trips)[:400],
        })
    return {"feedTime": int(feed.get("header", {}).get("timestamp") or 0), "alerts": alerts}


def formation(evu: str, train: str, date: str) -> bytes:
    """Wagenreihung eines Zuges, verdichtet auf das, was die App zeigt. Antworten werden 15 Minuten gehalten."""
    key = (evu, train, date)
    with LOCK:
        cached = FORMATIONS.get(key)
    if cached and time.time() - cached[0] < FORMATION_CACHE_SECONDS:
        return cached[1]
    data = json.loads(fetch(f"{FORMATION_URL}?evu={evu}&operationDate={date}&trainNumber={train}", FORMATION_KEY))
    out = []
    for item in data.get("formations") or []:
        vehicles = item.get("formationVehicles") or []
        if not vehicles:
            continue
        stops = vehicles[0].get("formationVehicleAtScheduledStops") or []
        cars = []
        for v in vehicles:
            p = v.get("vehicleProperties") or {}
            at = (v.get("formationVehicleAtScheduledStops") or [{}])[0]
            cars.append({
                "n": v.get("number"), "t": (v.get("vehicleIdentifier") or {}).get("typeCodeName") or "",
                "l": p.get("length") or 0, "c1": p.get("number1class") or 0, "c2": p.get("number2class") or 0,
                "r": (p.get("numberRestaurantSpace") or 0) > 0, "f": bool((p.get("pictoProperties") or {}).get("familyZonePicto")),
                "b": (p.get("numberBikeHooks") or 0) > 0, "x": bool(p.get("closed")), "s": at.get("sectors") or "",
            })
        meta = item.get("metaInformation") or {}
        out.append({
            "length": meta.get("length") or sum(c["l"] for c in cars), "seats": meta.get("numberSeats") or 0,
            "cars": cars,
            "stops": [{"id": (st.get("stopPoint") or {}).get("uic"), "track": st.get("track") or ""} for st in stops],
        })
    body = json.dumps({"formations": out, "updated": data.get("lastUpdate")}, ensure_ascii=False, separators=(",", ":")).encode()
    with LOCK:
        FORMATIONS[key] = (time.time(), body)
        if len(FORMATIONS) > 500:
            FORMATIONS.pop(next(iter(FORMATIONS)))
    return body


def load_schedule(current: Schedule | None) -> Schedule:
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    if current is None or current.date != today:
        return Schedule(DIST / "data" if (DIST / "data" / "index.json").exists() else ROOT / "public" / "data")
    return current


def poll(endpoint: str, seconds: int, produce) -> None:
    """Ruft `produce(schedule)` in festen Abständen auf; Netzwerkfehler dürfen den Server nicht beenden."""
    schedule = None
    while True:
        try:
            schedule = load_schedule(schedule)
            payload, note = produce(schedule)
            size = publish(endpoint, payload)
            print(f"{time.strftime('%H:%M:%S')} {note}, {size / 1e3:.0f} kB", flush=True)
        except Exception as err:
            with LOCK:
                STATE[endpoint]["error"] = f"{type(err).__name__}: {err}"
            print(f"{time.strftime('%H:%M:%S')} Fehler {endpoint}: {err}", file=sys.stderr, flush=True)
        time.sleep(seconds)


def live_payload(schedule: Schedule):
    payload = build_payload(fetch_feed(), schedule)
    return payload, f"{len(payload['trips'])} Fahrten mit Verspätungsdaten, {len(payload['cancelled'])} ausgefallen"


def alert_payload(schedule: Schedule):
    payload = build_alerts(json.loads(fetch(SA_URL, SA_KEY)), schedule)
    return payload, f"{len(payload['alerts'])} aktive Störungsmeldungen"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def send_json(self, status: int, body: bytes) -> None:
        self.send_response(status)
        for key, value in {"Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": str(len(body))}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_formation(self) -> None:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        evu, train, date = (query.get(k, [""])[0] for k in ("evu", "train", "date"))
        valid = evu in FORMATION_EVUS and train.isdigit() and len(date) == 10 and date.replace("-", "").isdigit()
        if not FORMATION_KEY or not valid:
            return self.send_json(503 if valid else 400, b'{"error":"keine Formationsdaten"}')
        try:
            self.send_json(200, formation(evu, train, date))
        except Exception as err:  # z. B. Zug unbekannt oder Kontingent erreicht
            self.send_json(502, json.dumps({"error": str(err)}).encode())

    def do_GET(self):
        if self.path.split("?")[0] == "/api/formation":
            return self.do_formation()
        state = STATE.get(self.path.split("?")[0])
        if state is None:
            return super().do_GET()
        with LOCK:
            raw, packed, error = state["raw"], state["gzip"], state["error"]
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
    threading.Thread(target=poll, args=("/api/live", POLL_SECONDS, live_payload), daemon=True).start()
    if SA_KEY:
        threading.Thread(target=poll, args=("/api/alerts", ALERT_POLL_SECONDS, alert_payload), daemon=True).start()
    else:
        STATE["/api/alerts"]["error"] = "OEV_SA_KEY ist nicht gesetzt"
    port = int(os.environ.get("PORT", "8787"))
    print(f"ÖV-Simulator läuft auf http://localhost:{port}", flush=True)
    http.server.ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
