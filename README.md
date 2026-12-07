# ÖV-Simulator Schweiz

3D-Visualisierung des gesamten Schweizer ÖV (Züge, Trams, Busse) mit echten Verspätungsdaten, direkt im Browser.

- Alle Züge eines Betriebstages fahren auf dem echten Gleisverlauf über eine 3D-Karte mit Gelände.
- Farbe = gemessene Verspätung (Ist-Daten von opentransportdata.swiss).
- Zug anklicken: Halte mit Soll-Zeit und Verspätung, «Verfolgen» und «Mitfahren» (Kamera fährt mit).
- «Geisterzug»: gestrichelte Linie zur Position, an der der Zug laut Fahrplan wäre.
- Trams und Busse der ganzen Schweiz (rund 135'000 Fahrten pro Tag): Trams auf den echten Gleisen, Busse auf den
  Strassen (Routing über swissTNE Base; ohne `--roads` in gerader Linie). Sie liegen in Kacheln von rund 15 km und werden beim Hineinzoomen (ab Zoomstufe 10) nachgeladen.
- Fahrzeugtyp mit Foto: für SBB-Züge aus der Jahresformation, sonst ein Symbolbild des Betreibers.
- Filter Züge / Tram / Bus, Sprung Schweiz ↔ Bern.
- 3D: Häuser mit echten Höhen (swisstopo), Gelände, Gleisbett mit Schienen, eigene 3D-Fahrzeuge (Wagen mit Fenstern,
  Stirnscheibe und Lichtern, Lackierung nach Betreiber, Dach in Verspätungsfarbe).
- Fahrzeugformen je Typ: Doppelstöcker, Lokomotive mit Wagen, Gliederzüge mit Faltenbalg, Türen, Drehgestelle, Stromabnehmer.
- Bahnsteige mit Perrondächern: SBB-Bahnhöfe aus den Perrondaten (Länge, Fläche), an den Haltekanten des Fahrplans
  ausgerichtet; übrige Bahnhöfe mit bekannten Haltekanten je Gleis ein Perron, sonst schematisch.
- Züge halten am geplanten Gleis: die Haltekante je Halt kommt aus dem Fahrplan. Ein- und Ausfahrt verlaufen auf den
  Einzelgleisen aus swissTLM3D (rund 900 m bis zur Einmündung in die Strecke), der Zug hält mit seiner Mitte an der
  Haltekante. Wo kein Gleisweg gefunden wird, wird die Strecke seitlich auf das Gleis verschoben.
- Echte Dachformen (swissBUILDINGS3D 3.0) für Bern, Zürich, Basel, Genf, Lausanne, Luzern, Winterthur, St. Gallen,
  Lugano und Biel: `python3 pipeline/buildings.py` (braucht `ogr2ogr` aus gdal-bin), Kacheln in `public/data/b3d/`.
  Ausserhalb dieser Gebiete zeigt die Karte die einfacheren Gebäude aus den swisstopo-Kartenkacheln.
- Tageslicht nach Sonnenstand (live: jetzt, Replay: Uhrzeit des Tages) mit Dämmerung und Nachtlook, Fenster leuchten nachts.
- «Mitfahren» ist eine Führerstandskamera: Augenhöhe auf der Zugspitze, Blick entlang der Strecke.
- Suche oben links: Haltestellen (auch «Genf», «Freiburg» usw.), Linien («IC1», «9») und Zugnummern («IC 716»).
  Fährt der Zug noch nicht, springt der Replay zu seiner Abfahrt bzw. Live öffnet die Tafel am Startbahnhof.
- Abfahrtstafel: Klick auf eine Haltestelle zeigt die nächsten Abfahrten mit Verspätung, Ziel, Gleis und Störungen.
- Zeitleiste mit Tagesverlauf der Verspätungen; Wiedergabe von 1× bis 300×.

## Starten

```bash
npm install
npm run dev        # Entwicklungsserver
npm run build      # Produktions-Build nach dist/
```

URL-Parameter: `?t=07:40` (Startzeit), `?speed=60`, `?day=2026-11-25`.

## Live-Betrieb

Der Live-Modus zeigt den heutigen Fahrplan mit den aktuellen Verspätungen (GTFS-RT, alle 30 Sekunden).
Er braucht einen kleinen Server, damit der API-Schlüssel nicht im Browser liegt:

```bash
npm install && npm run build  # einmalig bzw. nach Änderungen am Code
python3 -m venv .venv && source .venv/bin/activate   # eigene Python-Umgebung (in jedem neuen Terminal: source .venv/bin/activate)
pip install -r server/requirements.txt
# Fahrplan "Timetable 2026 (GTFS2020)" herunterladen (rund 290 MB) und vollständig entpacken
# (der Ordner enthält stop_times.txt, rund 3,7 GB). Die Datei gilt für das ganze Fahrplanjahr und wird
# von opentransportdata.swiss bei Fahrplanänderungen aktualisiert:
curl -L -o gtfs.zip https://data.opentransportdata.swiss/dataset/timetable-2026-gtfs2020/permalink
unzip gtfs.zip -d gtfs
# Danach jeden Tag den Fahrplan des Tages erzeugen:
python3 pipeline/build_data.py --gtfs /pfad/zum/entpackten/gtfs
export OEV_API_KEY=...        # Token für GTFS-RT von api-manager.opentransportdata.swiss
export OEV_SA_KEY=...         # Token für GTFS-SA (optional): Störungen an Haltestellen, Fahrten und Linien; geplante Meldungen der nächsten 7 Tage
export OEV_FORMATION_KEY=...  # Token für den Train Formation Service (optional): Wagenreihung, Gleise, echte Zuglänge
export OEV_GTFS_DIR=/pfad/zum/entpackten/gtfs   # optional: Fahrplan des neuen Tages automatisch erzeugen
# (dazu optional OEV_ROADS und OEV_TRACKS: Pfade zu swissTNE Base und swissTLM3D)
python3 server/live.py        # http://localhost:8787, schaltet automatisch auf Live
```

Der Server liest die Daten direkt aus `public/data/`; nach einer neuen Aufbereitung genügt ein Neustart des
Servers, ein erneutes `npm run build` ist nicht nötig. Jede der drei Schnittstellen hat im API-Manager ihren
eigenen Token (je ein eigenes Abonnement).

Ohne Server (z. B. auf GitHub Pages) läuft die App als Replay des letzten Ist-Daten-Tages.
Mit `?mode=replay` lässt sich das auch bei laufendem Server erzwingen.
Die Positionen sind in beiden Modi berechnet, weil die Schweiz keine Fahrzeugpositionen veröffentlicht.
Der Fahrplan muss täglich neu gebaut werden (`--gtfs`).

## Datenmengen

| Datei | Inhalt | Grösse |
|---|---|---|
| `public/data/day-<Datum>.json` | Züge eines Ist-Daten-Tages (Replay) | ca. 7 MB |
| `public/data/day-<Datum>-local/` | Trams und Busse dieses Tages, rund 200 Kacheln | ca. 80 MB (gepackt 16 MB) |
| `public/data/schedule-<Datum>*` | heutiger Fahrplan für den Live-Modus, gleich aufgeteilt | ca. 80 MB |

Die Kacheln und der Tagesfahrplan sind zu gross fürs Repository und werden mit `npm run data` bzw. `--gtfs` erzeugt.
Der Live-Server liefert sie gepackt aus.

## Zusätzliche Rohdaten

Für Busse auf Strassen und Einzelgleise braucht die Aufbereitung zwei grosse Datensätze von swisstopo
(einmalig herunterladen und entpacken, zusammen rund 12 GB):

```bash
pip install pyogrio shapely numpy
# swissTNE Base (GeoPackage, 1 GB gepackt) und swissTLM3D (GeoPackage, 4,8 GB gepackt) von data.geo.admin.ch
python3 pipeline/build_data.py --roads swissTNE_Base_….gpkg --tracks SWISSTLM3D_….gpkg [--gtfs … | --ist … --quays …]
```

Die Bus-Routen werden in `.cache/bus_routes.json` zwischengespeichert, spätere Läufe sind schnell.

## Daten aktualisieren

```bash
npm run data       # lädt Schienennetz und Ist-Daten des letzten Tages, schreibt public/data/
# mit --quays <entpackter GTFS-Fahrplan> zusätzlich die geplanten Gleise für den Replay-Tag
```

Die Aufbereitung (`pipeline/build_data.py`, nur Python-Standardbibliothek) filtert die Zugfahrten,
ordnet jede Haltestelle einem Knoten des Schienennetzes zu und sucht für jeden Abschnitt den Weg
über die echten Gleise. Positionen werden im Browser zwischen Abfahrt und Ankunft interpoliert,
da die offenen Daten keine GPS-Positionen enthalten.

## Datenquellen

| Zweck | Quelle |
|---|---|
| Soll- und Ist-Zeiten | [Ist-Daten](https://data.opentransportdata.swiss/dataset/ist-daten-v2), © opentransportdata.swiss |
| Gleisverlauf | [Schienennetz](https://data.geo.admin.ch/ch.bav.schienennetz/), © BAV / swisstopo |
| Haltestellen-Koordinaten | [Dienststellen](https://data.opentransportdata.swiss/dataset/service-point-v2), © opentransportdata.swiss |
| Fahrzeugtyp je Zugnummer | [Jahresformation](https://data.sbb.ch/explore/dataset/jahresformation/), © SBB |
| Fahrzeugfotos | Wikimedia Commons, Urheber und Lizenz je Bild in `public/data/vehicles.json` und in der App |
| Bahnsteige | [Perron](https://data.sbb.ch/explore/dataset/perron/), © SBB |
| Strassen für Busse | [swissTNE Base](https://www.swisstopo.admin.ch/de/landschaftsmodell-swisstne-base), © swisstopo |
| Einzelgleise | [swissTLM3D](https://www.swisstopo.admin.ch/de/landschaftsmodell-swisstlm3d), © swisstopo |
| Gebäude mit Dachformen | [swissBUILDINGS3D 3.0](https://www.swisstopo.admin.ch/de/landschaftsmodell-swissbuildings3d-3-0-beta), © swisstopo |
| Basiskarte, Luftbild | swisstopo Vector Tiles, © swisstopo |
| Gelände | Mapterhorn, © Mapterhorn und Datenlieferanten |

## Nächste Etappen

2. Trams und Busse weiterer Städte; Busse auf dem Strassennetz statt Luftlinie
3. Raum-Zeit-Würfel («3D-Fahrplan») und Vergleich mehrerer Tage
4. Bahnhofsansicht mit Anschlüssen, Disponenten-Spiel
