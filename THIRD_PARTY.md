# Drittanbieter

## Bundesnetzagentur Mobilfunk-Monitoring

Traviorel verwendet den ausdrücklich weiterverarbeitbaren CSV-Datensatz `202601_MobilfunkMonitoring.csv` (Datenstand Dezember 2025), nicht die anbieterspezifischen Web-Kacheln. Daraus wird intern ein kompakter 100-m-Rasterindex abgeleitet. Die Daten beschreiben prognostizierte Outdoor-Versorgung und nennen je Technologie die Zahl versorgender Netze, aber keine lokale Betreiberidentität. Diese Werte werden deshalb nicht einzelnen Betreibern zugeschrieben.

- Datensatz: https://data.bundesnetzagentur.de/Bundesnetzagentur/GIGA/DE/MobilfunkMonitoring/2512/202601_MobilfunkMonitoring.zip
- Lizenz: Datenlizenz Deutschland – Namensnennung – Version 2.0
- Quellenvermerk: © Bundesnetzagentur; Rasterbasis © GeoBasis-DE / BKG (2025)
- Methodik: https://gigabitgrundbuch.bund.de/GIGA/DE/MobilfunkMonitoring/start.html
- Rechtliche Hinweise: https://gigabitgrundbuch.bund.de/GIGA/DE/Impressum/start.html
- Datenursprung: Netzbetreiberangaben mit Plausibilitätsprüfung durch die Bundesnetzagentur

## OpenCellID

Optionale betreiberbezogene Streckenauswertungen verwenden OpenCellID-Zellstandorte. Traviorel ordnet ausschließlich bekannte deutsche MCC/MNC-Kombinationen den öffentlichen Netzen zu und zeigt bei unzureichender räumlicher Evidenz keine Werte. Eine lokale OpenCellID-CSV kann über `OPENCELLID_CSV_PATH`, der zugangsbeschränkte Bereichsdienst über `OPENCELLID_API_KEY` konfiguriert werden. API-Nutzung und Downloads unterliegen den OpenCellID-Zugangsbedingungen.

- Projekt und API: https://opencellid.org/
- Datenformat: https://wiki.opencellid.org/wiki/Database_format
- Lizenz des Datenbankdownloads: Creative Commons Attribution-ShareAlike 4.0 International
- Betreiberzuordnung: MCC/MNC-Zuteilungsliste der Bundesnetzagentur, Stand 24.02.2026

Traviorel lädt die beiden großen Transportbibliotheken beim Container-Build aus ihren jeweiligen Upstream-Repositories. Die folgenden Lizenzbedingungen gelten unabhängig von der Traviorel-Projektlizenz.

## trvl

