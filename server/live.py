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
  export OEV_GTFS_DIR=...           # entpackter GTFS-Fahrplan (optional): Fahrplan des neuen Tages automatisch erzeugen
  npm run build && python3 pipeline/build_data.py --gtfs <entpackter-GTFS-Ordner>
  python3 server/live.py            # http://localhost:8787

Nur Standardbibliothek plus gtfs-realtime-bindings.
"""
from __future__ import annotations

import gzip
import http.server
import json
import os
import subprocess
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


def load_env_file(path: Path) -> None:
    """Einstellungen aus .env (Zeilen NAME=Wert); bereits gesetzte Umgebungsvariablen haben Vorrang."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        name = name.strip().removeprefix("export ").strip()
        value = value.strip().strip('"').strip("'")
        if name and value and name not in os.environ:
            os.environ[name] = value


load_env_file(ROOT / ".env")
# Daten immer direkt aus public/data: nach einer neuen Aufbereitung ist kein erneutes "npm run build" nötig
DATA = ROOT / "public" / "data"
RT_URL = "https://api.opentransportdata.swiss/la/gtfs-rt"
SA_URL = "https://api.opentransportdata.swiss/la/gtfs-sa?format=JSON"
FORMATION_URL = "https://api.opentransportdata.swiss/formation/v2/formations_full"
FORMATION_EVUS = {"BLSP", "SBBP", "MBC", "OeBB", "RhB", "SOB", "THURBO", "TPF", "TRN", "VDBB", "ZB"}
FORMATION_CACHE_SECONDS = 900
POLL_SECONDS = 30
ALERT_POLL_SECONDS = 300
PLANNED_DAYS = 7  # geplante Meldungen so weit im Voraus zeigen
MAX_DELAY = 3 * 3600  # grössere Werte sind in den Daten Ausreisser (z. B. Testfahrten)
TZ = ZoneInfo("Europe/Zurich")

KEY = os.environ.get("OEV_API_KEY", "")
SA_KEY = os.environ.get("OEV_SA_KEY", "")
FORMATION_KEY = os.environ.get("OEV_FORMATION_KEY", "")
FORMATIONS: dict[tuple, tuple[float, bytes]] = {}
PACKED: dict[str, tuple[float, bytes]] = {}  # gepackte Datendateien, nach Pfad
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
    """Heutiger Fahrplan: pro Fahrt die Haltestellen-Nummern in Reihenfolge.

    Züge stehen in schedule-<Datum>.json, Trams und Busse in Kacheln unter schedule-<Datum>-local/.
    """

    def __init__(self, data_dir: Path):
        index = json.loads((data_dir / "index.json").read_text())
        self.date = index["live"]
        files = [data_dir / f"schedule-{self.date}.json"]
        files += sorted((data_dir / f"schedule-{self.date}-local").glob("*.json"))
        self.trips: dict[str, tuple] = {}
        self.stop_numbers: set[int] = set()
        self.route_trips: dict[str, list[str]] = {}
        self.route_line: dict[str, str] = {}
        for path in files:
            data = json.loads(path.read_text())
            stops = data["stops"]
            self.stop_numbers.update(s["id"] for s in stops)
            for t in data["trips"]:
                self.trips[t["id"]] = ([stops[i]["id"] for i in t["s"]], t["pa"], t["pd"])
                if t.get("r"):
                    self.route_trips.setdefault(t["r"], []).append(t["id"])
                    self.route_line[t["r"]] = t["l"]
        self.midnight = datetime.strptime(self.date, "%Y-%m-%d")
        print(f"Fahrplan {self.date}: {len(self.trips)} Fahrten aus {len(files)} Dateien", flush=True)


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


def same_route(route_id: str, schedule: Schedule) -> str | None:
    """Linien-IDs tragen das Fahrplanjahr (…-j26-…, …-j27-…); passende Linie des heutigen Fahrplans suchen."""
    if route_id in schedule.route_trips:
        return route_id
    for year in ("j26", "j27", "j25"):
        for other in ("j26", "j27", "j25"):
            candidate = route_id.replace(f"-{year}-", f"-{other}-")
            if candidate in schedule.route_trips:
                return candidate
    return None


