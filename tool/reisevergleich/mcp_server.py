"""MCP-Server für Traviorel: Reisen suchen und vergleichen, Mobilfunk, Warnungen, historische Pünktlichkeit.

Der Server läuft im selben Prozess wie Traviorel und ruft dessen Bausteine direkt auf (kein Umweg über HTTP).
Traviorel bucht nichts; die Merkliste kann über MCP geändert werden. Eine Suche merkt sich ihre Verbindungen unter einer kurzen Nummer (``ref``); mit ihr
fragen ``mobile_coverage``, ``travel_warnings`` und ``delay_history`` später genau diese Verbindung ab.
"""
from __future__ import annotations

import asyncio
import os
import secrets
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.types import CallToolResult, TextContent, ToolAnnotations
from httpx import HTTPError
from pydantic import ValidationError

from . import delay_index, price_history as prices
from .attribution import DB_HISTORY_SOURCE, PRICE_SOURCES, source_line
from .config import APP_VERSION, TZ
from .coverage import analyze_route
from .coverage.cache import waypoint_hash
from .coverage.mapper import route_waypoints
from .models import DepartureRequest, HotelRequest, PriceCalendarRequest, StationSelection, TripRequest
from .ground_transport import GroundTransportMode
from .history import archive_arrival_identity
from .db import db_departures
from .service import price_calendar, search
from .provider_cache import hotel_search as search_hotel_provider
from .station_catalog import nearby_modal_options, search_stations, unique_station_alias
from .location_resolver import location_key
from .service_notices import collect_service_notices, render_notice_lines, board_notices
from .warnings import warnings_for_routes

INSTRUCTIONS = (
    "Reisevergleich für Reisen aus Deutschland: Bahn (Deutsche Bahn, Deutschlandticket), Flix, Nahverkehr, Flüge, "
    "Hotels und Transfers. search_hotels sucht Hotels ohne unnötige Flugplanung. search_ground vergleicht Bodenverbindungen, plan_flight_trip plant eine Flugreise mit "
    "Anreise, Hotel und Gesamtkosten, price_calendar zeigt den günstigsten Tag. search_ground liefert je Verbindung "
    "aktuelle amtliche Warnungen und eine Mobilfunkübersicht. mobile_coverage, travel_warnings und delay_history "
    "liefern mit der ref bei Bedarf Details oder einen Einzelabruf. Traviorel bucht nichts; Preise "
    "sind Richtwerte und müssen beim Anbieter bestätigt werden. "
    "Bei Verbindungen bezeichnet provider die Datenquelle. Nenne als Betreiber die Werte aus operators, sofern vorhanden. "
    "current_time liefert aktuelles Datum und Uhrzeit vom Server. Für heute kann date='heute' gesetzt werden. "
    "Für 'in einer Stunde' departure_in_minutes=60 verwenden und date/departure_after weglassen; "
    "der Server berechnet Datum und Uhrzeit. Bei search_ground mit unsicheren Haltestellen find_station nutzen und deren "
    "selection unverändert als origin_station/destination_station mit dem gefundenen Namen übernehmen. "
    "Benachbarte Bahnhöfe, Straßenbahn- und Bushaltestellen nicht durch ähnlich klingende Namen ersetzen."
    " next_departures liefert die nächsten Abfahrten ohne Ziel in allen Richtungen; destination ist ein optionaler "
    "Fahrtverlaufsfilter für beliebige Start-/Zielorte. Für Bus transport_mode='bus', für reine S-Bahn 'suburban', "
    "für Nahverkehrszüge S/RB/RE 'local_train' verwenden. Bei next_departures filtert deutschlandticket_only=true "
    "nach Nahverkehrsarten. Bei search_ground mit vorhandenem Deutschlandticket deutschlandticket=true setzen, "
    "damit abgedeckte Verbindungen mit ihren Zusatzkosten angezeigt werden."
    " Ohne Verkehrsmittelvorgabe meldet next_departures bei klar benachbarten Bus-/Bahnhalten beide getrennt. "
    "Bei needs_selection nicht raten, sondern die Haltestelle klären."
)

REF_TTL_SECONDS = 3600
MAX_REFS = 400
ROUTE_CONTEXT_TIMEOUT = 36.0

mcp = MCPServer("traviorel", version=APP_VERSION, instructions=INSTRUCTIONS)
_refs: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()


# ---- Merkliste für Verbindungen ---------------------------------------------------------------


def _remember(connections: list[dict[str, Any]]) -> list[str]:
    now = time.time()
    for key in [k for k, (stamp, _) in _refs.items() if now - stamp > REF_TTL_SECONDS]:
        _refs.pop(key, None)
    tag = secrets.token_hex(2)
    while any(key.startswith(f"{tag}-") for key in _refs):  # a reused tag would hand out another search's connection
        tag = secrets.token_hex(2)
    refs = []
    for index, connection in enumerate(connections):
        ref = f"{tag}-{index + 1}"
        _refs[ref] = (now, connection)
        refs.append(ref)
    while len(_refs) > MAX_REFS:
        _refs.popitem(last=False)
    return refs


def _connection(ref: str) -> dict[str, Any]:
    entry = _refs.get(str(ref).strip())
    if entry is None or time.time() - entry[0] > REF_TTL_SECONDS:
        raise ValueError("Diese Verbindung kenne ich nicht (mehr). Bitte die Suche noch einmal ausführen und die neue ref nehmen.")
    return entry[1]


# ---- Formatierung -----------------------------------------------------------------------------


def _hm(value: Any) -> str:
    text = str(value or "")
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return (parsed.replace(tzinfo=TZ) if parsed.tzinfo is None else parsed.astimezone(TZ)).strftime("%H:%M")
    except ValueError:
        return text[11:16] if len(text) >= 16 else text


def _euro(value: Any) -> str:
    try:
        return f"{float(value):.2f}".replace(".", ",") + " €"
    except (TypeError, ValueError):
        return "Preis offen"


def _amount(value: Any, currency: str | None) -> str:
    """Wie _euro, aber nimmt eine fehlende Währung nicht stillschweigend als EUR an."""
    if currency == "EUR":
        return _euro(value)
    try:
        return f"{float(value):.2f} {currency or 'Währung unbekannt'}"
    except (TypeError, ValueError):
        return "Preis offen"


def _duration(minutes: Any) -> str:
    try:
        total = int(minutes)
    except (TypeError, ValueError):
        return ""
    return f"{total // 60} h {total % 60:02d} min" if total >= 60 else f"{total} min"


def _find_connections(result: dict[str, Any]) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []

    def walk(node: Any) -> None:
        if found:
            return
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "connections" and isinstance(value, list) and value:
                    found.extend(item for item in value if isinstance(item, dict))
                    return
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(result)
    return found


def _leg_operator(leg: dict[str, Any]) -> str | None:
    operator = leg.get("operator")
    if isinstance(operator, dict):
        operator = operator.get("name")
    if isinstance(operator, str):
        return operator.strip() or None
    return None


def _ride_operators(connection: dict[str, Any]) -> list[str | None]:
    return [
        _leg_operator(leg) for leg in connection.get("legs") or []
        if isinstance(leg, dict) and not leg.get("walking") and leg.get("mode") not in {"walking", "walk", "foot"}
    ]


