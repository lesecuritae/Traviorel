import asyncio
from pathlib import Path

import duckdb
import pytest

from reisevergleich import delay_index, history, history_cache, mcp_server


@pytest.mark.parametrize("legacy", [False, True])
def test_archive_detail_and_index_support_both_archive_schemas(tmp_path, monkeypatch, legacy):
    monkeypatch.setenv("DELAY_INDEX_DB", str(tmp_path / "index.sqlite3"))
    archive = tmp_path / "archive.parquet"
    detail = tmp_path / "detail.parquet"
    flag_names = ["is_canceled"] if legacy else ["arrival_is_canceled", "departure_is_canceled"]
    columns = [
        name for name in history_cache.DETAIL_COLUMNS if name not in {"arrival_is_canceled", "departure_is_canceled"}
    ] + flag_names
    with duckdb.connect() as con:
        con.execute("CREATE TABLE archive (" + ",".join(
            f'{name} {"TIMESTAMP" if name.endswith("_time") else "INTEGER" if name == "train_line_station_num" else "BOOLEAN" if name in flag_names else "VARCHAR"}'
            for name in columns
        ) + ")")
        for pos, eva in enumerate(("8003200", "8006226"), 1):
            row = {
                "id": f"123-2610301003-{pos}", "train_type": "NX", "train_number": "26714",
                "eva": eva, "train_line_station_num": pos, "line_number": "RE11",
                "arrival_planned_time": "2026-10-30 11:00:00",
                "arrival_change_time": "2026-10-30 11:02:00" if pos == 1 else None,
                "departure_planned_time": "2026-10-30 10:03:00",
                "departure_change_time": "2026-10-30 10:06:00",
            }
            # Arrival at the origin and departure at the destination cannot cancel this leg.
            row.update({"is_canceled": pos == 2} if legacy else {
                "arrival_is_canceled": True, "departure_is_canceled": pos == 2,
            })
            con.execute(f"INSERT INTO archive VALUES ({','.join('?' for _ in columns)})", [row.get(k) for k in columns])
        if not legacy:
            con.execute("UPDATE archive SET arrival_is_canceled=false, arrival_change_time=arrival_planned_time WHERE eva='8006226'")
            con.execute("""
                INSERT INTO archive SELECT * REPLACE (
                    '124-2610301003-2' AS id, true AS arrival_is_canceled, NULL::TIMESTAMP AS arrival_change_time
                ) FROM archive WHERE eva='8006226'
            """)
        con.execute("COPY archive TO ? (FORMAT PARQUET)", [str(archive)])

    count = history_cache._copy_filtered(str(archive), detail, history_cache.DetailSpec("NX", "26714", 2026, 10))
    assert history_cache.valid_parquet(detail) == (True, count)
    samples = history.build_relation_samples(history.query_local_history([detail]), "8003200", "8006226")
    assert len(samples) == 1 and samples[0]["explicit_cancellation"] is legacy
    assert history._leg_identity({
        "train_type": "NX", "line": "RE11", "train_number": "26714",
        "origin_id": "8003200", "destination_id": "8006226",
    }) == ("NX", "26714", "8003200", "8006226")

    monkeypatch.setattr(delay_index, "SOURCE_TEMPLATE", str(archive))
    assert delay_index.build_month("2026-10") == 2
    stats = asyncio.run(delay_index.arrival_stats("NX", "26714", "8006226"))
    assert stats["events"] == (1 if legacy else 2)
    assert stats["cancelled_percent"] == (100.0 if legacy else 50.0)


def test_operator_rail_lines_are_indexed_without_bus_or_tram(tmp_path, monkeypatch):
    monkeypatch.setenv("DELAY_INDEX_DB", str(tmp_path / "index.sqlite3"))
    archive = tmp_path / "archive.parquet"
    with duckdb.connect() as con:
        con.execute("""
            COPY (SELECT kind AS train_type, number AS train_number, line AS line_number,
                '8003200' AS eva, TIMESTAMP '2026-10-01 10:00' AS arrival_planned_time,
                TIMESTAMP '2026-10-01 10:03' AS arrival_change_time, false AS arrival_is_canceled
                FROM (VALUES ('HLB','1','RB 45'), ('ag','2','RE1'), ('stb','3','STB'),
                    ('STB','4','RB 41'), ('Bus','5','RE1'), ('SBH','6','SEV'),
                    ('ICE','7',NULL), ('AKN','8','A 2')) AS v(kind, number, line))
            TO ? (FORMAT PARQUET)
        """, [str(archive)])
    monkeypatch.setattr(delay_index, "SOURCE_TEMPLATE", str(archive))
    monkeypatch.setattr(delay_index, "wanted_months", lambda: ["2026-10"])
    connect = duckdb.connect
    spill_dirs = []

    def track_spill(*args, **kwargs):
        config = kwargs["config"]
        directory = Path(config["temp_directory"])
        assert directory.is_dir() and config["max_temp_directory_size"] == "2GB"
        spill_dirs.append(directory)
        return connect(*args, **kwargs)

    monkeypatch.setattr(duckdb, "connect", track_spill)
    assert delay_index.build_month("2026-10") == 5
    assert len(spill_dirs) == 1 and not spill_dirs[0].exists()
    for code, number in (("HLB", "1"), ("AG", "2"), ("STB", "4"), ("ICE", "7"), ("AKN", "8")):
        assert asyncio.run(delay_index.arrival_stats(code, number, "8003200"))["events"] == 1
    for code, number in (("STB", "3"), ("BUS", "5"), ("SBH", "6")):
        assert asyncio.run(delay_index.arrival_stats(code, number, "8003200")) is None
    assert history.archive_arrival_identity({
        "mode": "tram", "train_type": "STB", "train_number": "4", "destination_id": "8003200",
    }) is None
    assert history.archive_arrival_identity({
        "mode": "train", "train_type": "regional", "train_number": "4", "destination_id": "8003200",
        "line": "RB41",
    }) == ("RB", "4", "8003200")


