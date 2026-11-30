import asyncio
from datetime import datetime, timedelta

import pytest

from reisevergleich import mcp_server
from reisevergleich.config import TZ
from reisevergleich.db import compact_route


@pytest.mark.parametrize("variant", ["trip-id", "number", "different-train", "different-time", "unverified-stop", "unavailable"])
def test_live_delays_checks_cancelled_board_when_route_disappears(monkeypatch, variant):
    day = datetime.now(TZ).date() + timedelta(days=1)
    departure = datetime.combine(day, datetime.strptime("09:00", "%H:%M").time(), TZ)
    route = compact_route({
        "provider": "Deutsche Bahn", "origin": "Start", "destination": "Ziel",
        "departure": departure.isoformat(), "legs": [{
            "line": "RE 1", "origin": {"id": "8010101", "name": "Start"},
            "destination": {"id": "8010102", "name": "Ziel"}, "departure": departure.isoformat(),
            "train_number": "12345", "trip_id": "real-trip", "mode": "train",
        }],
    })

    async def search(request):
        assert variant not in {"trip-id", "number"}, "a confirmed cancellation needs no further route search"
        assert request.refresh_cache
        return {"connections": []}

    async def departures(payload):
        assert payload["station"] == "Start"
        assert payload["station_id"] == "8010101"
        assert datetime.fromisoformat(payload["when"]) == departure - timedelta(minutes=5)
        if variant == "unavailable":
            raise TimeoutError
        return {"cancelled_departures": [{
            "line": "RE 1", "cancelled": True, "station_match_verified": variant != "unverified-stop",
            "trip_id": "real-trip" if variant in {"trip-id", "different-time", "unverified-stop"} else "other-trip",
            "train_number": "12345" if variant == "number" else "99999",
            "planned_departure": (departure + timedelta(minutes=30 if variant == "different-time" else 0)).isoformat(),
        }]}

    monkeypatch.setattr(mcp_server, "search", search)
    monkeypatch.setattr(mcp_server, "db_departures", departures)
    [ref] = mcp_server._remember([route])
    result = asyncio.run(mcp_server.live_delays(ref))
    rows = result.structured_content["legs"]
    if variant in {"trip-id", "number"}:
        assert rows == [{
            "line": "RE 1", "departure": departure.isoformat(timespec="minutes"), "origin": "Start", "cancelled": True,
            "cancellation_scope": "boarding_stop", "source": "db_departures",
        }]
        assert "Halt fällt aus" in result.content[0].text
    else:
        assert rows == []
        assert "Ein Ausfall ist nicht bestätigt" in result.content[0].text


@pytest.mark.parametrize("days", [0, 1])
def test_search_rechecks_today_and_exposes_confirmed_cancellations(monkeypatch, days):
    now = datetime.now(TZ)
    monkeypatch.setattr(mcp_server, "_server_now", lambda: now)

    async def search(request):
        assert request.refresh_cache is (days == 0)
        return {"connections": [{"legs": [{"line": "RE 1", "cancelled": True}]}]}

    async def context(_):
        return [{"travel_warnings": {"status": "empty", "warnings": []}, "mobile_coverage": {"status": "unavailable"}}]

    monkeypatch.setattr(mcp_server, "search", search)
    monkeypatch.setattr(mcp_server, "_ground_route_context", context)
    result = asyncio.run(mcp_server.search_ground("Start", "Ziel", date=(now.date() + timedelta(days=days)).isoformat()))
    assert result.structured_content["connections"][0]["cancelled"] is True
    assert "ein Zug fällt aus" in result.content[0].text