def _connection_line(ref: str, connection: dict[str, Any]) -> str:
    legs = [leg for leg in connection.get("legs") or [] if isinstance(leg, dict)]
    provider = str(connection.get("provider") or "")
    names = [str(leg.get("line_name") or leg.get("line") or leg.get("train_type") or "") for leg in legs if leg.get("mode") not in {"walking", "walk"}]
    lines = ", ".join(dict.fromkeys(name for name in names if name and len(name) <= 24 and "'" not in name)) if provider in {"Deutsche Bahn", "Transitous"} else ""
    lines = lines or ("Bus" if connection.get("type") == "bus" else "Zug" if connection.get("type") == "train" else "")
    operators = _ride_operators(connection)
    known = ", ".join(dict.fromkeys(name for name in operators if name))
    operator_label = known if known and all(operators) else provider
    if known and not all(operators):
        operator_label += f" (Betreiber u. a. {known})"
    live = _live_summary(connection)
    price = _euro(connection["price"]) if connection.get("price") is not None else "Preis offen"
    if connection.get("price_semantics") == "deutschlandticket_additional_cost":
        price += " zusätzlich (voraussichtlich vom Deutschlandticket abgedeckt)"
    note = f" – {connection['price_note']}" if connection.get("price_note") and connection.get("price") is None else ""
    return (
        f"- [{ref}] {operator_label} {lines}: {_hm(connection.get('departure'))} → {_hm(connection.get('arrival'))} "
        f"({_duration(connection.get('duration_minutes'))}, {connection.get('transfers', 0)} Umstiege), {price}{note}{live}"
    )


def _with_deutschlandticket_price(connection: dict[str, Any]) -> dict[str, Any]:
    if connection.get("deutschlandticket_covered") is not True or connection.get("additional_ticket_cost") != 0.0:
        return connection
    return {
        **connection,
        "regular_price": connection.get("price"),
        "regular_currency": connection.get("currency"),
        "price": 0.0,
        "currency": "EUR",
        "price_semantics": "deutschlandticket_additional_cost",
    }


def _live_summary(connection: dict[str, Any]) -> str:
    """Kurzer Echtzeit-Zusatz für eine Zeile: „ – aktuell +7 min“ oder „ – Zug fällt aus“ (nur wenn Angaben vorliegen)."""
    legs = [leg for leg in connection.get("legs") or [] if isinstance(leg, dict)]
    if any(leg.get("cancelled") for leg in legs):
        return " – ein Zug fällt aus"
    delays = [leg["arrival_delay_minutes"] for leg in legs if isinstance(leg.get("arrival_delay_minutes"), (int, float))]
    return f" – aktuell {'+' if delays[-1] > 0 else ''}{int(delays[-1])} min am Ziel" if delays and delays[-1] != 0 else ""


def _text(text: str, structured: dict[str, Any]) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=structured)