def build_alerts(feed: dict, schedule: Schedule) -> dict:
    """Aktuelle und in den nächsten Tagen geplante Störungsmeldungen, beschränkt auf den Simulator.

    Eine Meldung betrifft Haltestellen, einzelne Fahrten oder ganze Linien (dann alle heutigen Fahrten der Linie).
    """
    now = time.time()
    horizon = now + PLANNED_DAYS * 86400
    alerts = []
    for entity in feed.get("entity", []):
        alert = entity.get("alert") or {}
        periods = [(int(p.get("start") or 0), int(p.get("end") or 9e12)) for p in alert.get("activePeriod") or []]
        current = [p for p in periods if p[0] <= now <= p[1]]
        upcoming = [p for p in periods if now < p[0] <= horizon]
        if periods and not current and not upcoming:
            continue
        stops: set[int] = set()
        trips: set[str] = set()
        lines: set[str] = set()
        for informed in alert.get("informedEntity") or []:
            number = stop_number(informed.get("stopId") or "")
            if number in schedule.stop_numbers:
                stops.add(number)
            trip_id = (informed.get("trip") or {}).get("tripId")
            if trip_id in schedule.trips:
                trips.add(trip_id)
            if informed.get("routeId") and not informed.get("stopId") and not trip_id:
                route = same_route(informed["routeId"], schedule)
                if route:
                    trips.update(schedule.route_trips[route])
                    lines.add(schedule.route_line[route])
        if not stops and not trips:
            continue

        def german(field: str) -> str:
            texts = (alert.get(field) or {}).get("translation") or []
            return next((t["text"] for t in texts if t.get("language") == "de"), texts[0]["text"] if texts else "")

        planned = not current and bool(periods)
        alerts.append({
            "id": entity.get("id"), "cause": alert.get("cause", "UNKNOWN_CAUSE"),
            "title": german("headerText"), "text": german("descriptionText"),
            "planned": planned,
            "start": min(p[0] for p in upcoming) if planned else 0,
            "end": max(p[1] for p in (upcoming if planned else current)) if periods else 0,
            "stops": sorted(stops)[:60], "trips": sorted(trips)[:400], "lines": sorted(lines)[:12],
        })
    return {"feedTime": int(feed.get("header", {}).get("timestamp") or 0), "alerts": alerts}


SCHEDULE: dict = {"stamp": None, "value": None}
SCHEDULE_LOCK = threading.Lock()


def load_schedule(_current: Schedule | None = None) -> Schedule:
    """Gemeinsamer Fahrplan für alle Abläufe; neu geladen, sobald die Aufbereitung index.json neu schreibt."""
    stamp = (DATA / "index.json").stat().st_mtime
    with SCHEDULE_LOCK:
        if SCHEDULE["stamp"] != stamp:
            schedule = Schedule(DATA)
            SCHEDULE.update(stamp=stamp, value=schedule)
            today = datetime.now(TZ).strftime("%Y-%m-%d")
            if schedule.date != today:
                hint = ("er wird jetzt neu erzeugt" if os.environ.get("OEV_GTFS_DIR")
                        else "bitte 'python3 pipeline/build_data.py --gtfs …' laufen lassen oder OEV_GTFS_DIR setzen")
                print(f"Hinweis: Der Fahrplan gilt für {schedule.date}, heute ist {today}; {hint}.", flush=True)
        schedule = SCHEDULE["value"]
    if schedule.date != datetime.now(TZ).strftime("%Y-%m-%d"):
        rebuild_schedule()
    return schedule


# Automatischer Tageswechsel: mit OEV_GTFS_DIR (entpackter GTFS-Fahrplan) erzeugt der Server den Fahrplan
# des neuen Tages selbst. Optional auch mit Strassen und Einzelgleisen (OEV_ROADS, OEV_TRACKS: GeoPackages).
REBUILD: dict = {"running": False, "last_try": 0.0}


def rebuild_schedule() -> None:
    gtfs = os.environ.get("OEV_GTFS_DIR")
    with SCHEDULE_LOCK:
        if not gtfs or REBUILD["running"] or time.time() - REBUILD["last_try"] < 1800:
            return
        REBUILD.update(running=True, last_try=time.time())

    def run() -> None:
        cmd = [sys.executable, str(ROOT / "pipeline" / "build_data.py"), "--gtfs", gtfs]
        for flag, env in (("--roads", "OEV_ROADS"), ("--tracks", "OEV_TRACKS")):
            if os.environ.get(env):
                cmd += [flag, os.environ[env]]
        print(f"{time.strftime('%H:%M:%S')} Erzeuge den Fahrplan für heute …", flush=True)
        try:
            done = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
            tail = (done.stdout + done.stderr).strip().splitlines()[-3:]
            state = "fertig" if done.returncode == 0 else "fehlgeschlagen"
            print(f"{time.strftime('%H:%M:%S')} Fahrplan {state}: {' | '.join(tail)}", flush=True)
        finally:
            REBUILD["running"] = False

    threading.Thread(target=run, daemon=True).start()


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
            text = str(err)
            if isinstance(err, urllib.error.HTTPError) and err.code in (401, 403):
                name = "OEV_SA_KEY" if endpoint == "/api/alerts" else "OEV_API_KEY"
                text = (f"Token abgelehnt (HTTP {err.code}). Ist {name} richtig und im API-Manager "
                        f"für diese Schnittstelle abonniert?")
            print(f"{time.strftime('%H:%M:%S')} Fehler {endpoint}: {text}", file=sys.stderr, flush=True)
        time.sleep(seconds)


