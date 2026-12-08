"""Public provenance for the source that actually supplied a result."""

FLIX_DATASET = "https://transport.data.gouv.fr/datasets/flixbus-horaires-theoriques-du-reseau-europeen-1"
FLIX_TRANSITOUS_FEED = "https://api.transitous.org/gtfs/eu_flixbus.gtfs.zip"
FLIX_ORIGINAL_FEEDS = {
    "https://gtfs.gis.flix.tech/gtfs_generic_eu.zip",
    "http://gtfs.gis.flix.tech/gtfs_generic_eu.zip",
}
ODBL = "https://opendatacommons.org/licenses/odbl/1-0/"
FLIX_TERMS = "https://doc.transport.data.gouv.fr/le-point-d-acces-national/cadre-juridique/conditions-dutilisation-des-donnees/licence-odbl"
TRANSITOUS_SOURCES = "https://transitous.org/sources/"
OSM_COPYRIGHT = "https://www.openstreetmap.org/copyright"
PRICE_SOURCES = {"flix-api": "Flix-Suchdienst", "flix-via-trvl": "Flix-Suche über trvl"}


DB_HISTORY_SOURCE = {
    "label": "Verspätungsdaten der Deutschen Bahn (piebro), zu historischen Kennzahlen ausgewertet",
    "dataset_url": "https://huggingface.co/datasets/piebro/deutsche-bahn-data",
    "license": "CC BY 4.0",
    "license_url": "https://creativecommons.org/licenses/by/4.0/",
}


def flix_schedule_source(url: object) -> dict[str, str]:
    if not isinstance(url, str) or (url != FLIX_TRANSITOUS_FEED and url not in FLIX_ORIGINAL_FEEDS):
        return {
            "id": "flix-gtfs-custom", "kind": "static_schedule",
            "label": "Konfigurierter Flix-GTFS-Feed",
            "license_status": "Lizenz des verwendeten Feeds gesondert prüfen",
        }
    source = {
        "id": "flix-eu-gtfs", "kind": "static_schedule", "label": "FlixBus / FlixTrain (Flixbus France)",
        "dataset_url": FLIX_DATASET, "license": "ODbL 1.0", "license_url": ODBL, "terms_url": FLIX_TERMS,
    }
    if url == FLIX_TRANSITOUS_FEED:
        source["processed_by"] = "Transitous"
        source["processor_url"] = TRANSITOUS_SOURCES
    return source


def source_line(source: dict[str, str]) -> str:
    fields = [source["label"]]
    if source.get("processed_by"):
        fields.append(f"aufbereitet über {source['processed_by']}")
    if source.get("license"):
        fields.append(str(source["license"]))
    if source.get("license_status"):
        fields.append(str(source["license_status"]))
    fields.extend(source[key] for key in ("dataset_url", "processor_url", "license_url", "terms_url") if source.get(key))
    if source.get("osm_url"):
        fields.append(f"© OpenStreetMap-Mitwirkende {source['osm_url']}")
    return " · ".join(fields)