async def _ground_route_context(connections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    # Identische Strecken können zu verschiedenen Uhrzeiten angeboten werden.
    deadline = asyncio.get_running_loop().time() + ROUTE_CONTEXT_TIMEOUT
    warning_slots = asyncio.Semaphore(2)
    coverage_slots = asyncio.Semaphore(3)

    async def load(
        slots: asyncio.Semaphore, fetch: Callable[[], Awaitable[dict[str, Any]]],
    ) -> dict[str, Any]:
        try:
            async with asyncio.timeout_at(deadline), slots:
                return await fetch()
        except TimeoutError:
            return {"status": "unavailable", "reason": "timeout"}
        except Exception:
            return {"status": "unavailable", "reason": "lookup_failed"}

    async def enrich(connection: dict[str, Any], has_coordinates: bool) -> dict[str, Any]:
        async def get_warnings() -> dict[str, Any]:
            if not has_coordinates:
                return {"status": "unavailable", "reason": "route_geometry_missing"}
            return await warnings_for_routes([connection])

        warnings, coverage = await asyncio.gather(
            load(warning_slots, get_warnings),
            load(coverage_slots, lambda: analyze_route(connection)),
        )
        return {
            "travel_warnings": {
                **{key: warnings[key] for key in ("status", "reason", "source") if key in warnings},
                "warnings": [
                    {key: warning[key] for key in ("id", "title", "severity", "issuer", "starts_at", "expires_at", "affected_stops")
                     if key in warning}
                    for warning in warnings.get("warnings", [])
                ],
            },
            "mobile_coverage": {
                **({"operator_attribution": attribution} if
                   (attribution := (coverage.get("operator_specific") or {}).get("attribution")) else {}),
                **{key: coverage[key] for key in ("status", "reason", "scope", "source") if key in coverage},
                **{
                    key: [
                        {field: network[field] for field in ("name", "coverage_percent", "data_quality") if field in network}
                        for network in coverage[key]
                    ]
                    for key in ("networks", "operator_networks") if key in coverage
                },
            },
        }

    tasks: dict[str, asyncio.Task[dict[str, Any]]] = {}
    ordered = []
    for connection in connections:
        waypoints = route_waypoints(connection)
        # Keep the warning status tied to the route geometry, including the stop names.
        key = waypoint_hash(waypoints)
        if key not in tasks:
            tasks[key] = asyncio.create_task(enrich(connection, any(point.get("latitude") is not None for point in waypoints)))
        ordered.append(tasks[key])
    return await asyncio.gather(*ordered)


def _ground_context_line(context: dict[str, Any]) -> str:
    warning_info = context["travel_warnings"]
    warnings = warning_info["warnings"]
    if warnings:
        titles = "; ".join(
            f"{warning['title']} ({', '.join(warning['affected_stops'])})" if warning.get("affected_stops") else warning["title"]
            for warning in warnings
        )
        warning_text = f"Aktuelle Warnungen: {titles}"
    elif warning_info["status"] == "empty":
        warning_text = "Keine aktuellen amtlichen Warnungen den Streckenpunkten zugeordnet"
    else:
        warning_text = "Amtliche Warnungen für diese Verbindung nicht verfügbar"

    coverage = context["mobile_coverage"]
    operators = [network for network in coverage.get("operator_networks", []) if network.get("coverage_percent") is not None]
    networks = operators or coverage.get("networks", [])
    percentages = ", ".join(
        f"{network['name']} {network['coverage_percent']} %" for network in networks
        if network.get("coverage_percent") is not None
    )
    if percentages:
        scope = "nur deutscher Streckenabschnitt" if coverage.get("scope") == "germany_only" else "Streckenstichprobe"
        coverage_text = f"Mobilfunk (4G/5G, Outdoor-Schätzung, {scope}): {percentages}"
    else:
        coverage_text = "Mobilfunkdaten für diese Verbindung nicht verfügbar"
    attribution = coverage.get("operator_attribution")
    credit = f" Quelle: {attribution['text']} · {attribution['source']} · {attribution['license_url']}" if operators and attribution else ""
    return f"  {warning_text}. {coverage_text}.{credit}"


# ---- Werkzeuge --------------------------------------------------------------------------------


def _server_now() -> datetime:
    return datetime.now(TZ)


def _clock_info(now: datetime) -> dict[str, str]:
    return {"datetime": now.isoformat(timespec="seconds"), "date": now.date().isoformat(),
            "time": now.strftime("%H:%M"), "timezone": str(TZ), "source": "server_clock"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def current_time() -> CallToolResult:
    """Aktuelles Datum und Uhrzeit des Servers in seiner konfigurierten Zeitzone; vor zeitbezogenen Abfragen verwenden."""
    info = _clock_info(_server_now())
    return _text(f"Serverzeit: {info['datetime']} ({info['timezone']}). Heute ist {info['date']}.", info)


def _search_input_error(fields: list[dict[str, str]], now: datetime) -> CallToolResult:
    info = _clock_info(now)
    message = "; ".join(f"{e['field']}: {e['message']}" for e in fields)
    return CallToolResult(is_error=True, content=[TextContent(type="text", text=(
        f"Ungültige Suchparameter. Serverzeit: {info['datetime']} ({info['timezone']}). {message}. "
        "Start und Ziel müssen verschieden sein. Für heute date='heute' verwenden; für 'in einer Stunde' "
        "departure_in_minutes=60 setzen und date/departure_after weglassen."))],
        structured_content={"error": {"code": "INVALID_ARGUMENTS", "fields": fields},
                            "current_date": info["date"], "server_time": info})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def search_ground(
    origin: str,
    destination: str,
    date: str | None = None,
    departure_after: str | None = None,
    prefer: str = "balanced",
    deutschlandticket: bool = False,
    include_flix: bool = True,
    limit: int = 8,
    departure_in_minutes: int | None = None,
    origin_station: StationSelection | None = None,
    destination_station: StationSelection | None = None,
    transport_mode: GroundTransportMode = "all",
) -> CallToolResult:
    """Bodenverbindungen mit Preisen, aktuellen amtlichen Warnungen und Mobilfunkabdeckung vergleichen.

    Args:
        origin: Start, zum Beispiel "Leipzig Hbf".
        destination: Ziel, zum Beispiel "Hamburg Hbf".
        date: Reisetag YYYY-MM-DD oder "heute"/"today"; ohne Datum gilt heute laut Serverzeit. Keine Vergangenheit.
        departure_after: Früheste Abfahrt HH:MM. Ohne Uhrzeit: heute ab jetzt, an künftigen Tagen ab 06:00.
        prefer: "balanced", "cheapest", "fastest" oder "fewest_transfers".
        deutschlandticket: Ein Deutschlandticket ist vorhanden. Bei als abgedeckt erkannten Verbindungen werden die Zusatzkosten gezeigt.
        include_flix: Flix mit einbeziehen.
        limit: Höchstens so viele Verbindungen (1 bis 20).
        departure_in_minutes: Abfahrt relativ zur aktuellen Serverzeit, z.B. 60 für "in einer Stunde" (0 bis 10080).
            Dabei date und departure_after weglassen. Mitternacht und Zeitumstellung werden serverseitig aufgelöst.
        origin_station: Exakte selection aus find_station; origin muss deren name entsprechen. Beide Stationen gemeinsam angeben.
        destination_station: Exakte selection aus find_station; destination muss deren name entsprechen. Beide Stationen gemeinsam angeben.
        transport_mode: Nur für diese Anfrage: all, bus, suburban (S-Bahn) oder local_train (S/RB/RE ohne Fernverkehr).
    """
    now = _server_now()
    explicit_date = date is not None and date.strip().casefold() not in {"heute", "today"}
    if date is None or date.strip().casefold() in {"heute", "today"}:
        date = now.date().isoformat()
    if departure_in_minutes is not None:
        if isinstance(departure_in_minutes, bool) or not isinstance(departure_in_minutes, int) or not 0 <= departure_in_minutes <= 10080:
            return _search_input_error([{"field": "departure_in_minutes", "message": "Ganze Minuten zwischen 0 und 10080 angeben"}], now)
        if departure_after is not None:
            return _search_input_error([{"field": "departure_in_minutes", "message": "Relative Minuten und feste Abfahrtszeit nicht kombinieren"}], now)
        target = (now.astimezone(timezone.utc) + timedelta(minutes=departure_in_minutes)).astimezone(TZ)
        if explicit_date and date != target.date().isoformat():
            return _search_input_error([{"field": "date", "message": "Das feste Datum widerspricht dem relativen Abfahrtszeitpunkt; date weglassen"}], now)
        if target.fold and target.utcoffset() != target.replace(fold=0).utcoffset():
            return _search_input_error([{"field": "departure_in_minutes", "message": "Der Zeitpunkt liegt in der zweiten doppelten Stunde der Zeitumstellung; die HH:MM-Schnittstelle kann diesen Zeitpunkt nicht eindeutig darstellen"}], now)
        # A relative request owns its whole timestamp, including the date at midnight.
        date, departure_after = target.date().isoformat(), target.strftime("%H:%M")
    elif departure_after is None:
        if date == now.date().isoformat() and now.fold and now.utcoffset() != now.replace(fold=0).utcoffset():
            return _search_input_error([{"field": "departure_after", "message": "Die aktuelle doppelte Stunde der Zeitumstellung ist mit HH:MM nicht eindeutig darstellbar"}], now)
        departure_after = now.strftime("%H:%M") if date == now.date().isoformat() else "06:00"
    try:
        request = TripRequest(
            travel_mode="ground", journey_type="one_way", origin=origin, destination=destination, departure_date=date,
            departure_after=departure_after, deutschlandticket=deutschlandticket, include_flixbus=include_flix, include_flixtrain=include_flix,
            include_hotel=False, include_feeder=False,
            origin_station=origin_station, destination_station=destination_station,
            transport_mode=transport_mode, refresh_cache=date == now.date().isoformat(),
            # Without these the backend always selected/cut by its own defaults and prefer/limit
            # only re-sorted and truncated whatever came back - cheaper connections the default
            # ranking had already dropped never reached this tool at all.
            feeder_preference=prefer, max_results=max(1, min(int(limit), 20)),
        )
    except ValidationError as exc:
        return _search_input_error(_validation_fields(exc, rename={"departure_date": "date"}), now)
    result = await search(request)
    connections = _find_connections(result)
    if deutschlandticket:
        connections = [_with_deutschlandticket_price(connection) for connection in connections]
    key = {"cheapest": lambda c: (c.get("price") is None, c.get("price") or 0), "fastest": lambda c: c.get("duration_minutes") or 10**6,
           "fewest_transfers": lambda c: (c.get("transfers") or 0, c.get("duration_minutes") or 10**6)}.get(prefer)
    if key:
        connections = sorted(connections, key=key)
    connections = connections[: max(1, min(int(limit), 20))]
    notice_board = {"departures": [leg for connection in connections for leg in connection.get("legs", [])]}
    when = datetime.fromisoformat(f"{date}T{departure_after}:00").replace(tzinfo=TZ)
    notice_info, route_contexts = await asyncio.gather(
        _normal_notice_info(origin, request.origin_station, when, 120, request.transport_mode, notice_board),
        _ground_route_context(connections),
    )
    if not connections:
        return _text(f"Keine Verbindungen von {origin} nach {destination} am {date} ab {departure_after} gefunden.\n" + "\n".join(render_notice_lines(notice_info)),
                     {"connections": [], **notice_info, "search": {"date": date, "departure_after": departure_after, "timezone": str(TZ)}})
    refs = _remember(connections)
    lines = [f"{len(connections)} Verbindungen {origin} → {destination} am {date} ab {departure_after} ({TZ}):"]
    for ref, connection, context in zip(refs, connections, route_contexts, strict=True):
        lines.extend((_connection_line(ref, connection), _ground_context_line(context)))
        price_source = PRICE_SOURCES.get(connection.get("price_source"))
        if price_source:
            lines.append(f"Ticketpreis ({ref}): {price_source}")
    lines.extend(render_notice_lines(notice_info))
    sources = {}
    for connection in connections:
        for key, label in (("data_source", "Quelle"), ("stop_data_source", "Haltestellendaten")):
            source = connection.get(key)
            if isinstance(source, dict) and source.get("label"):
                sources[(label, source.get("id"), source.get("processed_by"))] = source
    for (label, _, _), source in sources.items():
        lines.append(f"{label}: {source_line(source)}")
    lines.append("Mit der ref in Klammern gibt es Detailabfragen: mobile_coverage, travel_warnings, delay_history.")
    connection_fields = (
        "provider", "type", "origin", "destination", "departure", "arrival",
        "duration_minutes", "transfers", "price", "currency", "offer_url",
    )
    ticket_fields = (
        "deutschlandticket_covered", "additional_ticket_cost", "regular_price", "regular_currency", "price_semantics",
    )
    return _text("\n".join(lines), {
        **notice_info,
        "search": {"date": date, "departure_after": departure_after, "timezone": str(TZ)},
        "connections": [
            {
                "ref": ref,
                **{key: connection.get(key) for key in connection_fields},
                **{key: connection[key] for key in ("data_source", "stop_data_source", "price_source") if connection.get(key)},
                "operators": list(dict.fromkeys(name for name in _ride_operators(connection) if name)),
                "cancelled": any(leg.get("cancelled") is True for leg in connection.get("legs") or [] if isinstance(leg, dict)),
                **{key: connection[key] for key in ticket_fields if key in connection},
                **context,
            }
            for ref, connection, context in zip(refs, connections, route_contexts, strict=True)
        ],
    })


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def search_hotels(
    location: str, checkin_date: str, checkout_date: str,
    adults: int = 1, min_stars: int = 3, max_results: int = 3,
) -> CallToolResult:
    """Hotels ohne Flugplanung suchen; belegte Aufenthalts- und Nachtpreise trennen.

    Args:
        location: Hotelort mit Land/Region, falls mehrdeutig.
        checkin_date: Anreise YYYY-MM-DD; relative Daten anhand current_time bestimmen.
        checkout_date: Abreise YYYY-MM-DD, nach der Anreise.
        adults: 1 bis 12 Erwachsene.
        min_stars: Mindestens 0 bis 5 Sterne; Standard 3.
        max_results: 1 bis 10 Hoteloptionen.
    """
    now = _server_now()
    try:
        request = HotelRequest(location=location, checkin_date=checkin_date, checkout_date=checkout_date,
                               adults=adults, min_stars=min_stars, max_results=max_results)
    except ValidationError as exc:
        fields = _validation_fields(exc)
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Ungültige Hoteldaten: "
            + "; ".join(f"{e['field']}: {e['message']}" for e in fields))],
            structured_content={"error": {"code": "INVALID_ARGUMENTS", "fields": fields}, "server_time": _clock_info(now)})
    try:
        result = await search_hotel_provider(request)
    except Exception:
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Die Hotelquellen konnten nicht erfolgreich abgefragt werden.")],
                              structured_content={"error": {"code": "SOURCE_UNAVAILABLE"}, "server_time": _clock_info(now)})
    options = result.get("hotel_options") or []
    lines = [f"Hotels in {request.location}, {request.checkin_date} bis {request.checkout_date}, {request.adults} Erwachsene:"]
    for item in options:
        currency = item.get("currency") or "Währung unbekannt"
        def amount(value):
            return _euro(value) if currency == "EUR" else f"{value} {currency}"
        if item.get("verified_total_price") is not None:
            price = amount(item["verified_total_price"]) + " gesamt für den Aufenthalt"
        elif item.get("nightly_price") is not None:
            price = amount(item["nightly_price"]) + " pro Nacht; Gesamtpreis nicht bestätigt"
        else:
            price = "Gesamtpreis nicht bestätigt"
        lines.append(f"- {item.get('name') or 'Hotel ohne Namen'}: {price}")
    if not options:
        lines.append("Keine verwertbaren Hotelangebote geliefert; das belegt nicht, dass keine Hotels verfügbar sind. Anbieterstatus beachten.")
    return CallToolResult(is_error=not bool(options), content=[TextContent(type="text", text="\n".join(lines))],
                          structured_content={**result, "server_time": _clock_info(now)})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def plan_flight_trip(
    origin: str,
    destination: str,
    departure_date: str,
    nights: int = 7,
    adults: int = 1,
    hotel: bool = True,
    nonstop_only: bool = False,
    hotel_min_stars: int = 3,
) -> CallToolResult:
    """Flugreise planen: Anreise zum Flughafen, Flug, Hotel, Transfers und Gesamtkosten.

    Args:
        origin: Start, zum Beispiel "Leipzig".
        destination: Ziel, zum Beispiel "Rom".
        departure_date: Abreisetag YYYY-MM-DD.
        nights: Aufenthalt in Nächten (0 bis 60).
        adults: Anzahl Erwachsene.
        hotel: Hotel mit suchen.
        nonstop_only: Nur Direktflüge.
        hotel_min_stars: Mindestens so viele Sterne.
    """
    try:
        request = TripRequest(
            travel_mode="flight", journey_type="round_trip" if nights > 0 else "one_way", origin=origin, destination=destination,
            departure_date=departure_date, duration_value=nights, duration_unit="nights", adults=adults,
            include_hotel=hotel and nights > 0, stops="nonstop" if nonstop_only else "any", hotel_min_stars=hotel_min_stars,
        )
    except (ValidationError, TypeError) as exc:
        return _search_input_error(_validation_fields(exc), _server_now())
    result = await search(request)
    context = result.get("response_context") or {}
    route = context.get("route") or {}
    flight = context.get("flight") or {}
    lines = [f"Reise {route.get('origin', origin)} → {route.get('destination', destination)}, {route.get('outbound_date', departure_date)}"
             + (f" bis {route['return_date']}" if route.get("return_date") else "") + f" ({route.get('origin_airport', '?')} → {route.get('destination_airport', '?')})"]
    price = flight.get("price") or {}
    if price.get("value") is not None:
        out = flight.get("outbound") or {}
        lines.append(f"Flug: {_amount(price['value'], price.get('currency'))} ({flight.get('provider', '')}), Hinflug {_hm(out.get('departure'))} → {_hm(out.get('arrival'))}, {out.get('stops', 0)} Zwischenstopps. {flight.get('offer_url', '')}")
    else:
        lines.append("Flug: kein Preis gefunden.")
    if rate_source := price.get("rate_attribution"):
        lines.append(source_line(rate_source))
    for option in ((context.get("hotel") or {}).get("options") or [])[:3]:
        hotel_price = option.get("price") or {}
        if hotel_price.get("value") is None:
            price_label = "Preis offen"
        elif hotel_price.get("basis") == "verified_total_stay":
            price_label = f"{_amount(hotel_price['value'], hotel_price.get('currency'))} gesamt"
        else:
            price_label = f"{_amount(hotel_price['value'], hotel_price.get('currency'))} pro Nacht, Gesamtpreis nicht bestätigt"
        lines.append(f"Hotel: {option.get('name')} ({option.get('stars', '?')}★, Bewertung {option.get('rating', '?')}) {price_label}")
    cost = context.get("cost_summary") or {}
    if cost:
        total = cost.get("verified_total") if cost.get("verified_total") is not None else cost.get("known_subtotal")
        lines.append(f"Kosten gesamt: {_euro(total)}" + ("" if cost.get("complete") else f" (unvollständig, es fehlt: {', '.join(cost.get('missing_components') or [])})"))
    for notice in (context.get("notices") or [])[:2]:
        lines.append(f"Hinweis: {notice}")
    return _text("\n".join(lines), {"route": route, "flight": flight, "hotels": (context.get("hotel") or {}).get("options", [])[:3], "cost_summary": cost})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def price_calendar_search(origin: str, destination: str, date: str, days: int = 7, deutschlandticket: bool = False) -> CallToolResult:
    """Günstigsten Tag für eine Bodenreise finden: vergleicht mehrere Tage ab dem Startdatum.

    Args:
        origin: Start, zum Beispiel "Leipzig Hbf".
        destination: Ziel, zum Beispiel "Hamburg Hbf".
        date: Erster Tag YYYY-MM-DD.
        days: Anzahl Tage (1 bis 14).
        deutschlandticket: Ein Deutschlandticket ist vorhanden.
    """
    try:
        request = PriceCalendarRequest(
            travel_mode="ground", journey_type="one_way", origin=origin, destination=destination, departure_date=date,
            calendar_days=max(1, min(int(days), 14)), deutschlandticket=deutschlandticket, include_hotel=False, include_feeder=False,
        )
    except (ValidationError, TypeError, ValueError) as exc:
        return _search_input_error(_validation_fields(exc, rename={"departure_date": "date"}), _server_now())
    result = await price_calendar(request)
    rows = [row for row in result.get("days") or [] if isinstance(row, dict)]
    cheapest = result.get("cheapest_date")
    lines = [f"Preiskalender {origin} → {destination}:"]
    for row in rows:
        price = _euro(row["price"]) if row.get("price") is not None else "kein Preis"
        lines.append(f"- {row.get('date')}: {price}" + (f" ({row.get('connection_count')} Verbindungen)" if row.get("connection_count") else "") + (" ← am günstigsten" if row.get("date") == cheapest else ""))
    if not rows:
        lines.append("Keine Preise gefunden.")
    return _text("\n".join(lines), {"cheapest_date": cheapest, "days": rows})


