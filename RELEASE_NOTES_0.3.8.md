# Traviorel 0.3.8

## Deutsch

- Die MCP-Verbindungssuche zeigt bei vorhandenem Deutschlandticket für als abgedeckt erkannte Fahrten **0,00 € Zusatzkosten** und sortiert danach. Der reguläre Einzelpreis bleibt in der strukturierten Antwort separat verfügbar.
- Die MCP-Werkzeugbeschreibung unterscheidet die Ticketangabe für Verbindungssuchen vom Verkehrsmittelfilter für Abfahrten.
- Das Docker-Image enthält trvl 1.28.5 mit deaktivierter Telemetrie und deaktivierter automatischer Update-Prüfung.

## English

- MCP ground searches now show and sort by **€0.00 additional cost** for journeys matched to Deutschlandticket coverage when the traveller already has the pass. The regular fare remains available separately in the structured response.
- MCP tool instructions distinguish the pass option for journey searches from the local-transport filter for departures.
- The Docker image embeds trvl 1.28.5 with telemetry and automatic update checks disabled.