- Projekt: [MikkoParkkola/trvl](https://github.com/MikkoParkkola/trvl)
- Build-Pin: Tag `v1.28.5`, geprüfter Upstream-Commit `79d8ad49a3bf9bee1ad75890bc15a89feba9ebca`
- Lizenz: **PolyForm Noncommercial License 1.0.0** (<https://polyformproject.org/licenses/noncommercial/1.0.0/>)
- Required Notice: `Copyright (c) 2026 Mikko Parkkola (https://github.com/MikkoParkkola/trvl)`
- Die Lizenz erlaubt nur die dort definierten nichtkommerziellen Zwecke. Für kommerzielle Nutzung ist eine separate Lizenz des trvl-Rechteinhabers erforderlich.
- Die Originallizenz wird beim Container-Build nach `/usr/share/licenses/trvl/LICENSE` kopiert.
- trvl ist optional. Das Image `traviorel-app-lite` (Build mit `WITH_TRVL=0`) enthält weder trvl noch dessen Airport-Tabelle; dort gilt diese Lizenz nicht. Es läuft mit `TRVL_ENABLED=0` über die eigenen Direktwege.

## db-vendo-client

- Projekt: [public-transport/db-vendo-client](https://github.com/public-transport/db-vendo-client)
- Build-Pin: Commit `c228bffaa2796b814f1884237262c16d90f7df96`
- Lizenz: **ISC License**
- Die Originallizenz wird beim Container-Build nach `/usr/share/licenses/db-vendo-client/LICENSE.md` kopiert.

## Historische Deutsche-Bahn-Daten

Traviorel verwendet optional das Hugging-Face-Dataset
[`piebro/deutsche-bahn-data`](https://huggingface.co/datasets/piebro/deutsche-bahn-data).
Die Daten basieren auf der offiziellen DB-Timetables-API und stehen laut Dataset-Angabe
unter [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/).

Quelle und Bearbeitung: `piebro/deutsche-bahn-data`; Traviorel filtert die monatlichen
Parquet-Dateien auf benötigte Zugläufe und berechnet daraus eigene aggregierte
Verspätungs- und Zuverlässigkeitswerte. Traviorel übernimmt keinen Quellcode des
Dataset-Repositories.

## Europäische Fahrplandaten von FlixBus und FlixTrain

Traviorel importiert die europäischen Sollfahrpläne von FlixBus und FlixTrain im GTFS-Format in eine separate lokale SQLite-Datenbank. Standardmäßig wird der von Transitous aufbereitete Feed verwendet; der Originalfeed ist ebenfalls verfügbar. Live-Ticketpreise aus der Flix-Such-API sind davon getrennt.

- Datenquelle: FlixBus / FlixTrain (FlixMobility Tech GmbH; Veröffentlichung über Flixbus France).
- Originaldatensatz: https://transport.data.gouv.fr/datasets/flixbus-horaires-theoriques-du-reseau-europeen-1
- Originalfeed: https://gtfs.gis.flix.tech/gtfs_generic_eu.zip
- Standardfeed: https://api.transitous.org/gtfs/eu_flixbus.gtfs.zip
- Aufbereitung und weitere Quellen: https://transitous.org/sources/
- Lizenz des europäischen Originaldatensatzes: [Open Database License 1.0 (ODbL-1.0)](https://opendatacommons.org/licenses/odbl/1-0/) mit [besonderen Nutzungsbedingungen des französischen National Access Point](https://doc.transport.data.gouv.fr/le-point-d-acces-national/cadre-juridique/conditions-dutilisation-des-donnees/licence-odbl).

Die ODbL erlaubt auch kommerzielle Datennutzung unter ihren Bedingungen. Quellen- und Lizenzhinweise müssen erhalten bleiben. Soweit bei öffentlicher Nutzung eine Weitergabe abgeleiteter Datenbanken oder ihrer Änderungen nach ODbL §§ 4.4 und 4.6 erforderlich ist, muss diese online kostenlos unter den einschlägigen Lizenzbedingungen erfolgen; die besonderen Nutzungsbedingungen sehen für entsprechende Änderungen eine Veröffentlichung im ursprünglichen Datenformat auf transport.data.gouv.fr vor. Die MIT-Lizenz des Traviorel-Quellcodes bleibt davon unberührt. Für abweichende Feeds (Konfiguration über `FLIX_GTFS_URL`), Echtzeit- und Preisdaten sowie den Betrieb gegen die öffentliche Transitous-Infrastruktur sind die jeweils geltenden Bedingungen gesondert zu prüfen.

## Weitere verwendete Projekte und Dienste

[Transitous](https://github.com/public-transport/transitous) wird als externe Routingquelle für öffentlichen Verkehr und Transfers verwendet. [BetterBahn](https://github.com/BetterBahn/betterbahn) wird in der README als ursprüngliche Motivation für das integrierte Split-Ticketing genannt; Traviorel übernimmt keinen BetterBahn-Code.

**Delay** gab die Anregung, historische Verspätungsdaten bei der Bewertung konkreter
Verbindungen einzubeziehen. Delay ist keine Datenquelle oder Abhängigkeit von Traviorel.
Die historischen Daten stammen aus `piebro/deutsche-bahn-data`; Filterung, Berechnung und
lokaler Zug-/Monatscache sind eine eigenständige Traviorel-Implementierung.

## Direkte Python-Abhängigkeiten

Die direkt in `tool/requirements.txt` deklarierten Python-Pakete behalten ihre jeweiligen Upstream-Lizenzen. Dazu gehören FastAPI, HTTPX, Pydantic, Uvicorn, `curl_cffi` und DuckDB. Die tatsächlich installierten Versionen ergeben sich aus den dort definierten Versionsgrenzen; `curl_cffi` ist auf `0.17.0` gepinnt.

Diese Datei ist eine Übersicht und ersetzt keine Originallizenz. Beim Verteilen gebauter Images müssen die darin enthaltenen Drittanbieter-Lizenzdateien und Hinweise erhalten bleiben.