def _validation_fields(exc: Exception, rename: dict[str, str] | None = None) -> list[dict[str, str]]:
    if not isinstance(exc, ValidationError):
        return [{"field": "request", "message": str(exc) or type(exc).__name__}]
    fields = [{"field": ".".join(str(v) for v in e["loc"]) or "request", "message": e["msg"]}
              for e in exc.errors(include_url=False, include_context=False, include_input=False)]
    for field in fields:
        field["field"] = (rename or {}).get(field["field"], field["field"])
    return fields


def _live_window(departure: str) -> tuple[str, str]:
    """Suchfenster 20 Minuten vor der Abfahrt, mit dem dazu passenden Tag.

    Das Fenster muss auf dem Abfahrtstag bleiben: route_departure_in_window (utils.py) akzeptiert eine Abfahrt nur bis
    Mitternacht nach travel_date, ein Fensterbeginn auf dem Vortag würde die gesuchte Abfahrt selbst wieder ausschließen
    (eine Abfahrt um 00:10 landete so wieder außerhalb des eigenen Suchfensters). Bei einer Abfahrt zwischen 00:00 und
    00:19 wird die Startzeit deshalb auf 00:00 desselben Tages gekappt statt auf den Vortag zu wechseln - wie
    departure_search_floor es für neue Suchen bereits tut.

    Eine schon laufende Fahrt, die gestern Abend losgefahren ist, erreicht dieses Fenster nicht mehr: travel_date
    müsste dafür in der Vergangenheit liegen, was die Datumsprüfung ablehnt. live_delays meldet in diesem Fall, dass
    die Verbindung nicht mehr gefunden wird.
    """
    try:
        parsed = datetime.fromisoformat(departure)
    except ValueError:
        return departure[:10], "00:00"
    local = parsed.astimezone(TZ) if parsed.tzinfo else parsed
    start = local - timedelta(minutes=20)
    if start.date() != local.date():
        return local.date().isoformat(), "00:00"
    return start.date().isoformat(), start.strftime("%H:%M")


