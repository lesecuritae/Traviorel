import asyncio
from datetime import date, timedelta

from reisevergleich import mcp_server


def route(intermediate, *, price=10):
    return {
        "provider": "Deutsche Bahn", "price": price,
        "legs": [{"stopovers": [
            {"name": "Start", "latitude": 51, "longitude": 12},
            {"name": intermediate, "latitude": 52, "longitude": 12},
            {"name": "Ziel", "latitude": 53, "longitude": 12},
        ]}],
    }


def test_search_includes_context_per_connection_and_reuses_identical_routes(monkeypatch):
    with_warning = route("Betroffener Halt")
    clear = route("Anderer Halt", price=15)
    warning_routes, coverage_routes = [], []

    async def search(_):
        return {"connections": [clear, with_warning, {**with_warning, "price": 12}, route("Ausgeblendet", price=20)]}

    async def warnings(routes):
        [connection] = routes
        warning_routes.append(connection)
        if connection == clear:
            return {"status": "empty", "warnings": []}
        return {"status": "ok", "source": "NINA/BBK", "warnings": [{
            "id": "test-warning", "title": "Rauchentwicklung", "affected_stops": ["Betroffener Halt"],
        }]}

    async def coverage(connection):
        coverage_routes.append(connection)
        if connection == clear:
            return {"status": "ok", "scope": "germany_only",
                    "operator_networks": [{"name": "Telekom", "coverage_percent": None}],
                    "networks": [{"name": "Mindestens 1 Netz", "coverage_percent": 0}]}
        return {"status": "ok", "operator_networks": [{"name": "Telekom", "coverage_percent": 90}]}

    monkeypatch.setattr(mcp_server, "search", search)
    monkeypatch.setattr(mcp_server, "warnings_for_routes", warnings)
    monkeypatch.setattr(mcp_server, "analyze_route", coverage)
    result = asyncio.run(mcp_server.search_ground(
        "Start", "Ziel", date=(date.today() + timedelta(days=2)).isoformat(), prefer="cheapest", limit=3,
    ))

    assert warning_routes == coverage_routes == [with_warning, clear]
    first, second, third = result.structured_content["connections"]
    assert [first["price"], second["price"], third["price"]] == [10, 12, 15]
    assert first["travel_warnings"] == second["travel_warnings"]
    assert first["travel_warnings"]["warnings"][0]["affected_stops"] == ["Betroffener Halt"]
    assert third["travel_warnings"]["warnings"] == []
    assert first["mobile_coverage"]["operator_networks"][0]["coverage_percent"] == 90
    text = result.content[0].text
    assert "Rauchentwicklung (Betroffener Halt)" in text
    assert "Telekom 90 %" in text
    assert "nur deutscher Streckenabschnitt): Mindestens 1 Netz 0 %" in text


def test_route_context_failures_do_not_suppress_other_results(monkeypatch):
    slow = route("Langsam")
    fast = route("Schnell")

    async def warnings(routes):
        if routes == [slow]:
            await asyncio.Event().wait()
        return {"status": "ok", "warnings": [{"title": "Glätte"}]}

    async def coverage(connection):
        if connection == fast:
            raise OSError("unavailable")
        return {"status": "ok", "networks": [{"name": "Mindestens 1 Netz", "coverage_percent": 98}]}

    monkeypatch.setattr(mcp_server, "warnings_for_routes", warnings)
    monkeypatch.setattr(mcp_server, "analyze_route", coverage)
    monkeypatch.setattr(mcp_server, "ROUTE_CONTEXT_TIMEOUT", 0.05)
    first, second = asyncio.run(mcp_server._ground_route_context([slow, fast]))
    assert first["travel_warnings"] == {"status": "unavailable", "reason": "timeout", "warnings": []}
    assert first["mobile_coverage"]["status"] == "ok"
    assert second["travel_warnings"]["status"] == "ok"
    assert second["mobile_coverage"] == {"status": "unavailable", "reason": "lookup_failed"}


def test_route_without_coordinates_cannot_report_an_all_clear(monkeypatch):
    async def coverage(_):
        return {"status": "unavailable", "reason": "route_geometry_missing"}

    monkeypatch.setattr(mcp_server, "analyze_route", coverage)
    [context] = asyncio.run(mcp_server._ground_route_context([{"origin": "Start", "destination": "Ziel"}]))
    assert context["travel_warnings"]["reason"] == "route_geometry_missing"
    assert "Amtliche Warnungen für diese Verbindung nicht verfügbar" in mcp_server._ground_context_line(context)


def test_route_search_reuses_feeds_and_coverage_with_separate_expiry(monkeypatch, tmp_path):
    from collections import Counter
    from types import SimpleNamespace

    from reisevergleich import cache, warnings as nina
    from reisevergleich.coverage.cache import CACHE_TTL_SECONDS, get_or_analyze

    current_time = 1_900_000_000
    upstream_calls = Counter()

    async def get_json(path):
        upstream_calls[path] += 1
        return []

    async def analyze(connection):
        async def fetch():
            upstream_calls["coverage"] += 1
            return {"status": "ok", "networks": []}

        return await get_or_analyze(mcp_server.waypoint_hash(mcp_server.route_waypoints(connection)), fetch)

    monkeypatch.setenv("REISE_CACHE_DB", str(tmp_path / "cache.sqlite"))
    monkeypatch.setattr(cache, "time", SimpleNamespace(time=lambda: current_time))
    monkeypatch.setattr(nina, "SOURCES", ("katwarn", "mowas"))
    monkeypatch.setattr(nina, "_get_json", get_json)
    monkeypatch.setattr(mcp_server, "analyze_route", analyze)
    sample = [route("Zwischenhalt")]

    async def check():
        [context] = await mcp_server._ground_route_context(sample)
        assert context["travel_warnings"]["status"] == "empty"
        assert context["mobile_coverage"]["status"] == "ok"

    asyncio.run(check())
    asyncio.run(check())
    assert upstream_calls == {"katwarn/mapData.json": 1, "mowas/mapData.json": 1, "coverage": 1}

    current_time += nina.NINA_CACHE_TTL + 1
    asyncio.run(check())
    assert upstream_calls == {"katwarn/mapData.json": 2, "mowas/mapData.json": 2, "coverage": 1}

    current_time += CACHE_TTL_SECONDS
    asyncio.run(check())
    assert upstream_calls == {"katwarn/mapData.json": 3, "mowas/mapData.json": 3, "coverage": 2}