def test_index_bounds_stream_fallback_and_cleans_up(monkeypatch):
    monkeypatch.setattr(delay_index, "SOURCE_TEMPLATE", "https://example.invalid/{month}.parquet")

    def aggregate(source):
        if source.startswith("https://"):
            raise OSError("Range request failed")
        assert Path(source).read_bytes() == b"archive"
        return [("NX", "26714")]

    paths = []
    def download(url, directory, *, max_bytes):
        assert url == "https://example.invalid/2026-10.parquet"
        assert max_bytes == delay_index.MAX_ARCHIVE_BYTES
        path = directory / "archive.parquet"
        paths.append(path)
        path.write_bytes(b"archive")
        return path

    monkeypatch.setattr(delay_index, "_aggregate_parquet", aggregate)
    monkeypatch.setattr(delay_index, "download_archive_month", download)
    assert delay_index._aggregate_month("2026-10") == [("NX", "26714")]
    assert paths and not paths[0].exists()


def test_failed_archive_preserves_previous_index_and_does_not_stop_other_months(tmp_path, monkeypatch):
    monkeypatch.setenv("DELAY_INDEX_DB", str(tmp_path / "index.sqlite3"))
    monkeypatch.setattr(delay_index, "ENABLED", True)
    monkeypatch.setattr(delay_index, "MONTHS", 2)
    monkeypatch.setattr(delay_index, "_state", {"running": True, "current": None, "done": [], "error": None})
    monkeypatch.setattr(delay_index, "_next_build", 0)
    monkeypatch.setattr(delay_index, "wanted_months", lambda: ["2026-10", "2026-09"])
    monkeypatch.setattr(delay_index, "_available_months", lambda: {"2026-10", "2026-09"})
    with delay_index._connect() as db:
        db.execute("INSERT INTO months VALUES ('2026-08', 0, 1)")

    def aggregate(month):
        if month == "2026-10":
            raise OSError("October unavailable")
        return [("NX", "26714", "8006226", 1, 0, 0.0, *[1 for _ in delay_index.THRESHOLDS])]

    monkeypatch.setattr(delay_index, "_aggregate_month", aggregate)
    delay_index._run_build()
    assert delay_index.built_months() == ["2026-09", "2026-08"]
    assert delay_index.status()["state"] == "partial"
    assert "2026-10" in delay_index.status()["error"]
    assert delay_index.request_build()["state"] == "partial"  # retry cooldown


async def test_archive_scheduler_fires_without_a_search(monkeypatch):
    loop = asyncio.get_running_loop()
    triggered = asyncio.Event()
    monkeypatch.setattr(delay_index, "INITIAL_REFRESH_DELAY", 0)
    monkeypatch.setattr(delay_index, "request_build", lambda: loop.call_soon_threadsafe(triggered.set))
    task = asyncio.create_task(delay_index.refresh_loop())
    try:
        await asyncio.wait_for(triggered.wait(), timeout=2)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def test_longer_archive_window_only_used_if_it_adds_samples(tmp_path, monkeypatch):
    monkeypatch.setenv("DELAY_INDEX_DB", str(tmp_path / "index.sqlite3"))
    monkeypatch.setattr(delay_index, "MONTHS", 6)
    markers = ",".join("?" for _ in range(7 + len(delay_index.THRESHOLDS)))
    with delay_index._connect() as db:
        for month in ("2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"):
            db.execute("INSERT INTO months VALUES (?, 0, 1)", (month,))
        for train, month, n in (
            ("73723", "2026-05", 50), ("73723", "2026-08", 30),
            ("13160", "2026-05", 28), ("13160", "2026-10", 12),
            ("123", "2026-08", 2),
            ("456", "2026-06", 33),
        ):
            db.execute(f"INSERT INTO stats VALUES ({markers})", (
                month, "OE", train, "8000001", n, 0, 0, *[n for _ in delay_index.THRESHOLDS],
            ))
    normal = delay_index._stats_query("OE", "73723", "8000001")
    assert normal["events"] == 30 and not normal["sample_window_expanded"]
    assert normal["months"] == ["2026-08", "2026-08"]
    sparse = delay_index._stats_query("OE", "13160", "8000001")
    assert sparse["events"] == 40 and sparse["sample_window_expanded"]
    assert sparse["months"] == ["2026-05", "2026-10"]
    no_extra = delay_index._stats_query("OE", "123", "8000001")
    assert no_extra["events"] == 2 and not no_extra["sample_window_expanded"]
    old_only = delay_index._stats_query("OE", "456", "8000001")
    assert old_only["events"] == 33 and old_only["sample_window_expanded"]
