# ÖV-Simulator Schweiz

Der gesamte öffentliche Verkehr der Schweiz auf einer 3D-Karte im Browser: rund 14'000 Züge sowie 135'000 Tram- und
Busfahrten pro Tag, mit gemessenen Verspätungen, Störungen und Wagenreihung. Live oder als Wiedergabe eines
vergangenen Tages.

Die offenen Daten enthalten keine Fahrzeugpositionen. Die Lage jedes Fahrzeugs wird aus Fahrplan und gemessener
Verspätung entlang des echten Gleis- bzw. Strassenverlaufs berechnet.

## Funktionen

**Karte und 3D**
- Gelände, Gebäude (in zehn Städten mit echten Dachformen aus swissBUILDINGS3D), Gleisbett, Perrons mit Dächern.
- Eigene 3D-Fahrzeuge je Bauart: Doppelstöcker, Lok mit Wagen, Gliederzüge, Trams, Gelenkbusse; Lackierung nach
  Betreiber, Dach in der Farbe der Verspätung, Licht nach Sonnenstand, nachts beleuchtet.
- Züge halten am geplanten Gleis und fahren in grossen Bahnhöfen über die Einzelgleise (swissTLM3D).
- Busse folgen den Strassen (swissTNE Base), Trams den Tramgleisen.

**Bedienung**
- Fahrzeug anklicken: Halte mit Fahrplanzeit, Verspätung und Gleis, Fahrzeugfoto, Wagenreihung (live);
  «Verfolgen» oder «Mitfahren» im Führerstand. Der «Geisterzug» zeigt, wo das Fahrzeug laut Fahrplan wäre.
- Haltestelle anklicken: Abfahrtstafel mit Verspätung, Ziel, Gleis und Störungen.
- Suche (Taste `/`): Haltestellen (auch deutsche Namen wie «Genf»), Linien («IC1», «9»), Zugnummern («IC 716»).
- Störungen als Marker, Liste und Hinweis im Fahrzeug; geplante Einschränkungen der nächsten 7 Tage blass.
- Kennzahlen (unterwegs, pünktlich, Ø Verspätung, Ausfälle) und Verlauf der Verspätungen.
- Link-Knopf (⧉): kopiert einen Link auf die aktuelle Ansicht samt gewählter Haltestelle oder Fahrt.
- Hilfe mit Tastenkürzeln und Datenquellen: Taste `?`.

## Schnellstart

Voraussetzungen: Node.js 20 oder neuer, Python 3.10 bis 3.13.

```bash
npm install
python3 -m venv .venv && source .venv/bin/activate
pip install -r server/requirements.txt
cp .env.example .env               # Tokens und Pfade eintragen (siehe unten)

# Fahrplan des Fahrplanjahres holen (rund 290 MB, entpackt 4 GB) und den Fahrplan von heute erzeugen
curl -L -o gtfs.zip https://data.opentransportdata.swiss/dataset/timetable-2026-gtfs2020/permalink
unzip gtfs.zip -d gtfs
python3 pipeline/build_data.py --gtfs gtfs

npm start                          # baut die App bei Bedarf und startet den Server: http://localhost:8787
```

`npm start` verwendet automatisch das Python aus `.venv`. In jedem neuen Terminal vor den Python-Befehlen
`source .venv/bin/activate` ausführen.

## Einstellungen (`.env`)

| Name | Zweck | nötig |
|---|---|---|
| `OEV_API_KEY` | Token für GTFS-RT (Live-Verspätungen) | für Live |
| `OEV_SA_KEY` | Token für GTFS-SA (Störungsmeldungen) | nein |
| `OEV_FORMATION_KEY` | Token für den Train Formation Service (Wagenreihung) | nein |
| `OEV_GTFS_DIR` | entpackter GTFS-Ordner: der Server erzeugt den Fahrplan jedes neuen Tages selbst | nein |
| `OEV_ROADS`, `OEV_TRACKS` | swissTNE Base und swissTLM3D (GeoPackage) für den automatischen Tagesfahrplan | nein |
| `PORT` | anderer Port als 8787 | nein |

