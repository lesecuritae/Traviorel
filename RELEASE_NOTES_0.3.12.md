# Traviorel 0.3.12

## Deutsch

- Die MCP-Routensuche zeigt amtliche Warnungen und eine Mobilfunkübersicht direkt für jede Verbindung. Meldungen von NINA, MoWaS und KATWARN bleiben standardmäßig fünf Minuten im Cache. Mobilfunkanalysen werden pro Strecke bis zu sieben Tage wiederverwendet.
- Fahrten für heute fragt die MCP-Routensuche frisch ab. Die Live-Auskunft nutzt DB-Abfahrtstafeln, um einen gemeldeten Haltausfall eindeutig dem Zug und Einstieg zuzuordnen, auch wenn die Verbindung aus der Suche verschwunden ist.
- Der SQLite-Cache lässt sich jetzt auch bei mehreren gleichzeitigen Erstzugriffen zuverlässig öffnen.

## English

- MCP route search includes official warnings and a mobile coverage summary per connection. Alerts from NINA, MoWaS and KATWARN are cached for five minutes by default. Coverage analyses are reused for the same route for up to seven days.
- MCP searches fetch fresh data for same-day trips. The live lookup uses DB departure boards to confirm reported cancellations for the exact train and boarding stop, even when the trip disappears from route search.
- The SQLite cache now initializes reliably under concurrent first access.