def _scheduled_instant(value: Any) -> datetime | None:
    try:
        planned = datetime.fromisoformat(str(value))
    except ValueError:
        return None
    return (planned if planned.tzinfo else planned.replace(tzinfo=TZ)).astimezone(timezone.utc)


async def _boarding_cancellations(connection: dict[str, Any]) -> list[dict[str, Any]]:
    if connection.get("provider") != "Deutsche Bahn":
        return []

    slots = asyncio.Semaphore(2)
    deadline = asyncio.get_running_loop().time() + 15

    async def check(leg: dict[str, Any]) -> dict[str, Any] | None:
        station_id, trip_id, number = leg.get("origin_id"), leg.get("trip_id"), leg.get("train_number")
        planned = _scheduled_instant(leg.get("departure"))
        if not station_id or not leg.get("origin") or planned is None or not (trip_id or number):
            return None
        try:
            async with asyncio.timeout_at(deadline), slots:
                board = await db_departures({
                    "station": leg["origin"], "station_id": str(station_id), "limit": 20,
                    "when": (planned - timedelta(minutes=5)).isoformat(), "duration_minutes": 25,
                })
        except (HTTPError, RuntimeError, ValueError, TimeoutError):
            return None
        for row in board.get("cancelled_departures") or []:
            if row.get("station_match_verified") is not True or row.get("cancelled") is not True:
                continue
            if _scheduled_instant(row.get("planned_departure")) != planned:
                continue
            if (trip_id and trip_id == row.get("trip_id")) or (number and str(row.get("train_number") or "") == str(number)):
                return {
                    "line": row.get("line") or leg.get("line_name") or leg.get("line"),
                    "departure": leg["departure"],
                    "origin": leg["origin"],
                    "cancelled": True,
                    "cancellation_scope": "boarding_stop",
                    "source": "db_departures",
                }
        return None

    results = await asyncio.gather(*(
        check(leg) for leg in connection.get("legs") or [] if isinstance(leg, dict) and not leg.get("walking")
        and leg.get("mode") not in {"walking", "walk", "foot", "bus", "tram"}
    ))
    return [row for row in results if row is not None]


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def live_delays(ref: str) -> CallToolResult:
    """Aktuelle Verspätungen einer Bahnverbindung: je Zug Abfahrt und Ankunft (Plan und erwartet), Ausfall und Gleis. Fragt die Deutsche Bahn frisch ab;
    Echtzeitangaben gibt es nur kurz vor und während der Fahrt (heute und morgen).

    Args:
        ref: Nummer einer Verbindung aus search_ground.
    """
    connection = _connection(ref)
    departure = str(connection.get("departure") or "")
    window_date, window_start = _live_window(departure)
    try:
        request = TripRequest(
            travel_mode="ground", journey_type="one_way", origin=str(connection.get("origin") or ""), destination=str(connection.get("destination") or ""),
            departure_date=window_date, departure_after=window_start, include_hotel=False, include_feeder=False, refresh_cache=True,
        )
    except ValidationError:
        return _text("Diese Verbindung finde ich gerade nicht mehr bei der Bahn (Fahrt vorbei oder geändert). Bitte neu suchen.", {"legs": []})
    cancelled = await _boarding_cancellations(connection)
    if cancelled:
        return _text("\n".join([
            "Bestätigter Ausfall am Einstieg. Diese Verbindung ist wie geplant nicht nutzbar.",
            *(f"- {row['line'] or 'Zug'} um {_hm(row['departure'])} ab {row['origin']}: Halt fällt aus." for row in cancelled),
        ]), {"legs": cancelled})

    fresh = [c for c in _find_connections(await search(request)) if c.get("provider") == connection.get("provider")]
    numbers = [str(leg.get("train_number")) for leg in connection.get("legs") or [] if isinstance(leg, dict) and leg.get("train_number")]
    match = next((c for c in fresh if [str(leg.get("train_number")) for leg in c.get("legs") or [] if isinstance(leg, dict) and leg.get("train_number")] == numbers and c.get("departure") == connection.get("departure")), None)
    if match is None:
        return _text("Diese Verbindung finde ich gerade nicht mehr bei der Bahn. Ein Ausfall ist nicht bestätigt. Bitte neu suchen.", {"legs": []})
    rows, lines = [], [f"Aktuell {match.get('origin')} → {match.get('destination')}:"]
    for leg in [leg for leg in match.get("legs") or [] if isinstance(leg, dict) and leg.get("mode") != "walking"]:
        dep, arr = leg.get("departure_delay_minutes"), leg.get("arrival_delay_minutes")
        name = leg.get("line_name") or leg.get("line") or ""
        if leg.get("cancelled"):
            lines.append(f"- {name} {_hm(leg.get('departure'))} {leg.get('origin')} → {leg.get('destination')}: fällt aus.")
        elif dep is None and arr is None:
            lines.append(f"- {name} {_hm(leg.get('departure'))} → {_hm(leg.get('arrival'))}: keine Echtzeitangaben (die Fahrt liegt zu weit in der Zukunft oder die Bahn liefert noch keine).")
        else:
            def fmt(value, planned_time=None):
                # None heißt "keine Echtzeitangabe für dieses Ende der Fahrt", nicht pünktlich -
                # das kommt vor, wenn nur Abfahrt oder nur Ankunft eine Verspätung meldet.
                if value is None:
                    return "keine Angabe"
                if not value:
                    return "pünktlich"
                expected = ""
                try:
                    expected = f" (erwartet {(datetime.fromisoformat(str(planned_time)) + timedelta(minutes=value)).strftime('%H:%M')})"
                except ValueError:
                    pass
                return f"{'+' if value > 0 else ''}{int(value)} min{expected}"
            platform = leg.get("platform")
            planned = leg.get("planned_platform")
            gleis = f", Gleis {platform}" + (f" (geplant {planned})" if planned and planned != platform else "") if platform else ""
            lines.append(f"- {name}: Abfahrt {_hm(leg.get('departure'))} {fmt(dep, leg.get('departure'))}, Ankunft {_hm(leg.get('arrival'))} {fmt(arr, leg.get('arrival'))}{gleis}")
        rows.append({"line": name, "departure": leg.get("departure"), "arrival": leg.get("arrival"), "departure_delay_minutes": dep, "arrival_delay_minutes": arr,
                     "cancelled": bool(leg.get("cancelled")), "platform": leg.get("platform"), "planned_platform": leg.get("planned_platform")})
    return _text("\n".join(lines), {"legs": rows})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def mobile_coverage(ref: str) -> CallToolResult:
    """Mobilfunkabdeckung entlang einer Verbindung (Bundesnetzagentur-Daten und OpenCellID).

    Args:
        ref: Nummer einer Verbindung aus search_ground.
    """
    result = await analyze_route(_connection(ref))
    return _text(_compact(result, "Mobilfunk entlang der Verbindung"), result)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def travel_warnings(ref: str) -> CallToolResult:
    """Aktuelle amtliche Warnungen (NINA/BBK) entlang einer Verbindung.

    Args:
        ref: Nummer einer Verbindung aus search_ground.
    """
    result = await warnings_for_routes([_connection(ref)])
    return _text(_compact(result, "Warnungen entlang der Verbindung"), result)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def delay_history(ref: str) -> CallToolResult:
    """Wie pünktlich war diese Bahnverbindung historisch? Je Zug: Anteil der Ankünfte mit höchstens 5, 10 und 30 Minuten Verspätung,
    durchschnittliche Verspätung, Ausfälle, und die Chance, einen Anschluss zu erreichen. Grundlage sind die offenen Verspätungsdaten der
    Deutschen Bahn der letzten Monate.

    Args:
        ref: Nummer einer Verbindung aus search_ground.
    """
    connection = _connection(ref)
    legs = [
        (leg, identity) for leg in connection.get("legs") or []
        if isinstance(leg, dict) and (identity := archive_arrival_identity(leg))
    ]
    if not legs:
        return _text("Für diese Verbindung gibt es keine Verspätungsdaten (nur Züge der Deutschen Bahn und ihrer Partner).", {"legs": []})
    state = delay_index.request_build()
    if state["state"] == "disabled":
        return _text("Der Verspätungsindex ist abgeschaltet (DELAY_INDEX=0).", {"index": state})
    if not state["built_months"]:
        if state["state"] == "building":
            return _text("Der Verspätungsindex wird gerade zum ersten Mal aufgebaut.", {"index": state})
        if state["error"]:
            return _text("Der Abruf der Verspätungsarchive ist fehlgeschlagen und wird später erneut versucht.", {"index": state})
        return _text("Es sind noch keine Monatsarchive im Verspätungsindex verfügbar.", {"index": state})
    rows = []
    for leg, (train_type, number, eva) in legs:
        stats = await delay_index.arrival_stats(train_type, number, eva)
        train = f"{train_type} {number}"
        line = leg.get("line_name") or leg.get("line")
        if isinstance(line, str) and line.strip() and line.strip().casefold() != train.casefold():
            train = f"{line.strip()} ({number})"
        rows.append({"train": train, "operator": _leg_operator(leg), "to": leg.get("destination"),
                     "arrival": leg.get("arrival"), "stats": stats, "leg": leg})
    lines = [f"Historische Pünktlichkeit ({', '.join(state['built_months'][::-1]) or 'Index wird aufgebaut'}):"]
    for row in rows:
        st = row["stats"]
        train = f"{row['train']} ({row['operator']})" if row["operator"] else row["train"]
        if not st:
            lines.append(f"- {train} → {row['to']}: keine Daten für diesen Halt.")
            continue
        period = " bis ".join(dict.fromkeys(st["months"]))
        sample = f"{st['events']} Halte, {period}"
        if st.get("sample_window_expanded"):
            sample += ", erweiterter Zeitraum"
        if "ran" not in st:
            lines.append(f"- {train} → {row['to']}: 100 % Ausfälle (Grundlage: {sample}).")
            continue
        lines.append(
            f"- {train} → {row['to']}: {st['on_time_5_percent']} % höchstens 5 min, {st['on_time_10_percent']} % höchstens 10 min, "
            f"{st['within_30_percent']} % höchstens 30 min verspätet; Ø {str(st['average_delay_minutes']).replace('.', ',')} min; "
            f"{str(st['cancelled_percent']).replace('.', ',')} % Ausfälle (Grundlage: {sample})."
        )
    transfers = []
    for incoming, outgoing in zip(rows, rows[1:], strict=False):
        try:
            minutes = int((_dt(outgoing["leg"].get("departure")) - _dt(incoming["arrival"])).total_seconds() // 60)
        except (TypeError, ValueError):
            continue
        st = incoming["stats"] or {}
        if "ran" not in st:
            continue
        for limit, key in ((30, "within_30_percent"), (10, "on_time_10_percent"), (5, "on_time_5_percent")):
            if minutes >= limit:
                chance = f"{st[key]} % (Zug höchstens {limit} min verspätet)"
                break
        else:
            chance = "unter 5 min Umstieg: nur bei pünktlichem Zug möglich"
        transfers.append({"at": incoming["to"], "minutes": minutes, "chance": chance})
        lines.append(f"- Umstieg in {incoming['to']} ({minutes} min): Anschluss erreichbar bei {chance}, sofern der zweite Zug pünktlich fährt.")
    for row in rows:
        row.pop("leg", None)
    return _text("\n".join(lines + [source_line(DB_HISTORY_SOURCE)]), {
        "legs": rows, "transfers": transfers, "index": state, "source": delay_index.DATASET,
        "attribution": DB_HISTORY_SOURCE,
    })


def _dt(value: Any):
    from datetime import datetime

    return datetime.fromisoformat(str(value))


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def price_history(origin: str, destination: str, date: str = "", kind: str = "ground") -> CallToolResult:
    """Wie hat sich der Preis einer Strecke entwickelt? Nur was dieser Server selbst gesehen hat (beginnt leer und wächst mit jeder Suche
    und mit den beobachteten Strecken).

    Args:
        origin: Start, genau wie bei der Suche, zum Beispiel "Leipzig Hbf". Bei kind="flight" der Flughafencode, zum Beispiel "LEJ".
        destination: Ziel, zum Beispiel "Hamburg Hbf" oder "FCO".
        date: Reisetag YYYY-MM-DD für den Verlauf dieser einen Fahrt; leer für die Übersicht über alle beobachteten Tage.
        kind: "ground" (Bahn/Flix) oder "flight".
    """
    if kind not in {"ground", "flight"}:
        raise ValueError('kind muss "ground" oder "flight" sein.')
    if date:
        series = await asyncio.to_thread(prices.route_series, origin, destination, date, kind)
        if not series:
            return _text(f"Für {origin} → {destination} am {date} habe ich noch keine Preise gesehen. Nach einer Suche und mit watch_route wächst der Verlauf.", {"series": {}})
        lines = [f"Preisverlauf {origin} → {destination} am {date}:"]
        for provider, points in series.items():
            values = [price for _, price in points]
            latest_day, latest = points[-1]
            ahead = (datetime.fromisoformat(date) - datetime.fromisoformat(latest_day)).days
            trend = ""
            if len(points) > 1:
                delta = latest - points[0][1]
                trend = f"; seit {points[0][0]} {'+' if delta >= 0 else ''}{delta:.2f} €".replace(".", ",")
            lines.append(f"- {provider}: zuletzt {_euro(latest)} (am {latest_day}, {ahead} Tage vor Abreise), niedrigster {_euro(min(values))}, höchster {_euro(max(values))}, {len(points)} Beobachtung(en){trend}")
        return _text("\n".join(lines), {"series": {p: pts for p, pts in series.items()}})
    overview = await asyncio.to_thread(prices.route_overview, origin, destination, kind)
    if not overview:
        return _text(f"Für {origin} → {destination} habe ich noch keine Preise gesehen.", {"overview": {}})
    lines = [f"Preise {origin} → {destination} (alle beobachteten Reisetage):"]
    for provider, info in overview.items():
        lines.append(f"- {provider}: typisch {_euro(info['typical'])}, niedrigster {_euro(info['lowest'])}, höchster {_euro(info['highest'])} ({info['observations']} Beobachtungen für {info['travel_dates']} Reisetage, {info['first_seen']} bis {info['last_seen']})")
        if info["median_by_days_before"]:
            lines.append("    Typischer Preis nach Vorlauf: " + ", ".join(f"{label}: {_euro(value)}" for label, value in info["median_by_days_before"].items()))
    return _text("\n".join(lines), {"overview": overview})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False))
