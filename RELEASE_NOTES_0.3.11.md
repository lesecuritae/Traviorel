# Traviorel 0.3.11

## Deutsch

- Die MCP-Verbindungssuche und die historische Auskunft nennen den Betreiber, etwa die Ostdeutsche Eisenbahn. Die Datenquelle bleibt separat verfügbar.
- Verspätungsstatistiken bevorzugen die jüngsten drei archivierten Monate. Unter 30 Beobachtungen nutzt Traviorel vorhandene ältere Daten für denselben Zug und Halt. Die Ausgabe weist einen erweiterten Zeitraum aus.
- Die Zahl der aufbewahrten Monate lässt sich über `DELAY_INDEX_MONTHS` in Docker Compose einstellen.

## English

- MCP journey searches and delay history show the train operator when timetable data identifies one. The data source remains available separately.
- Delay statistics prefer the three latest archived months. Below 30 observations, Traviorel includes older data for the same train and station when available and labels the expanded period.
- Docker Compose exposes archive retention via `DELAY_INDEX_MONTHS`.
