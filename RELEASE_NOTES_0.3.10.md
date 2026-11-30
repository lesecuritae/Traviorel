# Traviorel 0.3.10

## Deutsch

Beim Import großer Verspätungsarchive kann DuckDB jetzt in ein beschreibbares, auf 2 GB begrenztes Verzeichnis auslagern. Das Verzeichnis wird nach dem Import entfernt. Der Import funktioniert auch bei einem schreibgeschützten App-Verzeichnis.

## English

DuckDB can now spill large delay archive imports into a writable temporary directory capped at 2 GB. The directory is removed after use. Imports work when the app directory is read-only.