async def watch_route(origin: str, destination: str) -> CallToolResult:
    """Eine Bodenstrecke beobachten: Der Server fragt sie einmal am Tag für einige Reisetage ab, damit der Preisverlauf wächst (höchstens 5 Strecken).

    Args:
        origin: Start, zum Beispiel "Leipzig Hbf".
        destination: Ziel, zum Beispiel "Hamburg Hbf".
    """
    watch = await asyncio.to_thread(prices.add_watch, origin, destination)
    return _text(f"Ich beobachte {watch['origin']} → {watch['destination']} (Nr. {watch['id']}): täglich für Reisetage in 2, 7, 14, 21 und 28 Tagen.", watch)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def list_watched_routes() -> CallToolResult:
    """Welche Strecken werden für den Preisverlauf beobachtet?"""
    watches = await asyncio.to_thread(prices.list_watches)
    lines = [f"- Nr. {w['id']}: {w['origin']} → {w['destination']} (seit {w['created']}, zuletzt {w['last_run'] or 'noch nicht'})" for w in watches]
    return _text("\n".join(lines) or "Es wird keine Strecke beobachtet.", {"watches": watches})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, idempotentHint=True, openWorldHint=False))
async def stop_watching(watch_id: int) -> CallToolResult:
    """Beobachtung einer Strecke beenden (die bisherigen Preise bleiben).

    Args:
        watch_id: Nummer aus list_watched_routes.
    """
    removed = await asyncio.to_thread(prices.remove_watch, int(watch_id))
    return _text(f"Beobachtung {watch_id} ist beendet." if removed else f"Eine Beobachtung {watch_id} gibt es nicht.", {"removed": removed})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def find_station(query: str, limit: int = 8, transport_mode: GroundTransportMode = "all") -> CallToolResult:
    """Bahnhöfe und Haltestellen zu einem Suchbegriff finden (für genaue Start- und Zielangaben).

    Args:
        query: Name, zum Beispiel "Leipzig".
        limit: Höchstens so viele Treffer (1 bis 20).
        transport_mode: Expliziter Verkehrsmittelwunsch nur für diese Suche: all, bus, suburban oder local_train.
    """
    result = await search_stations(query, max(1, min(int(limit), 20)), transport_mode=transport_mode)
    stations = [row for row in result.get("stations") or [] if isinstance(row, dict)]
    lines = [f"- {row.get('name')}" + (f" ({row['region']})" if row.get("region") else "") for row in stations]
    return _station_search_result(result, lines)