def live_payload(schedule: Schedule):
    payload = build_payload(fetch_feed(), schedule)
    return payload, f"{len(payload['trips'])} Fahrten mit Verspätungsdaten, {len(payload['cancelled'])} ausgefallen"


def alert_payload(schedule: Schedule):
    payload = build_alerts(json.loads(fetch(SA_URL, SA_KEY)), schedule)
    planned = sum(1 for a in payload["alerts"] if a["planned"])
    return payload, f"{len(payload['alerts']) - planned} aktuelle und {planned} geplante Störungsmeldungen"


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

    @staticmethod
    def data_file(path: str) -> Path | None:
        """/data/… aus public/data, alles andere (App) aus dist."""
        if path.startswith("/data/"):
            return DATA / path[len("/data/"):]
        return DIST / path.lstrip("/")

    def translate_path(self, path: str) -> str:
        clean = path.split("?")[0].split("#")[0]
        if clean.startswith("/data/") and ".." not in clean:
            return str(DATA / urllib.parse.unquote(clean[len("/data/"):]))
        return super().translate_path(path)

    def do_data_json(self) -> bool:
        """Grosse JSON-Dateien gepackt ausliefern (die Tram- und Buskacheln sind bis 10 MB gross)."""
        path = self.path.split("?")[0]
        if not path.endswith(".json") or "gzip" not in self.headers.get("Accept-Encoding", "") or ".." in path:
            return False
        file = self.data_file(path)
        if not file or not file.is_file():
            return False
        stamp = file.stat().st_mtime
        with LOCK:
            cached = PACKED.get(path)
        if not cached or cached[0] != stamp:
            cached = (stamp, gzip.compress(file.read_bytes(), 6))
            with LOCK:
                PACKED[path] = cached
                if len(PACKED) > 400:
                    PACKED.pop(next(iter(PACKED)))
        body = cached[1]
        self.send_response(200)
        for key, value in {"Content-Type": "application/json", "Content-Encoding": "gzip",
                           "Cache-Control": "no-cache", "Content-Length": str(len(body))}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)
        return True

    def do_GET(self):
        if self.path.split("?")[0] == "/api/formation":
            return self.do_formation()
        if self.do_data_json():
            return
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


def check_setup() -> bool:
    """Klare Meldungen statt Folgefehlern: was fehlt, und wie man es behebt."""
    ok = True
    if not (DIST / "index.html").exists():
        print("Fehler: Die App ist nicht gebaut. Bitte 'npm install && npm run build' ausführen "
              "(oder 'npm start', das baut automatisch).", file=sys.stderr)
        ok = False
    if not (DATA / "index.json").exists():
        print("Fehler: Es gibt noch keine Fahrplandaten. Bitte 'python3 pipeline/build_data.py --gtfs <Ordner>' "
              "ausführen (siehe README).", file=sys.stderr)
        ok = False
    else:
        index = json.loads((DATA / "index.json").read_text())
        if not index.get("live") and not os.environ.get("OEV_GTFS_DIR"):
            print("Hinweis: Kein Tagesfahrplan vorhanden, die App zeigt nur das Replay. "
                  "Für Live 'build_data.py --gtfs …' ausführen oder OEV_GTFS_DIR setzen.", flush=True)
    for name, purpose in (("OEV_API_KEY", "Live-Verspätungen"), ("OEV_SA_KEY", "Störungsmeldungen"),
                          ("OEV_FORMATION_KEY", "Wagenreihung")):
        state = "gesetzt" if os.environ.get(name) else "fehlt (optional)" if name != "OEV_API_KEY" else "FEHLT"
        print(f"  {purpose:<18} {name:<18} {state}", flush=True)
    return ok


def main() -> None:
    print("ÖV-Simulator – Live-Server", flush=True)
    if not check_setup():
        sys.exit(1)
    threading.Thread(target=poll, args=("/api/live", POLL_SECONDS, live_payload), daemon=True).start()
    if SA_KEY:
        threading.Thread(target=poll, args=("/api/alerts", ALERT_POLL_SECONDS, alert_payload), daemon=True).start()
    else:
        STATE["/api/alerts"]["error"] = "OEV_SA_KEY ist nicht gesetzt"
    port = int(os.environ.get("PORT", "8787"))
    try:
        server = http.server.ThreadingHTTPServer(("0.0.0.0", port), Handler)
    except OSError:
        print(f"Fehler: Port {port} ist belegt. Läuft der Server schon? Sonst mit PORT=8788 starten.", file=sys.stderr)
        sys.exit(1)
    print(f"Bereit: http://localhost:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Beendet.")


if __name__ == "__main__":
    main()
