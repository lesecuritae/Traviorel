# Traviorel 0.3.9

## Deutsch

- Traviorel aktualisiert den Verspätungsindex im Hintergrund. Falls der direkte Archivzugriff scheitert, lädt es das Monatsarchiv per Streaming und bereitet es lokal auf.
- Der Detailimport wertet Ankunfts- und Abfahrtsausfälle getrennt aus. Alte Monatsdateien bleiben lesbar.
- Die historische Auskunft berücksichtigt Nah- und Fernverkehr verschiedener Betreiber. Die Archivdaten werden über Zugnummer, Kennung und Halt zugeordnet. Ersatzbusse und Straßenbahnen werden aus dem Bahnindex herausgehalten.
- Der MCP nennt für jeden ausgewerteten Zug und Halt den Zeitraum, die Stichprobe, die Pünktlichkeit und den Ausfallanteil.

## English

- Traviorel refreshes the delay index in the background. If direct archive access fails, it streams the monthly archive and processes it locally.
- The detail import keeps arrival and departure cancellations separate and still reads older monthly files.
- Delay history covers regional and long-distance services from multiple operators, matched by train number, category and station. Replacement buses and tram records are excluded from the rail index.
- MCP responses include the period, sample size, punctuality and cancellation rate for each train at the queried station.