def _station_search_result(result: dict[str, Any], lines: list[str] | None = None) -> CallToolResult:
    stations = [row for row in result.get("stations") or [] if isinstance(row, dict)]
    statuses = result.get("provider_status") or {}
    if not stations and statuses and all(value == "failed" for value in statuses.values()):
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Die Haltestellenquellen konnten nicht erfolgreich abgefragt werden." )],
                              structured_content={"error": {"code": "SOURCE_UNAVAILABLE"}, "provider_status": statuses})
    if lines is None:
        lines = [f"- {row.get('name')}" for row in stations]
    return _text("\n".join(lines) or "Keine Treffer.", {
        "status": ("needs_selection" if result.get("requires_selection", False) else "ok") if stations else "not_found",
        "requires_selection": result.get("requires_selection", False),
        "transport_mode": result.get("transport_mode", "all"),
        "stations": [{"name": r.get("name"), "region": r.get("region"), "ids": r.get("provider_ids"),
            "selection": {k: r[k] for k in ("name", "provider", "provider_id", "provider_ids", "provider_alias_ids", "latitude", "longitude") if k in r},
            "modes": r.get("modes") or []} for r in stations]})


async def _departure_station(name: str, mode: GroundTransportMode, provided: StationSelection | None):
    if provided:
        return provided
    result = await search_stations(name, 8, transport_mode=mode)
    row = result.get("auto_selection") or unique_station_alias(result, name, mode)
    if row is None and mode == "bus":
        # A named railway station can also denote its bus interchange. Establish
        # that exact station from native data, then let the same typed resolver
        # find the bus stop. No city map, guessed ID or arbitrary nearest stop.
        catalog = await search_stations(name, 8, transport_mode="all")
        anchor = unique_station_alias(catalog, name, "local_train")
        if anchor:
            query = anchor["name"]
            if not set(location_key(query).split()) & {"bahnhof", "hbf", "hauptbahnhof"}:
                query += " Bahnhof"
            result = await search_stations(query, 8, transport_mode="bus")
            row = result.get("auto_selection")
    if row is None:
        return _station_search_result(result)
    return StationSelection.model_validate({k: row[k] for k in (
        "name", "provider", "provider_id", "provider_ids", "provider_alias_ids", "latitude", "longitude") if k in row})


async def _normal_notice_info(name, selected, when, duration, mode, board):
    if os.getenv("SERVICE_NOTICES_ENABLED", "1") == "0":
        return {"service_notices": board_notices(board), "notice_sources": [{"source": "supplementary", "status": "disabled", "coverage": "partial"}]}
    try:
        async with asyncio.timeout(25):
            selected = selected or await _departure_station(name, mode, None)
            if isinstance(selected, CallToolResult):
                return {"service_notices": board_notices(board), "notice_sources": [{"source": "supplementary", "status": "station_unresolved", "coverage": "partial"}]}
            return await collect_service_notices(selected, when, duration, mode, board=board)
    except Exception:
        return {"service_notices": board_notices(board), "notice_sources": [{"source": "supplementary", "status": "unavailable", "coverage": "partial"}]}


