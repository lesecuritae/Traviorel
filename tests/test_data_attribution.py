import asyncio
import json
import sqlite3
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

from reisevergleich import gtfs_flix, mcp_server
from reisevergleich.attribution import FLIX_TERMS, FLIX_TRANSITOUS_FEED, ODBL, flix_schedule_source

ORIGINAL = "https://gtfs.gis.flix.tech/gtfs_generic_eu.zip"


def test_only_verified_feeds_get_odbl_label():
    assert flix_schedule_source(FLIX_TRANSITOUS_FEED)["processed_by"] == "Transitous"
    assert flix_schedule_source(ORIGINAL)["license_url"] == ODBL
    assert "processed_by" not in flix_schedule_source(ORIGINAL)
    for url in (None, {}, "https://example.org/feed?secret=private", FLIX_TRANSITOUS_FEED + "?format=zip"):
        source = flix_schedule_source(url)
        assert "license" not in source
        assert "private" not in repr(source)


def test_refresh_validators_follow_sqlite_snapshot_instead_of_stale_sidecar(monkeypatch, tmp_path):
    monkeypatch.setattr(gtfs_flix, "FLIX_GTFS_DIR", str(tmp_path))
    monkeypatch.setattr(gtfs_flix, "FLIX_GTFS_URL", ORIGINAL)
    monkeypatch.setattr(gtfs_flix, "_refresh_retry_at", 0)
    monkeypatch.setattr(gtfs_flix, "_refresh_failures", 0)
    database = tmp_path / "flix.sqlite3"
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
        db.executemany("INSERT INTO meta VALUES (?,?)", [
            ("schema_version", json.dumps(gtfs_flix.GTFS_SCHEMA_VERSION)),
            ("url", json.dumps(FLIX_TRANSITOUS_FEED)),
            ("etag", json.dumps("transitous-etag")),
        ])
    (tmp_path / "feed.json").write_text(json.dumps({"url": ORIGINAL, "etag": "old-original"}))
    calls = []

    def download(_, headers):
        calls.append(headers)
        return SimpleNamespace(status_code=200, headers={"etag": "new-original"})

    def build(_, path, metadata):
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
            metadata["schema_version"] = gtfs_flix.GTFS_SCHEMA_VERSION
            db.executemany("INSERT INTO meta VALUES (?,?)", [(k, json.dumps(v)) for k, v in metadata.items()])

    monkeypatch.setattr(gtfs_flix, "_download_feed", download)
    monkeypatch.setattr(gtfs_flix, "_build_database", build)
    gtfs_flix._refresh_sync(force=True)
    gtfs_flix._refresh_sync(force=True)
    assert calls == [{}, {"If-None-Match": "new-original"}]


def test_mcp_license_tracks_selected_route_and_not_live_price(monkeypatch):
    static = {
        "provider": "FlixBus", "data_source": flix_schedule_source(ORIGINAL),
        "price": 13.50, "currency": "EUR", "price_source": "flix-via-trvl",
    }
    live = {
        "provider": "FlixBus", "price": 15, "currency": "EUR", "price_source": "flix-api",
        "data_source": {"id": "flix-live", "kind": "live_offers", "label": "Flix-Suchdienst"},
    }
    selected = [static, live]

    async def search(_):
        return {"connections": selected}

    monkeypatch.setattr(mcp_server, "search", search)
    monkeypatch.setenv("SERVICE_NOTICES_ENABLED", "0")

    def call():
        return asyncio.run(mcp_server.search_ground("Berlin", "Hamburg", date=(date.today() + timedelta(days=2)).isoformat()))

    result = call()
    assert result.structured_content["connections"][0]["data_source"]["terms_url"] == FLIX_TERMS
    assert result.structured_content["connections"][0]["price_source"] == "flix-via-trvl"
    assert ODBL in result.content[0].text
    assert "Ticketpreis" in result.content[0].text
    selected[:] = [live]
    result = call()
    assert ODBL not in result.content[0].text
    assert result.structured_content["connections"][0]["data_source"]["kind"] == "live_offers"


def test_bundled_mit_license_matches_root():
    root = Path(__file__).resolve().parents[1]
    assert (root / "LICENSE").read_bytes() == (root / "tool" / "LICENSE.traviorel").read_bytes()
