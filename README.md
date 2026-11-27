# ÖV-Simulator Schweiz

3D-Visualisierung des gesamten Schweizer ÖV (Züge, Trams, Busse) mit echten Verspätungsdaten, direkt im Browser.

- Alle Züge eines Betriebstages fahren auf dem echten Gleisverlauf über eine 3D-Karte mit Gelände.
- Farbe = gemessene Verspätung (Ist-Daten von opentransportdata.swiss).
- Zug anklicken: Halte mit Soll-Zeit und Verspätung, «Verfolgen» und «Mitfahren» (Kamera fährt mit).
- «Geisterzug»: gestrichelte Linie zur Position, an der der Zug laut Fahrplan wäre.
- Trams und Busse der ganzen Schweiz (rund 135'000 Fahrten pro Tag): Trams auf den echten Gleisen, Busse in gerader Linie
  zwischen den Haltestellen. Sie liegen in Kacheln von rund 15 km und werden beim Hineinzoomen (ab Zoomstufe 10) nachgeladen.
- Fahrzeugtyp mit Foto: für SBB-Züge aus der Jahresformation, sonst ein Symbolbild des Betreibers.
- Filter Züge / Tram / Bus, Sprung Schweiz ↔ Bern.
- 3D: Häuser mit echten Höhen (swisstopo), Gelände, Gleisbett mit Schienen, eigene 3D-Fahrzeuge (Wagen mit Fenstern,
  Stirnscheibe und Lichtern, Lackierung nach Betreiber, Dach in Verspätungsfarbe).
- Fahrzeugformen je Typ: Doppelstöcker, Lokomotive mit Wagen, Gliederzüge mit Faltenbalg, Türen, Drehgestelle, Stromabnehmer.
- Bahnsteige mit Perrondächern: SBB-Bahnhöfe aus den Perrondaten (Länge, Fläche), an den Haltekanten des Fahrplans
  ausgerichtet; übrige Bahnhöfe mit bekannten Haltekanten je Gleis ein Perron, sonst schematisch.
- Züge halten am geplanten Gleis: die Haltekante je Halt kommt aus dem Fahrplan, die Strecke wird dort auf das Gleis
  neben dem Perron verschoben und der Zug hält mit seiner Mitte an der Haltekante. Ausnahme: Bahnhöfe, deren
  Netzknoten über 100 m neben den Gleisen liegt (z. B. Bern, Basel SBB); dort fahren die Züge auf der Netzlinie.
- Tageslicht nach Sonnenstand (live: jetzt, Replay: Uhrzeit des Tages) mit Dämmerung und Nachtlook, Fenster leuchten nachts.
- «Mitfahren» ist eine Führerstandskamera: Augenhöhe auf der Zugspitze, Blick entlang der Strecke.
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
pip install -r server/requirements.txt
# Fahrplan von opentransportdata.swiss ("Timetable 2026 (GTFS)") entpacken, dann:
python3 pipeline/build_data.py --gtfs /pfad/zum/entpackten/gtfs
npm run build
export OEV_API_KEY=...        # Token für GTFS-RT von api-manager.opentransportdata.swiss
export OEV_SA_KEY=...         # Token für GTFS-SA (optional): Störungen an Haltestellen, Fahrten und Linien; geplante Meldungen der nächsten 7 Tage
export OEV_FORMATION_KEY=...  # Token für den Train Formation Service (optional): Wagenreihung, Gleise, echte Zuglänge
python3 server/live.py        # http://localhost:8787, schaltet automatisch auf Live
```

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
| Basiskarte, Luftbild | swisstopo Vector Tiles, © swisstopo |
| Gelände | Mapterhorn, © Mapterhorn und Datenlieferanten |

## Nächste Etappen

2. Trams und Busse weiterer Städte; Busse auf dem Strassennetz statt Luftlinie
3. Raum-Zeit-Würfel («3D-Fahrplan») und Vergleich mehrerer Tage
4. Bahnhofsansicht mit Anschlüssen, Disponenten-Spiel