async def next_departures(
    origin: str, destination: str | None = None,
    transport_mode: GroundTransportMode = "all", deutschlandticket_only: bool = False,
    departure_in_minutes: int = 0, duration_minutes: int = 90, limit: int = 8,
    origin_station: StationSelection | None = None, destination_station: StationSelection | None = None,
) -> CallToolResult:
    """Nächste Abfahrten ab beliebiger Haltestelle, ohne Ziel in allen Richtungen.

    Args:
        origin: Name des Bahnhofs oder der Haltestelle, mit Ort zur eindeutigen Zuordnung.
        destination: Optional: Nur Fahrten in Richtung/über dieses Ziel; keine reine Suche im Endzieltext.
        transport_mode: all; bus für Buswunsch; suburban nur S-Bahn; local_train für S-Bahn/RB/RE.
        deutschlandticket_only: Fernverkehr ausschließen. Filtert Nahverkehrsarten, bestätigt keine individuellen Tarifausnahmen.
        departure_in_minutes: Relativ zur aktuellen Serverzeit, 0 für jetzt, 60 für in einer Stunde; maximal 10080.
        duration_minutes: Auskunftsfenster, 1 bis 360 Minuten.
        limit: Höchstens 1 bis 20 Abfahrten.
        origin_station: Optionale exakte selection aus find_station, deren Name origin entsprechen muss.
        destination_station: Optionale exakte selection aus find_station für das Ziel.
    """
    now = _server_now()
    try:
        request = DepartureRequest(origin=origin, destination=destination, transport_mode=transport_mode,
            deutschlandticket_only=deutschlandticket_only, departure_in_minutes=departure_in_minutes,
            duration_minutes=duration_minutes, limit=limit, origin_station=origin_station, destination_station=destination_station)
    except ValidationError as exc:
        return _search_input_error(_validation_fields(exc), now)
    if request.transport_mode == "all" and request.origin_station is None and request.destination is None:
        try:
            catalog = await search_stations(request.origin, 8)
            choices = nearby_modal_options(catalog)
        except Exception:
            choices = []
        if choices:
            replies = await asyncio.gather(*(next_departures(
                row["name"], transport_mode=mode, deutschlandticket_only=request.deutschlandticket_only,
                departure_in_minutes=request.departure_in_minutes, duration_minutes=request.duration_minutes,
                limit=request.limit, origin_station=StationSelection.model_validate({k: row[k] for k in (
                    "name", "provider", "provider_id", "provider_ids", "provider_alias_ids", "latitude", "longitude") if k in row}),
            ) for mode, row in choices))
            groups = {mode: reply.structured_content or {} for (mode, _), reply in zip(choices, replies, strict=True)}
            departures = [item for data in groups.values() for item in data.get("departures", [])]
            departures.sort(key=lambda item: item.get("expected_departure") or "")
            errors = sum(reply.is_error for reply in replies)
            text = "Bus- und Bahnhalt liegen hier dicht beieinander. Ohne Verkehrsmittelvorgabe werden beide getrennt abgefragt:\n"
            text += "\n".join(("Bus: " if mode == "bus" else "Nahverkehrszüge: ") + reply.content[0].text
                              for (mode, _), reply in zip(choices, replies, strict=True))
            return CallToolResult(is_error=errors == len(replies), content=[TextContent(type="text", text=text)],
                structured_content={"status": "failed" if errors == len(replies) else ("partial" if errors else ("ok" if departures else "empty")),
                                    "by_transport": groups, "departures": departures[:request.limit],
                                    "service_notices": [n for data in groups.values() for n in data.get("service_notices", [])],
                                    "notice_sources": [n for data in groups.values() for n in data.get("notice_sources", [])], "server_time": _clock_info(now)})
    try:
        selected = await _departure_station(request.origin, request.transport_mode, request.origin_station)
        if isinstance(selected, CallToolResult):
            return selected
        target = None
        if request.destination:
            target = await _departure_station(request.destination, request.transport_mode, request.destination_station)
            if isinstance(target, CallToolResult):
                return target
    except Exception:
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Die Haltestellenauswahl konnte nicht geprüft werden." )],
                              structured_content={"error": {"code": "SOURCE_UNAVAILABLE"}})
    if not selected.id_for("db") or (target and not target.id_for("db")):
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Für diese Auswahl fehlt eine DB-Haltestellen-ID; bitte einen anderen bestätigten Treffer aus find_station wählen.")],
                              structured_content={"error": {"code": "NO_DB_STATION_ID"}})
    when = (now.astimezone(timezone.utc) + timedelta(minutes=request.departure_in_minutes)).astimezone(TZ)
    payload = {"station": selected.name, "station_id": selected.id_for("db"), "when": when.isoformat(),
               "transport_mode": request.transport_mode, "deutschlandticket_only": request.deutschlandticket_only,
               "duration_minutes": request.duration_minutes, "limit": request.limit}
    if target:
        payload.update(destination=target.name, destination_id=target.id_for("db"))
    try:
        result = await db_departures(payload)
    except Exception:
        result = {"status": "failed", "departures": []}
    notice_info = await _normal_notice_info(selected.name, selected, when, request.duration_minutes, request.transport_mode, result)
    if result.get("status") == "failed":
        return CallToolResult(is_error=True, content=[TextContent(type="text", text="Die DB-Abfahrtsquelle hat die Anfrage nicht erfolgreich beantwortet.\n" + "\n".join(render_notice_lines(notice_info)))],
                              structured_content={"error": {"code": "SOURCE_UNAVAILABLE"}, "attempts": result.get("attempts"), **notice_info})
    future_timetable = when.date() > now.date()
    if future_timetable:
        # Provider fallback times/zero delay do not establish future punctuality.
        result = {**result, "departures": [{**row, "time_basis": "published_timetable"} for row in result["departures"]],
                  "timing_note": "Fahrplanzeiten für einen zukünftigen Tag; keine bestätigte Pünktlichkeitsprognose."}
    rows = result["departures"]
    lines = [f"Abfahrten ab {selected.name}, ab {when.isoformat(timespec='minutes')} ({TZ})"
             + (f" Richtung/über {target.name}:" if target else " – alle Richtungen:")]
    labels = {"bus": "Bus", "suburban": "S-Bahn", "regional": "Regionalzug", "regionalExpress": "Regionalexpress", "tram": "Straßenbahn"}
    lines.extend(f"- {row.get('line') or 'Linie unbekannt'} ({labels.get(row.get('product'), 'Verkehrsmittel nicht eingeordnet')}) "
                 f"ab {row.get('station') or selected.name} → {row.get('direction') or 'Richtung unbekannt'}: "
                 + (f"Fahrplan {_hm(row.get('planned_departure'))}" if future_timetable else f"Plan {_hm(row.get('planned_departure'))}, gemeldete Erwartung {_hm(row.get('expected_departure'))}")
                 + (f", Gleis/Steig {row['platform']}" if row.get('platform') else "") for row in rows)
    if not rows:
        lines.append("Keine passenden Abfahrten im abgefragten Zeitraum gemeldet.")
    if result.get("cancelled_departures"):
        lines.append(f"{len(result['cancelled_departures'])} gemeldete Ausfälle sind separat in cancelled_departures enthalten.")
    if result.get("related_departures"):
        lines.append("Weitere Abfahrten an anderen Haltestellen wurden getrennt in related_departures abgelegt; sie gelten nicht als Abfahrten am gewählten Halt.")
    if future_timetable:
        lines.append(result["timing_note"])
    lines.extend(render_notice_lines(notice_info))
    return _text("\n".join(lines), {**result, **notice_info, "server_time": _clock_info(now), "requested_from": when.isoformat()})


@mcp.tool(name="next_departures", annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def departure_board(
    origin: str, destination: str | None = None,
    transport_mode: GroundTransportMode = "all", deutschlandticket_only: bool = False,
    departure_in_minutes: int = 0, duration_minutes: int = 90, limit: int = 8,
) -> CallToolResult:
    """Live-Abfahrten ab einem Bahnhof oder Halt, optional Richtung/über ein Ziel.

    Die Haltestellen-ID wird auf dem Server passend zum Verkehrsmittel bestimmt.
    Verkehrsmeldungen werden auch bei leerer Tafel mit Quelle und Quellstatus geprüft.
    Stationsmeldungen sind keine vollständige Prüfung des Fahrtverlaufs.
    Keine provider_id oder selection selbst auswählen; find_station ist vorher
    nicht nötig. Echte Mehrdeutigkeit wird als Auswahl zurückgegeben.

    Args:
        origin: Bahnhof/Haltestelle mit Ort so, wie der Nutzer ihn nennt.
        destination: Optionales Ziel für den tatsächlichen Fahrtverlauf; ohne Ziel alle Richtungen.
        transport_mode: bus bei Buswunsch, suburban nur S-Bahn, local_train für S/RB/RE, all ohne Vorgabe.
        deutschlandticket_only: Nur Nahverkehrsarten; keine verbindliche Prüfung von Tarifausnahmen.
        departure_in_minutes: 0 für jetzt, 60 für in einer Stunde; Serverzeit, maximal 10080.
        duration_minutes: Suchfenster von 1 bis 360 Minuten.
        limit: 1 bis 20 Abfahrten.
    """
    return await next_departures(origin, destination, transport_mode, deutschlandticket_only,
                                 departure_in_minutes, duration_minutes, limit)


def _compact(value: Any, title: str, limit: int = 1800) -> str:
    """Knappe, lesbare Textfassung eines Ergebnisses (JSON, gekürzt), damit der Assistent nicht zu viel Text bekommt."""
    import json

    text = json.dumps(value, ensure_ascii=False, default=str)
    return f"{title}:\n{text[:limit]}" + (" …" if len(text) > limit else "")