Die Tokens gibt es kostenlos im [API-Manager von opentransportdata.swiss](https://api-manager.opentransportdata.swiss),
je Schnittstelle ein eigenes Abonnement und damit ein eigener Token. Umgebungsvariablen haben Vorrang vor `.env`.

Ohne Tokens und ohne Tagesfahrplan zeigt die App die Wiedergabe eines vergangenen Tages (Replay).

## Daten

Die Aufbereitung `pipeline/build_data.py` erzeugt alles unter `public/data/`. Grosse Dateien sind nicht im
Repository und werden lokal erzeugt.

| Befehl | Ergebnis |
|---|---|
| `python3 pipeline/build_data.py --gtfs gtfs` | Fahrplan von heute für Live (täglich; mit `OEV_GTFS_DIR` automatisch) |
| `python3 pipeline/build_data.py --quays gtfs` | Replay: gemessene Fahrten des letzten Tages (lädt die Ist-Daten, rund 650 MB) |
| `python3 pipeline/buildings.py` | Gebäude mit Dachformen für zehn Städte (braucht `ogr2ogr`, z. B. `brew install gdal`; rund 2 GB Download, 730 MB Ergebnis) |

Zusätzliche Optionen der Aufbereitung:

- `--roads <swissTNE Base .gpkg>`: Busse auf den Strassen statt in gerader Linie.
- `--tracks <swissTLM3D .gpkg>`: Züge über die Einzelgleise der Bahnhöfe.

Beides braucht `pip install pyogrio shapely numpy` und die Datensätze von swisstopo
([swissTNE Base](https://www.swisstopo.admin.ch/de/landschaftsmodell-swisstne-base),
[swissTLM3D](https://www.swisstopo.admin.ch/de/landschaftsmodell-swisstlm3d), zusammen rund 12 GB entpackt).
Bus-Routen werden in `.cache/bus_routes.json` zwischengespeichert; spätere Läufe dauern wenige Minuten.

Der Fahrplan wechselt im Dezember das Jahr; dann `timetable-2027-gtfs2020` herunterladen.

## Entwicklung

```bash
npm run dev       # App mit sofortigem Neuladen auf http://localhost:5173; /api geht an den Server auf 8787
npm run build     # Typprüfung und Build nach dist/ (ohne Daten, die liefert der Server)
```

Nach Änderungen am App-Code `npm run build` (oder `npm start`), nach Änderungen am Server einen Neustart,
nach einer neuen Aufbereitung nur die Seite neu laden.

URL-Parameter: `?mode=replay`, `?t=07:40` (Startzeit im Replay), `?speed=60`, `?day=2026-11-25`, `?view=bern`.

| Ordner | Inhalt |
|---|---|
| `src/` | App (TypeScript, MapLibre GL, eigene WebGL-Ebenen für Fahrzeuge und Gebäude) |
| `server/live.py` | Live-Server: Echtzeit, Störungen, Wagenreihung, Auslieferung der App und Daten |
| `pipeline/` | Datenaufbereitung: Fahrplan, Ist-Daten, Netz, Perrons, Strassen, Gleise, Gebäude |
| `public/data/` | erzeugte Daten (grösstenteils nicht im Repository) |

## Datenquellen

| Zweck | Quelle |
|---|---|
| Fahrplan, Ist-Daten, Haltestellen | [opentransportdata.swiss](https://opentransportdata.swiss) |
| Echtzeit, Störungen, Wagenreihung | opentransportdata.swiss (GTFS-RT, GTFS-SA, Train Formation Service) |
| Perrons, Jahresformation | [SBB Open Data](https://data.sbb.ch) |
| Schienennetz | [BAV](https://data.geo.admin.ch/ch.bav.schienennetz/) |
| Karte, Luftbild, Strassen, Einzelgleise, Gebäude | [swisstopo](https://www.swisstopo.admin.ch) |
| Höhenmodell | [Mapterhorn](https://mapterhorn.com) |
| Fahrzeugfotos | Wikimedia Commons; Urheber und Lizenz je Bild in der App und in `public/data/vehicles.json` |

## Grenzen

- Positionen sind berechnet, nicht gemessen; Verspätungen gelten an den Halten und werden dazwischen interpoliert.
- Busse nehmen den kürzesten Strassenweg, nicht zwingend die tatsächliche Linienführung.
- Fahrzeugformen sind vereinfachte Nachbildungen der Bauarten, keine exakten Modelle.
- Störungsmeldungen und Wagenreihung gibt es nur live, nicht im Replay.
