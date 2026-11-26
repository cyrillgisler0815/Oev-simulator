# ÖV-Simulator Schweiz

3D-Visualisierung des Schweizer Zugverkehrs und des Berner Tram- und Busnetzes mit echten Verspätungsdaten, direkt im Browser.

- Alle Züge eines Betriebstages fahren auf dem echten Gleisverlauf über eine 3D-Karte mit Gelände.
- Farbe = gemessene Verspätung (Ist-Daten von opentransportdata.swiss).
- Zug anklicken: Halte mit Soll-Zeit und Verspätung, «Verfolgen» und «Mitfahren» (Kamera fährt mit).
- «Geisterzug»: gestrichelte Linie zur Position, an der der Zug laut Fahrplan wäre.
- Region Bern: Trams (auf den echten Gleisen) und Busse (Luftlinie zwischen den Haltestellen) von Bernmobil, RBS und PostAuto.
- Fahrzeugtyp mit Foto: für SBB-Züge aus der Jahresformation, sonst ein Symbolbild des Betreibers.
- Filter Züge / Tram / Bus, Sprung Schweiz ↔ Bern.
- Zeitleiste mit Tagesverlauf der Verspätungen; Wiedergabe von 1× bis 300×.

## Starten

```bash
npm install
npm run dev        # Entwicklungsserver
npm run build      # Produktions-Build nach dist/
```

URL-Parameter: `?t=07:40` (Startzeit), `?speed=60`, `?day=2026-11-25`.

## Daten aktualisieren

```bash
npm run data       # lädt Schienennetz und Ist-Daten des letzten Tages, schreibt public/data/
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
| Basiskarte, Luftbild | swisstopo Vector Tiles, © swisstopo |
| Gelände | Mapterhorn, © Mapterhorn und Datenlieferanten |

## Nächste Etappen

1. Live-Betrieb mit GTFS-RT (braucht einen kostenlosen API-Schlüssel von opentransportdata.swiss und einen kleinen Proxy)
2. Trams und Busse weiterer Städte; Busse auf dem Strassennetz statt Luftlinie
3. Raum-Zeit-Würfel («3D-Fahrplan») und Vergleich mehrerer Tage
4. Bahnhofsansicht mit Anschlüssen, Disponenten-Spiel
