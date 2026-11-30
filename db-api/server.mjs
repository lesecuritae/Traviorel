import crypto from 'node:crypto';
import http from 'node:http';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync} from 'node:fs';
import {createClient} from './vendor/index.js';
import {profile as dbProfile} from './vendor/p/db/index.js';
import {profile as dbnavProfile} from './vendor/p/dbnav/index.js';

const PORT = Number.parseInt(process.env.PORT || '3001', 10);
const USER_AGENT = process.env.USER_AGENT || 'traviorel/0.3.11';
const REQUEST_TIMEOUT_MS = Number.parseInt(process.env.DB_REQUEST_TIMEOUT_MS || '20000', 10);
const SPLIT_TIMEOUT_MS = Number.parseInt(process.env.DB_SPLIT_TIMEOUT_MS || '75000', 10);
const SPLIT_REQUEST_TIMEOUT_MS = Number.parseInt(process.env.DB_SPLIT_REQUEST_TIMEOUT_MS || '15000', 10);
const CACHE_TTL_MS = 15 * 60 * 1000;
const CFFI_BRIDGE_URL = process.env.DB_CFFI_BRIDGE_URL || 'http://app:8000/internal/db-cffi/request';
function readCffiToken() {
  const explicit = process.env.DB_CFFI_TOKEN || '';
  if (explicit) { if (explicit.trim() !== explicit || /\s/.test(explicit)) throw new Error('DB_CFFI_TOKEN is invalid'); return explicit; }
  const filename = (process.env.DB_CFFI_TOKEN_FILE || '').trim();
  if (!filename) throw new Error('DB_CFFI_TOKEN or DB_CFFI_TOKEN_FILE is required');
  let token;
  try { token = readFileSync(filename, 'utf8').trim(); } catch (error) { throw new Error('DB_CFFI_TOKEN_FILE cannot be read', {cause: error}); }
  if (!/^[0-9a-fA-F]{64}$/.test(token)) throw new Error('DB_CFFI_TOKEN_FILE contains an invalid token');
  return token;
}
const CFFI_TOKEN = readCffiToken();
const cffiSessionStorage = new AsyncLocalStorage();
const DBNAV_BLOCK_TTL_MS = Number.parseInt(process.env.DBNAV_BLOCK_TTL_MS || '30000', 10);
const DBNAV_MAX_CONCURRENCY = Math.max(1, Number.parseInt(process.env.DBNAV_MAX_CONCURRENCY || '2', 10));
const DBNAV_MAX_QUEUE = Math.max(0, Number.parseInt(process.env.DBNAV_MAX_QUEUE || '16', 10));
const DBNAV_QUEUE_TIMEOUT_MS = Math.max(100, Number.parseInt(process.env.DBNAV_QUEUE_TIMEOUT_MS || '20000', 10));
let dbnavBlockedUntil = 0;
let dbnavActive = 0;
const dbnavWaiters = [];

// The wait queue is bounded in length and in time. It used to be unbounded with no
// deadline, so one fan-out search could park dozens of lookups here that kept running long
// after the caller gave up. A slot is handed straight to the next waiter on release; the old
// decrement-then-wake order let a new caller slip in and push the count past the limit.
async function acquireDbnavSlot() {
  if (dbnavActive < DBNAV_MAX_CONCURRENCY && dbnavWaiters.length === 0) {
    dbnavActive += 1;
    return;
  }
  if (dbnavWaiters.length >= DBNAV_MAX_QUEUE) throw dbnavBusy('queue full');
  await new Promise((resolve, reject) => {
    const waiter = {resolve, timer: null};
    waiter.timer = setTimeout(() => {
      const index = dbnavWaiters.indexOf(waiter);
      if (index !== -1) dbnavWaiters.splice(index, 1);
      reject(dbnavBusy('queue wait timed out'));
    }, DBNAV_QUEUE_TIMEOUT_MS);
    dbnavWaiters.push(waiter);
  });
}

function releaseDbnavSlot() {
  const next = dbnavWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(); // the slot passes to the waiter; dbnavActive is unchanged
    return;
  }
  dbnavActive = Math.max(0, dbnavActive - 1);
}

function dbnavBusy(reason) {
  const error = new Error(`dbnav busy: ${reason}`);
  error.code = 'DBNAV_BUSY';
  return error;
}

async function withDbnavSlot(task) {
  await acquireDbnavSlot();
  try {
    if (dbnavCircuitOpen()) {
      const error = new Error('dbnav temporarily blocked');
      error.code = 'DBNAV_CIRCUIT_OPEN';
      throw error;
    }
    return await task();
  } finally {
    releaseDbnavSlot();
  }
}

function currentCffiSessionKey() {
  return cffiSessionStorage.getStore()?.sessionKey || null;
}

function dbnavCircuitOpen() {
  return Date.now() < dbnavBlockedUntil;
}

function markDbnavBlocked() {
  dbnavBlockedUntil = Date.now() + Math.max(1000, DBNAV_BLOCK_TTL_MS);
}

function cffiHeadersObject(headers) {
  if (!headers) return {};
  if (typeof headers.entries === 'function') return Object.fromEntries(headers.entries());
  return {...headers};
}

function cffiAppendQuery(url, query) {
  if (!query) return url;
  const target = new URL(url);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) target.searchParams.append(`${key}[]`, String(item));
    } else {
      target.searchParams.set(key, String(value));
    }
  }
  return target.toString();
}

async function cffiDbnavRequest(ctx, userAgent, reqData) {
  if (!CFFI_TOKEN) throw new Error('DB_CFFI_TOKEN fehlt');

  const {profile, opt} = ctx;
  const rawBody = profile.transformReqBody(ctx, reqData.body);
  const transformed = profile.transformReq(ctx, {
    method: reqData.method,
    body: rawBody === undefined ? undefined : JSON.stringify(rawBody),
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Language': opt.language || profile.defaultLanguage || 'de',
      'user-agent': userAgent,
      ...cffiHeadersObject(reqData.headers),
    },
    query: reqData.query,
  });

  const url = cffiAppendQuery(reqData.endpoint + (reqData.path || ''), transformed.query);
  const bridgeResponse = await fetch(CFFI_BRIDGE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-db-cffi-token': CFFI_TOKEN,
    },
    body: JSON.stringify({
      method: transformed.method || reqData.method || 'GET',
      url,
      headers: cffiHeadersObject(transformed.headers),
      body: transformed.body,
      session_key: currentCffiSessionKey(),
    }),
    signal: AbortSignal.timeout(Math.max(REQUEST_TIMEOUT_MS + 5000, 30000)),
  });

  if (!bridgeResponse.ok) {
    const details = await bridgeResponse.text();
    throw new Error(`curl_cffi bridge HTTP ${bridgeResponse.status}: ${details.slice(0, 500)}`);
  }

  const result = await bridgeResponse.json();
  let parsedBody;
  let parseError;
  try {
    parsedBody = JSON.parse(result.body);
  } catch (error) {
    parseError = error;
  }
  // OPS_BLOCKED can arrive on any HTTP status from the upstream; checking it only after the
  // status gate below meant a non-2xx OPS_BLOCKED response never opened the circuit, so
  // departures and split lookups (the callers with no OPS_BLOCKED text fallback of their own)
  // kept hammering dbnav during an active block.
  if (parsedBody?.code === 'OPS_BLOCKED' || parsedBody?.status === 'OPS_BLOCKED') {
    markDbnavBlocked();
    const error = new Error(`DBnav OPS_BLOCKED für ${url}`);
    error.code = 'OPS_BLOCKED';
    error.details = parsedBody;
    throw error;
  }
  if (result.status < 200 || result.status >= 300) {
    const error = new Error(`curl_cffi HTTP ${result.status} für ${url}`);
    error.response = {
      status: result.status,
      statusText: String(result.body || '').slice(0, 500),
    };
    throw error;
  }

  if (parseError) {
    throw new Error(`Ungültiges JSON von ${url}: ${String(parseError?.message || parseError)}`);
  }
  const body = parsedBody;
  if (body?.status === 'ERROR' && body?.code) {
    const error = new Error(`DBnav ${body.code} für ${url}`);
    error.code = body.code;
    error.details = body;
    throw error;
  }
  if (body?.fehlerNachricht || body?.errors) {
    throw new Error(`DB-API Fehler von ${url}: ${JSON.stringify(body).slice(0, 800)}`);
  }
  return {res: body, common: {}};
}

const dbnavCffiProfile = {...dbnavProfile, request: cffiDbnavRequest};
const clients = {
  db: createClient(dbProfile, USER_AGENT, {enrichStations: false}),
  dbnav: createClient(dbnavCffiProfile, USER_AGENT, {enrichStations: false}),
};
const PROFILE_ORDER = ['dbnav', 'db'];
const journeyCache = new Map();

const allProducts = {
  suburban: true,
  subway: true,
  tram: true,
  bus: true,
  ferry: true,
  nationalExpress: true,
  national: true,
  regional: true,
  regionalExpress: true,
  taxi: true,
};

const deutschlandticketProducts = {
  suburban: true,
  subway: true,
  tram: true,
  bus: true,
  ferry: true,
  nationalExpress: false,
  national: false,
  regional: true,
  regionalExpress: true,
  taxi: false,
};

function groundTransportMode(body) {
  const mode = body.transport_mode ?? 'all';
  if (!['all', 'suburban', 'bus', 'local_train'].includes(mode)) throw new HttpError(400, 'invalid transport_mode');
  return mode;
}

function transportProducts(transportMode, fareMode) {
  if (transportMode === 'all') return fareMode === 'deutschlandticket' ? deutschlandticketProducts : allProducts;
  const selected = transportMode === 'local_train' ? ['suburban', 'regional', 'regionalExpress'] : [transportMode];
  return Object.fromEntries(Object.keys(allProducts).map((key) => [key, selected.includes(key)]));
}

function journeyMatchesTransport(journey, transportMode) {
  if (transportMode === 'all') return true;
  const rides = (journey.legs || []).filter((leg) => !leg.walking);
  const selected = transportMode === 'local_train' ? ['suburban', 'regional', 'regionalExpress'] : [transportMode];
  return rides.length > 0 && rides.every((leg) => selected.includes(leg.line?.product));
}

class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new HttpError(400, 'invalid JSON body', String(error?.message || error));
  }
}

function errorText(error) {
  const parts = [];
  const add = (value) => {
    if (value === undefined || value === null || value === '') return;
    let text;
    try {
      text = typeof value === 'string' ? value : JSON.stringify(value);
    } catch {
      text = String(value);
    }
    if (text && !parts.includes(text)) parts.push(text);
  };
  add(error?.message);
  add(error?.cause?.message);
  add(error?.response?.status);
  add(error?.response?.statusText);
  add(error?.response?.data);
  add(error?.body);
  add(error?.details);
  if (!parts.length) add(error || 'unknown error');
  const text = parts.join(' | ');
  return text.length > 1600 ? `${text.slice(0, 1600)}…` : text;
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: timeout after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function cleanupCache() {
  const now = Date.now();
  for (const [token, value] of journeyCache) {
    if (value.expiresAt <= now) journeyCache.delete(token);
  }
  while (journeyCache.size > 200) {
    const oldest = journeyCache.keys().next().value;
    journeyCache.delete(oldest);
  }
}

function cacheJourney(journey, context) {
  cleanupCache();
  const token = crypto.randomUUID();
  journeyCache.set(token, {
    journey,
    context,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return token;
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\bhauptbahnhof\b/g, 'hbf')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const AIRPORT_PROVIDER_IDENTITIES = {
  BER: {aliases: ['ber', 'berlin', 'berlin brandenburg', 'brandenburg', 'schonefeld'], lookup: 'Berlin Brandenburg Flughafen BER Terminal 1-2'},
  LEJ: {aliases: ['lej', 'leipzig', 'halle', 'leipzig halle'], lookup: 'Leipzig Halle Flughafen'},
  DUS: {aliases: ['dus', 'dusseldorf'], lookup: 'Dusseldorf Flughafen'},
  FRA: {aliases: ['fra', 'frankfurt'], lookup: 'Frankfurt Flughafen'},
  MUC: {aliases: ['muc', 'munchen'], lookup: 'Munchen Flughafen'},
  HAM: {aliases: ['ham', 'hamburg'], lookup: 'Hamburg Flughafen Airport'},
  CGN: {aliases: ['cgn', 'koln', 'bonn', 'koln bonn'], lookup: 'Koln Bonn Flughafen'},
  HAJ: {aliases: ['haj', 'hannover'], lookup: 'Hannover Flughafen'},
  NUE: {aliases: ['nue', 'nurnberg'], lookup: 'Nurnberg Flughafen'},
  STR: {aliases: ['str', 'stuttgart', 'messe'], lookup: 'Stuttgart Flughafen Messe'},
};

function phraseInNormalizedText(text, phrase) {
  const haystack = ` ${normalizeText(text)} `;
  const needle = ` ${normalizeText(phrase)} `;
  return needle.trim().length > 0 && haystack.includes(needle);
}

function airportIntent(value) {
  const raw = String(value || '');
  const normalized = normalizeText(raw);
  if (/\b[A-Z]{3}\b/.test(raw)) return true;
  return /\b(flughafen|airport|terminal|messe)\b/.test(normalized);
}

function airportCodeFromText(value) {
  const raw = String(value || '');
  if (!airportIntent(raw)) return null;
  const explicit = raw.match(/\b[A-Z]{3}\b/g) || [];
  for (const code of explicit) {
    if (AIRPORT_PROVIDER_IDENTITIES[code]) return code;
  }
  for (const [code, config] of Object.entries(AIRPORT_PROVIDER_IDENTITIES)) {
    if (config.aliases.some((alias) => phraseInNormalizedText(raw, alias))) return code;
  }
  return null;
}

function airportIdentityCompatible(query, candidate) {
  const requestedCode = airportCodeFromText(query);
  if (!requestedCode) return true;
  const candidateCode = airportCodeFromText(candidate);
  if (candidateCode) return candidateCode === requestedCode;
  const aliases = AIRPORT_PROVIDER_IDENTITIES[requestedCode]?.aliases || [];
  return aliases.some((alias) => phraseInNormalizedText(candidate, alias));
}

function airportLookupQuery(query) {
  const code = airportCodeFromText(query);
  return code ? (AIRPORT_PROVIDER_IDENTITIES[code]?.lookup || query) : query;
}

function terminalNumbers(value) {
  const numbers = new Set();
  const text = String(value || '');
  const regex = /\b(?:terminal|t)\s*([0-9]+)(?:\s*[-–/]\s*([0-9]+))?/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const a = Number(match[1]);
    const b = Number(match[2] || match[1]);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1 || a > 20 || b > 20) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    for (let n = lo; n <= hi; n += 1) numbers.add(n);
  }
  return numbers;
}

function terminalCompatibility(query, candidate) {
  const requested = terminalNumbers(query);
  const actual = terminalNumbers(candidate);
  if (!requested.size || !actual.size) return 0;
  for (const value of requested) {
    if (actual.has(value)) return 500;
  }
  return -1000;
}

async function resolveLocation(client, query, profileName, directId = null) {
  if (!query || typeof query !== 'string') throw new HttpError(400, 'origin/destination missing');
  const cleaned = query.trim();
  if (directId && typeof directId === 'string') return {id: directId.trim(), name: cleaned};
  if (/^\d{6,}$/.test(cleaned)) return {id: cleaned, name: cleaned};

  const lookupQueries = [cleaned];
  const airportLookup = airportLookupQuery(cleaned);
  if (airportLookup !== cleaned) lookupQueries.push(airportLookup);

  const locationLists = await Promise.all(lookupQueries.map((lookup) => withTimeout(client.locations(lookup, {
    results: 20,
    stops: true,
    addresses: false,
    poi: false,
    language: 'de',
  }), REQUEST_TIMEOUT_MS, `${profileName} location search ${lookup}`)));

  const locations = [];
  const seen = new Set();
  for (const list of locationLists) {
    for (const item of (Array.isArray(list) ? list : [])) {
      const key = item?.id ? String(item.id) : `${item?.type || ''}|${item?.name || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        locations.push(item);
      }
    }
  }

  const wanted = normalizeText(cleaned);
  const requestedAirport = airportCodeFromText(cleaned);
  const candidates = locations
    .filter((item) => (item?.type === 'station' || item?.type === 'stop') && item.id)
    .filter((item) => !requestedAirport || airportIdentityCompatible(cleaned, item.name))
    .map((item) => {
      const terminalScore = terminalCompatibility(cleaned, item.name);
      if (terminalScore < 0) return null;
      const name = normalizeText(item.name);
      let score = item.type === 'station' ? 20 : 10;
      if (name === wanted) score += 200;
      else if (name.startsWith(wanted) || wanted.startsWith(name)) score += 100;
      else if (name.includes(wanted) || wanted.includes(name)) score += 50;
      if (/\bhbf\b/.test(wanted) && /\bhbf\b/.test(name)) score += 30;
      if (requestedAirport && airportCodeFromText(item.name) === requestedAirport) score += 600;
      score += terminalScore;
      return {item, score};
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const stop = candidates[0]?.item;
  if (!stop) {
    const names = locations.slice(0, 12).map((item) => item?.name).filter(Boolean);
    throw new HttpError(404, `DB-Ort nicht sicher gefunden: ${cleaned}`, {
      requested_airport: requestedAirport,
      lookup_queries: lookupQueries,
      candidates: names,
    });
  }
  return {
    id: String(stop.id),
    name: stop.name || cleaned,
    location: stop.location || null,
  };
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function collectMoney(node, path = '', currency = 'EUR', out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      collectMoney(node[index], `${path}[${index}]`, currency, out);
    }
    return out;
  }
  if (typeof node !== 'object') return out;

  let localCurrency = currency;
  for (const [key, value] of Object.entries(node)) {
    if (/currency|waehrung|währung/i.test(key) && typeof value === 'string') {
      localCurrency = value.toUpperCase();
    }
  }

  for (const [key, value] of Object.entries(node)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (value && typeof value === 'object') {
      collectMoney(value, nextPath, localCurrency, out);
      continue;
    }
    const number = toNumber(value);
    if (number === null || number <= 0) continue;
    if (!/(price|amount|betrag|total|gesamt|centamount|abpreis)/i.test(key)) continue;
    let amount = number;
    if (/cent/i.test(key)) amount /= 100;
    if (amount < 1 || amount > 10_000) continue;
    out.push({amount: Math.round(amount * 100) / 100, currency: localCurrency, path: nextPath});
  }
  return out;
}

function isRegularAdultFareName(value) {
  const name = String(value || "").normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  if (!name || name === "from") return false;
  if (/\b(kind|kinder|jugend|young|senior|ermassigt|gruppe|kleingruppe)\b/.test(name)) return false;
  if (/\b(brandenburg[- ]berlin|bayern|baden[- ]wurttemberg|sachsen|sachsen[- ]anhalt|thuringen|hessen|niedersachsen|schleswig[- ]holstein|rheinland[- ]pfalz|saarland|mecklenburg[- ]vorpommern)[- ]ticket\b/.test(name)) return false;
  if (/\bquer[- ]durchs[- ]land[- ]ticket\b|\bticket nacht\b/.test(name)) return false;
  return true;
}

function bestMoney(journey, {firstClass: wantFirstClass = false} = {}) {
  const directAmount = toNumber(journey?.price?.amount ?? journey?.price);
  if (directAmount !== null && directAmount > 0 && !Array.isArray(journey?.tickets)) {
    return {
      price: Math.round(directAmount * 100) / 100,
      currency: String(journey?.price?.currency || 'EUR').toUpperCase(),
      source: 'journey.price.amount',
      eligibilityKnown: false,
      partialFare: Boolean(journey?.partialFare || journey?.price?.partialFare),
      priceCandidates: [],
    };
  }

  // db-vendo-client v6 stores ticket.priceObj.amount in cents.
  // Treating this field as euros would turn 54.99 EUR into 5499 EUR.
  const ticketCandidates = [];
  for (let index = 0; index < (journey?.tickets || []).length; index += 1) {
    const ticket = journey.tickets[index];
    const cents = toNumber(ticket?.priceObj?.amount);
    if (cents === null || cents <= 0) continue;
    const amount = Math.round(cents) / 100;
    if (amount < 1 || amount > 10_000) continue;
    ticketCandidates.push({
      amount: Math.round(amount * 100) / 100,
      currency: String(ticket?.priceObj?.currency || 'EUR').toUpperCase(),
      path: `tickets[${index}].priceObj.amount_cents`,
      fareName: typeof ticket?.name === "string" ? ticket.name : null,
      firstClass: Boolean(ticket?.firstClass),
      eligibilityKnown: isRegularAdultFareName(ticket?.name),
      partialFare: Boolean(ticket?.partialFare || ticket?.priceObj?.partialFare),
    });
  }

  const valid = [...ticketCandidates]
    .filter((candidate) => candidate.amount >= 1 && candidate.amount <= 10_000)
    .sort((a, b) => a.amount - b.amount);
  if (!valid.length) {
    return {
      price: null,
      currency: 'EUR',
      source: null,
      partialFare: false,
      priceCandidates: [],
    };
  }
  // The requested class, not a blanket exclusion: a first_class:true request got no price at
  // all, because every first-class ticket was dropped regardless of what was asked for.
  const eligible = valid.filter((candidate) => candidate.eligibilityKnown && candidate.firstClass === wantFirstClass);
  const fullFares = eligible.filter((candidate) => !candidate.partialFare);
  const selected = (fullFares.length ? fullFares : eligible)[0];
  if (!selected) {
    return {price: null, currency: 'EUR', source: null, partialFare: false, priceCandidates: valid.slice(0, 12)};
  }
  return {
    price: selected.amount,
    currency: selected.currency,
    source: `fallback:${selected.path}`,
    partialFare: Boolean(selected.partialFare),
    priceCandidates: valid.slice(0, 12),
    fareName: selected.fareName,
    eligibilityKnown: true,
  };
}

// A bestMoney() result is only safe to show or use in a calculation (split savings, "do we
// already have a price") when it is a verified regular-adult, non-partial fare. journey.price
// fallbacks and unclassified/partial tickets set price to a non-null amount with
// eligibilityKnown false or partialFare true - callers that only checked `price !== null` were
// using fares /search itself refuses to show.
function usablePrice(money) {
  return money.eligibilityKnown === true && !money.partialFare ? money.price : null;
}

function dateValue(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isoValue(value) {
  const date = dateValue(value);
  return date ? date.toISOString() : null;
}

function plannedDeparture(item) {
  return item?.plannedDeparture || item?.departure || null;
}

function plannedArrival(item) {
  return item?.plannedArrival || item?.arrival || null;
}

function minutesBetween(start, end) {
  const a = dateValue(start)?.getTime();
  const b = dateValue(end)?.getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.round((b - a) / 60000);
}

function buildDbUrl(from, to, departure, bestPrice = false) {
  const dt = dateValue(departure);
  const local = dt ? new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(dt).replace(' ', 'T') : String(departure);
  const soid = `A=1@O=${from.name}@L=${from.id}@`;
  const zoid = `A=1@O=${to.name}@L=${to.id}@`;
  const params = new URLSearchParams({
    sts: 'true', so: from.name, zo: to.name, soid, zoid,
    hd: local, hza: 'D', ar: 'false', s: 'true', d: 'false',
    fm: 'false', bp: bestPrice ? 'true' : 'false', dlt: 'false', dltv: 'false',
  });
  return `https://www.bahn.de/buchung/fahrplan/suche#${params.toString()}`;
}

function normalizeStopover(stopover) {
  const stop = stopover?.stop || {};
  return {
    id: stop.id ? String(stop.id) : null,
    name: stop.name || null,
    arrival: isoValue(plannedArrival(stopover)),
    departure: isoValue(plannedDeparture(stopover)),
    platform: stopover?.plannedArrivalPlatform || stopover?.arrivalPlatform || stopover?.plannedDeparturePlatform || stopover?.departurePlatform || null,
    latitude: Number.isFinite(Number(stop?.location?.latitude)) ? Number(stop.location.latitude) : null,
    longitude: Number.isFinite(Number(stop?.location?.longitude)) ? Number(stop.location.longitude) : null,
  };
}

// Verspätung in Minuten: aus den Sekunden der Auskunft, sonst aus Ist- gegen Plan-Zeit.
function delayMinutes(seconds, actual, planned) {
  const direct = Number(seconds);
  if (seconds != null && Number.isFinite(direct)) return Math.round(direct / 60);
  const a = dateValue(actual)?.getTime();
  const b = dateValue(planned)?.getTime();
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((a - b) / 60000) : null;
}

function normalizeRemarks(remarks) {
  return (Array.isArray(remarks) ? remarks : []).slice(0, 20).filter(x => x && typeof x === 'object').map(x =>
    Object.fromEntries(['type', 'code', 'text', 'summary', 'url'].filter(k => typeof x[k] === 'string').map(k => [k, x[k].slice(0, 4000)]))
  ).filter(x => x.text || x.summary);
}

function normalizeLeg(leg) {
  return {
    trip_id: leg?.tripId ? String(leg.tripId) : null,
    line: leg?.line?.name || leg?.line?.productName || null,
    line_name: leg?.line?.name || leg?.line?.productName || null,
    direction: leg?.direction || null,
    train_number: leg?.line?.fahrtNr != null ? String(leg.line.fahrtNr) : null,
    train_type: leg?.line?.productName || leg?.line?.product || null,
    product: leg?.line?.product || null,
    operator: leg?.line?.operator?.name || leg?.line?.operator || null,
    mode: leg?.line?.mode || null,
    origin: {
      id: leg?.origin?.id ? String(leg.origin.id) : null,
      name: leg?.origin?.name || null,
    },
    destination: {
      id: leg?.destination?.id ? String(leg.destination.id) : null,
      name: leg?.destination?.name || null,
    },
    departure: isoValue(plannedDeparture(leg)),
    arrival: isoValue(plannedArrival(leg)),
    cancelled: Boolean(leg?.cancelled),
    remarks: normalizeRemarks(leg?.remarks),
    departure_delay_minutes: delayMinutes(leg?.departureDelay, leg?.departure, leg?.plannedDeparture),
    arrival_delay_minutes: delayMinutes(leg?.arrivalDelay, leg?.arrival, leg?.plannedArrival),
    platform: leg?.departurePlatform || null,
    planned_platform: leg?.plannedDeparturePlatform || null,
    walking: Boolean(leg?.walking),
    stopovers: Array.isArray(leg?.stopovers) ? leg.stopovers.map(normalizeStopover) : [],
  };
}

function normalizeJourney(journey, from, to, mode, index, profileName, {firstClass = false, cacheForSplit = true} = {}) {
  const legs = (journey?.legs || []).filter((leg) => !leg?.walking);
  if (!legs.length) return null;
  const first = legs[0];
  const last = legs.at(-1);
  const departure = plannedDeparture(first);
  const arrival = plannedArrival(last);
  if (!departure || !arrival) return null;
  const money = bestMoney(journey, {firstClass});
  const usable = usablePrice(money);
  // Departure-board lookups only read .legs[0] off these results and never see the analysis
  // token; caching them anyway filled the 200-entry cache with tokens nobody can redeem and
  // evicted real /split tokens long before their 15-minute TTL (Issue: analysis tokens expiring
  // early under ordinary multi-user traffic).
  const analysisToken = cacheForSplit ? cacheJourney(journey, {
    from,
    to,
    mode,
    profileName,
    cffiSessionKey: currentCffiSessionKey(),
  }) : null;
  const normalSearchUrl = buildDbUrl(from, to, departure, false);
  const bestPriceSearchUrl = buildDbUrl(from, to, departure, true);
  return {
    id: `${profileName}-${index}`,
    provider: 'Deutsche Bahn',
    provider_code: profileName,
    db_source: profileName,
    analysis_profile: profileName,
    type: 'train',
    mode,
    origin: from.name,
    destination: to.name,
    origin_id: from.id,
    destination_id: to.id,
    departure: isoValue(departure),
    arrival: isoValue(arrival),
    duration_minutes: minutesBetween(departure, arrival),
    transfers: Math.max(0, legs.length - 1),
    price: mode === 'deutschlandticket' ? 0 : usable,
    listed_price: money.price,
    currency: money.currency,
    price_source: money.source,
    fare_name: money.fareName || null,
    price_is_partial: Boolean(money.partialFare),
    price_candidates: money.priceCandidates,
    deutschlandticket_coverage: mode === 'deutschlandticket' ? 'voraussichtlich_abgedeckt' : null,
    booking_url: normalSearchUrl,
    db_search_links: {
      normal: {
        label: 'Normale DB-Suche',
        url: normalSearchUrl,
        purpose: 'Konkrete Verbindung auf bahn.de öffnen und den aktuellen Endpreis prüfen.',
      },
      best_price: {
        label: 'DB-Bestpreissuche',
        url: bestPriceSearchUrl,
        purpose: 'Günstigste DB-Angebote für einen zukünftigen Reisetag über verschiedene Abfahrtszeiten prüfen.',
      },
    },
    analysis_token: analysisToken,
    legs: legs.map(normalizeLeg),
  };
}

function lineLabel(leg) {
  return String(leg?.line?.name || leg?.line?.productName || '').trim().toUpperCase();
}

function isDeutschlandticketJourney(journey) {
  for (const leg of journey?.legs || []) {
    if (leg?.walking) continue;
    const product = String(leg?.line?.product || '').toLowerCase();
    const label = lineLabel(leg);
    if (product === 'national' || product === 'nationalexpress') return false;
    if (/^(ICE|IC|EC|ECE|TGV|RJ|RJX|NJ|FLX)\b/.test(label)) return false;
  }
  return true;
}

async function refreshJourneySafely(client, profileName, journey, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!journey?.refreshToken || body.with_prices === false) return journey;
  if (profileName === 'dbnav' && dbnavCircuitOpen()) {
    return {...journey, price_refresh_error: 'dbnav temporarily blocked'};
  }
  try {
    const update = await withTimeout(client.refreshJourney(journey.refreshToken, {
      stopovers: true,
      remarks: true,
      tickets: true,
      firstClass: Boolean(body.first_class),
      age: Number.isInteger(body.age) ? body.age : undefined,
      deutschlandTicketDiscount: Boolean(body.has_deutschlandticket),
      language: 'de',
    }), timeoutMs, `${profileName} refresh journey`);
    const refreshed = update?.journey || update;
    return refreshed?.legs ? refreshed : journey;
  } catch (error) {
    if (profileName === 'dbnav' && (error?.code === 'OPS_BLOCKED' || errorText(error).includes('OPS_BLOCKED'))) {
      markDbnavBlocked();
    }
    return {...journey, price_refresh_error: errorText(error)};
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, items.length || 1)}, run));
  return results;
}

// Like mapWithConcurrency, but a budget overrun returns whatever finished instead of throwing
// away every already-computed result. The old code raced the whole mapWithConcurrency call
// against the same SPLIT_TIMEOUT_MS it used as the per-point "give up" threshold, so the
// per-point check could only fire at the same moment the overall race rejected - any split that
// ran past its budget lost every option it had already found, not just the slow ones.
async function mapWithConcurrencyBudget(items, concurrency, worker, budgetMs) {
  const results = new Array(items.length);
  const deadline = Date.now() + budgetMs;
  let next = 0;
  async function run() {
    while (true) {
      if (Date.now() >= deadline) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  const runners = Promise.all(Array.from({length: Math.min(concurrency, items.length || 1)}, run));
  await Promise.race([runners, new Promise((resolve) => setTimeout(resolve, budgetMs))]);
  return results;
}

async function searchWithProfile(profileName, body, {cacheForSplit = true} = {}) {
  const transportMode = groundTransportMode(body);
  const client = clients[profileName];
  if (!client) throw new Error(`unknown DB profile: ${profileName}`);
  const mode = body.mode === 'deutschlandticket' ? 'deutschlandticket' : 'all';
  const departure = body.departure ? new Date(body.departure) : null;
  const arrival = body.arrival ? new Date(body.arrival) : null;
  const arrivalBefore = body.arrival_before ? new Date(body.arrival_before) : null;
  // Pure input-shape checks first, before any upstream lookup: a malformed timestamp used to
  // trigger up to four location-resolution requests first and still come back 200 {status:'empty'}.
  if (!departure && !arrival) throw new HttpError(400, 'departure or arrival ISO timestamp required');
  if (departure && Number.isNaN(departure.getTime())) throw new HttpError(400, 'invalid departure ISO timestamp');
  if (arrival && Number.isNaN(arrival.getTime())) throw new HttpError(400, 'invalid arrival ISO timestamp');
  if (arrivalBefore && Number.isNaN(arrivalBefore.getTime())) throw new HttpError(400, 'invalid arrival_before ISO timestamp');
  const [origin, destination] = await Promise.all([
    resolveLocation(client, body.origin, profileName, body.origin_id),
    resolveLocation(client, body.destination, profileName, body.destination_id),
  ]);
  const maxResults = Math.min(Math.max(Number(body.results || 8), 1), 48);
  const options = {
    results: maxResults,
    stopovers: true,
    remarks: true,
    products: transportProducts(transportMode, mode),
    notOnlyFastRoutes: transportMode !== 'all' || mode === 'deutschlandticket' || body.not_only_fast_routes === true,
    language: 'de',
  };
  if (arrival) options.arrival = arrival;
  else options.departure = departure;
  if (mode === 'all' && body.bestprice === true) options.bestprice = true;
  if (Number.isInteger(body.max_transfers) && body.max_transfers >= 0) {
    options.transfers = body.max_transfers;
  }

  const response = await withTimeout(
    client.journeys(origin.id, destination.id, options),
    REQUEST_TIMEOUT_MS,
    `${profileName} journey search`,
  );
  let journeys = Array.isArray(response?.journeys) ? response.journeys : [];
  journeys = journeys.filter((journey) => journeyMatchesTransport(journey, transportMode));
  if (mode === 'deutschlandticket') journeys = journeys.filter(isDeutschlandticketJourney);

  const refreshLimit = mode === 'all' && body.with_prices !== false ? Math.min(journeys.length, 4) : 0;
  const head = journeys.slice(0, refreshLimit);
  const refreshedHead = await mapWithConcurrency(head, 2, (journey) => (
    refreshJourneySafely(client, profileName, journey, body)
  ));
  journeys = [...refreshedHead, ...journeys.slice(refreshLimit)];

  const normalized = journeys
    .filter((journey) => journeyMatchesTransport(journey, transportMode))
    .map((journey, index) => normalizeJourney(journey, origin, destination, mode, index, profileName, {
      firstClass: Boolean(body.first_class), cacheForSplit,
    }))
    .filter(Boolean)
    .filter((journey) => !arrivalBefore || (journey.arrival && new Date(journey.arrival) <= arrivalBefore))
    .slice(0, maxResults);

  const priced = normalized.filter((journey) => Number(journey.price) > 0).length;
  return {
    status: normalized.length ? 'ok' : 'empty',
    source: profileName,
    mode,
    origin,
    destination,
    journeys: normalized,
    earlier_ref: response?.earlierRef || null,
    later_ref: response?.laterRef || null,
    diagnostics: {
      returned: normalized.length,
      priced,
      price_refreshes: refreshLimit,
      bestprice: mode === 'all' && body.bestprice === true,
      not_only_fast_routes: options.notOnlyFastRoutes === true,
      time_mode: arrival ? 'arrival' : 'departure',
      arrival_before: arrivalBefore ? arrivalBefore.toISOString() : null,
      transport_mode: transportMode,
    },
  };
}

async function searchJourneys(body) {
  groundTransportMode(body);
  const attempts = [];
  let scheduleFallback = null;
  const wantsPrices = body.mode !== 'deutschlandticket' && body.with_prices !== false;

  for (const profileName of PROFILE_ORDER) {
    if (profileName === 'dbnav' && dbnavCircuitOpen()) {
      attempts.push({profile: profileName, ok: false, skipped: true, error: 'dbnav temporarily blocked'});
      continue;
    }
    try {
      // A refresh nested inside searchWithProfile swallows its own OPS_BLOCKED (refreshJourneySafely
      // returns the journey unpriced rather than throwing), so the circuit it just opened must
      // survive this success path. Comparing before/after catches that without clearing a block a
      // concurrent request set for an unrelated reason.
      const blockedBefore = dbnavBlockedUntil;
      const result = profileName === 'dbnav'
        ? await withDbnavSlot(() => searchWithProfile(profileName, body))
        : await searchWithProfile(profileName, body);
      if (profileName === 'dbnav' && dbnavBlockedUntil === blockedBefore) dbnavBlockedUntil = 0;
      const priced = Number(result?.diagnostics?.priced || 0);
      attempts.push({
        profile: profileName,
        ok: true,
        routes: result.journeys.length,
        priced,
      });
      if (!result.journeys.length) continue;
      if (!wantsPrices || priced > 0) return {...result, attempts};
      if (!scheduleFallback) scheduleFallback = result;
    } catch (error) {
      if (profileName === 'dbnav' && error?.code === 'DBNAV_CIRCUIT_OPEN') {
        attempts.push({profile: profileName, ok: false, skipped: true, error: 'dbnav temporarily blocked'});
        continue;
      }
      if (profileName === 'dbnav' && error?.code === 'DBNAV_BUSY') {
        attempts.push({profile: profileName, ok: false, skipped: true, error: errorText(error)});
        continue;
      }
      if (profileName === 'dbnav' && (error?.code === 'OPS_BLOCKED' || errorText(error).includes('OPS_BLOCKED'))) {
        markDbnavBlocked();
      }
      // Malformed input (missing/invalid timestamps, bad transport_mode) is a 400 regardless of
      // which profile hit it first, and searchWithProfile now validates it before any upstream
      // lookup; a client could not previously tell a bad request from a genuine "no connections
      // found", because it came back 200 {status:'empty'} either way. A 404 (this profile's own
      // station index has no match) still falls through to the next profile, same as /departures.
      if (error instanceof HttpError && error.status === 400) throw error;
      attempts.push({profile: profileName, ok: false, error: errorText(error)});
    }
  }

  if (scheduleFallback) {
    return {...scheduleFallback, attempts, status: 'ok_without_price'};
  }
  return {
    status: 'empty',
    source: null,
    mode: body.mode === 'deutschlandticket' ? 'deutschlandticket' : 'all',
    journeys: [],
    attempts,
  };
}

function normalizeDeparture(item, station) {
  const planned = isoValue(item.plannedWhen || item.when);
  const expected = isoValue(item.when || item.plannedWhen);
  if (!planned || !expected || !item.line) return null;
  const sameId = (value) => value != null && String(value).replace(/^0+(?=\d)/, '') === String(station.id).replace(/^0+(?=\d)/, '');
  const stationVerified = sameId(item.stop?.id) || sameId(item.stop?.station?.id)
    || sameId(item.stop?.parent?.id) || sameId(item.stop?.parentStation?.id ?? item.stop?.parentStation);
  return {
    trip_id: item.tripId || null, station_id: item.stop?.id || station.id,
    station: item.stop?.name || station.name, line: item.line.name || null,
    train_number: item.line.fahrtNr != null ? String(item.line.fahrtNr) : null,
    product: item.line.product || null, operator: item.line.operator?.name || null,
    direction: item.direction || null, planned_departure: planned, expected_departure: expected,
    delay_minutes: delayMinutes(item.delay, item.when, item.plannedWhen),
    platform: item.platform || null, planned_platform: item.plannedPlatform || null,
    cancelled: Boolean(item.cancelled),
    remarks: normalizeRemarks(item.remarks),
    station_match_verified: stationVerified,
  };
}

async function departuresWithProfile(profileName, body) {
  const transportMode = groundTransportMode(body);
  const client = clients[profileName];
  const when = new Date(body.when || Date.now());
  if (Number.isNaN(when.getTime())) throw new HttpError(400, 'invalid departure time');
  const duration = body.duration_minutes ?? 90;
  const limit = body.limit ?? 8;
  if (!Number.isInteger(duration) || duration < 1 || duration > 360 || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new HttpError(400, 'duration_minutes must be 1..360 and limit 1..20');
  }
  if (typeof body.station !== 'string' || !body.station.trim() || body.station.length > 120) throw new HttpError(400, 'station is required, max 120 characters');
  if (body.destination != null && (typeof body.destination !== 'string' || !body.destination.trim() || body.destination.length > 120)) throw new HttpError(400, 'invalid destination');
  const station = await resolveLocation(client, body.station, profileName, body.station_id);
  let raw;
  if (body.destination) {
    // A destination is a real journey constraint, not a guessed train headsign.
    const journeys = await searchWithProfile(profileName, {
      origin: body.station, origin_id: body.station_id,
      destination: body.destination, destination_id: body.destination_id,
      departure: when.toISOString(), results: Math.min(limit * 2, 40), with_prices: false,
      mode: body.deutschlandticket_only ? 'deutschlandticket' : 'all', transport_mode: transportMode,
    }, {cacheForSplit: false});
    raw = journeys.journeys.map((journey) => journey.legs[0]).filter(Boolean).map((leg) => ({
      tripId: leg.trip_id, stop: leg.origin, line: {name: leg.line, product: leg.product},
      plannedWhen: leg.departure,
      when: new Date(new Date(leg.departure).getTime() + (leg.departure_delay_minutes || 0) * 60000).toISOString(),
      direction: leg.direction || leg.destination?.name, delay: leg.departure_delay_minutes == null ? null : leg.departure_delay_minutes * 60,
      platform: leg.platform, plannedPlatform: leg.planned_platform, cancelled: leg.cancelled, remarks: leg.remarks,
    }));
  } else {
    const response = await withTimeout(client.departures(station.id, {
      when, duration: profileName === 'dbnav' ? Math.min(duration, 60) : duration, results: Math.min(limit * 3, 60), remarks: true,
      products: transportProducts(transportMode, body.deutschlandticket_only ? 'deutschlandticket' : 'all'),
    }), REQUEST_TIMEOUT_MS, `${profileName} departures`);
    if (!Array.isArray(response?.departures)) throw new Error('invalid departure response schema');
    raw = response.departures;
  }
  const end = when.getTime() + duration * 60000;
  const seen = new Set();
  const items = raw.filter((item) => journeyMatchesTransport({legs: [{line: item.line}]}, transportMode))
    .filter((item) => !body.deutschlandticket_only || (deutschlandticketProducts[item.line?.product] === true
      && isDeutschlandticketJourney({legs: [{line: item.line}]})))
    .map((item) => normalizeDeparture(item, station)).filter(Boolean)
    .filter((item) => new Date(item.expected_departure).getTime() >= when.getTime() && new Date(item.expected_departure).getTime() <= end)
    .filter((item) => {
      const key = JSON.stringify([item.trip_id, item.line, item.station_id, item.planned_departure, item.direction]);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).sort((a, b) => new Date(a.expected_departure) - new Date(b.expected_departure));
  return {
    status: items.some((item) => item.station_match_verified && !item.cancelled) ? 'ok' : 'empty', source: profileName,
    station, destination: body.destination || null, when: when.toISOString(), transport_mode: transportMode,
    source_window_minutes: profileName === 'dbnav' && !body.destination ? Math.min(duration, 60) : duration,
    departures: items.filter((item) => item.station_match_verified && !item.cancelled).slice(0, limit),
    cancelled_departures: items.filter((item) => item.station_match_verified && item.cancelled).slice(0, limit),
    related_departures: items.filter((item) => !item.station_match_verified).slice(0, limit),
    ticket_coverage: body.deutschlandticket_only ? 'local_transport_types_only_tariff_not_verified' : 'not_checked',
  };
}

async function searchDepartures(body) {
  groundTransportMode(body);
  const attempts = [];
  let empty = null;
  for (const profileName of PROFILE_ORDER) {
    try {
      const result = profileName === 'dbnav'
        ? await withDbnavSlot(() => departuresWithProfile(profileName, body))
        : await departuresWithProfile(profileName, body);
      attempts.push({profile: profileName, ok: true, departures: result.departures.length});
      if (result.departures.length || result.cancelled_departures.length) return {...result, attempts};
      empty ??= result;
    } catch (error) {
      // A 404 here is resolveLocation saying THIS profile's own station index has no match for
      // the name, not that the request is invalid - the other profile may still resolve it, same
      // as 404s are treated in searchJourneys. Genuine input errors (missing/invalid body fields)
      // are 400s and still abort immediately.
      if (error instanceof HttpError && error.status !== 404) throw error;
      attempts.push({profile: profileName, ok: false, code: error?.code || (error instanceof HttpError ? `HTTP_${error.status}` : 'UPSTREAM_ERROR')});
    }
  }
  return empty ? {...empty, attempts} : {status: 'failed', departures: [], attempts};
}

function stationMatches(left, right) {
  if (!left || !right) return false;
  if (left.id && right.id && String(left.id) === String(right.id)) return true;
  const leftName = normalizeText(left.name);
  const rightName = normalizeText(right.name);
  return Boolean(leftName && rightName && leftName === rightName);
}

function compactSequence(values) {
  const compact = [];
  for (const value of values) {
    if (!value) continue;
    if (compact.at(-1) !== value) compact.push(value);
  }
  return compact;
}

function journeySignatureFromLegs(legs) {
  const transitLegs = (legs || []).filter((leg) => !leg?.walking);
  return {
    tripIds: compactSequence(transitLegs.map((leg) => leg?.tripId ? String(leg.tripId) : null)),
    lines: compactSequence(transitLegs.map((leg) => lineLabel(leg)).filter(Boolean)),
  };
}

function expectedSignatureForPoint(journey, point, side) {
  const legs = (journey?.legs || []).filter((leg) => !leg?.walking);
  let selected;
  if (side === 'first') {
    selected = legs.slice(0, point.legIndex + 1);
  } else {
    selected = legs.slice(point.withinLeg ? point.legIndex : point.nextLegIndex);
  }
  return journeySignatureFromLegs(selected);
}

function sameSequence(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function candidateMatchesExpected(candidate, expected) {
  const actual = journeySignatureFromLegs(candidate?.legs || []);
  if (expected.tripIds.length && actual.tripIds.length
      && sameSequence(actual.tripIds, expected.tripIds)) {
    return true;
  }
  if (expected.lines.length && actual.lines.length
      && sameSequence(actual.lines, expected.lines)) {
    return true;
  }
  return false;
}

function extractSplitPoints(journey) {
  const transitLegs = (journey?.legs || []).filter((leg) => !leg?.walking);
  const points = [];
  const seen = new Set();

  const addPoint = (point) => {
    if (!point?.station?.id || !point.arrival || !point.departure) return;
    if (point.arrival > point.departure) return;
    const key = `${point.station.id}|${point.arrival.getTime()}|${point.departure.getTime()}`;
    if (seen.has(key)) return;
    seen.add(key);
    points.push(point);
  };

  // Stops within one train are valid split points when both timestamps exist.
  transitLegs.forEach((leg, legIndex) => {
    const stopovers = Array.isArray(leg?.stopovers) ? leg.stopovers : [];
    stopovers.forEach((stopover, stopIndex) => {
      if (stopIndex === 0 || stopIndex === stopovers.length - 1) return;
      const stop = stopover?.stop;
      addPoint({
        station: stop?.id ? {id: String(stop.id), name: stop.name || String(stop.id)} : null,
        arrival: dateValue(plannedArrival(stopover)),
        departure: dateValue(plannedDeparture(stopover)),
        legIndex,
        nextLegIndex: legIndex,
        stopIndex,
        withinLeg: true,
        transferPoint: false,
        line: lineLabel(leg),
      });
    });
  });

  // At a transfer the incoming leg often has only arrival and the outgoing leg
  // only departure. Combine both legs instead of silently losing the station.
  for (let legIndex = 0; legIndex < transitLegs.length - 1; legIndex += 1) {
    const incoming = transitLegs[legIndex];
    const outgoing = transitLegs[legIndex + 1];
    if (!stationMatches(incoming?.destination, outgoing?.origin)) continue;
    const station = incoming.destination?.id ? incoming.destination : outgoing.origin;
    addPoint({
      station: {
        id: String(station.id),
        name: station.name || String(station.id),
      },
      arrival: dateValue(plannedArrival(incoming)),
      departure: dateValue(plannedDeparture(outgoing)),
      legIndex,
      nextLegIndex: legIndex + 1,
      stopIndex: null,
      withinLeg: false,
      transferPoint: true,
      line: `${lineLabel(incoming)} -> ${lineLabel(outgoing)}`,
    });
  }

  return points.sort((a, b) => a.departure - b.departure);
}

function selectSplitPoints(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const selected = [];
  const used = new Set();
  const add = (point) => {
    const key = `${point.station.id}|${point.departure.getTime()}`;
    if (!used.has(key) && selected.length < maxPoints) {
      used.add(key);
      selected.push(point);
    }
  };
  points.filter((point) => point.transferPoint).forEach(add);
  const remaining = points.filter((point) => !used.has(`${point.station.id}|${point.departure.getTime()}`));
  const slots = maxPoints - selected.length;
  for (let index = 0; index < slots && remaining.length; index += 1) {
    const position = Math.min(remaining.length - 1, Math.floor(((index + 1) * remaining.length) / (slots + 1)));
    add(remaining[position]);
  }
  for (const point of remaining) add(point);
  return selected.sort((a, b) => a.departure - b.departure);
}

function journeyTimeScore(journey, expectedDeparture, expectedArrival) {
  const legs = (journey?.legs || []).filter((leg) => !leg?.walking);
  if (!legs.length) return Number.POSITIVE_INFINITY;
  const dep = dateValue(plannedDeparture(legs[0]));
  const arr = dateValue(plannedArrival(legs.at(-1)));
  if (!dep || !arr) return Number.POSITIVE_INFINITY;
  const depDiff = Math.abs(dep - expectedDeparture);
  const arrDiff = expectedArrival ? Math.abs(arr - expectedArrival) : 0;
  if (depDiff > 120_000 || arrDiff > 15 * 60_000) return Number.POSITIVE_INFINITY;
  return depDiff + arrDiff * 0.35;
}

async function ensurePricedJourney(client, profileName, journey, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  // Only skip the refresh for a price /search itself would show; journey.price fallbacks and
  // unclassified/partial fares need a real refresh to find out whether a usable price exists.
  if (usablePrice(bestMoney(journey, {firstClass: Boolean(body.first_class)})) !== null) return journey;
  return refreshJourneySafely(client, profileName, journey, {...body, with_prices: true}, timeoutMs);
}

async function ensurePricedJourneyWithProfileGate(client, profileName, journey, body) {
  if (usablePrice(bestMoney(journey, {firstClass: Boolean(body.first_class)})) !== null) return journey;
  if (profileName === 'dbnav') {
    return withDbnavSlot(() => ensurePricedJourney(client, profileName, journey, body));
  }
  return ensurePricedJourney(client, profileName, journey, body);
}

async function findExactJourney(client, profileName, from, to, targetDeparture, expectedArrival, expectedSignature, body) {
  // Hold one dbnav slot through both the lookup and any price refresh. Releasing it
  // between the two calls let split analyses exceed the global dbnav limit.
  const lookup = async () => {
    const response = await withTimeout(client.journeys(from, to, {
      departure: targetDeparture,
      results: 6,
      stopovers: true,
      remarks: true,
      notOnlyFastRoutes: true,
      transfers: 8,
      firstClass: Boolean(body.first_class),
      age: Number.isInteger(body.age) ? body.age : undefined,
      language: 'de',
      products: allProducts,
    }), SPLIT_REQUEST_TIMEOUT_MS, `${profileName} split journey ${from} -> ${to}`);

    const candidates = (response?.journeys || [])
      .filter((journey) => candidateMatchesExpected(journey, expectedSignature))
      .map((journey) => ({journey, score: journeyTimeScore(journey, targetDeparture, expectedArrival)}))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((a, b) => a.score - b.score);
    if (!candidates.length) return null;
    return ensurePricedJourney(client, profileName, candidates[0].journey, body, SPLIT_REQUEST_TIMEOUT_MS);
  };
  return profileName === 'dbnav' ? withDbnavSlot(lookup) : lookup();
}

function normalizeSplitSegment(journey, money, index) {
  const legs = (journey?.legs || []).filter((leg) => !leg?.walking);
  const first = legs[0];
  const last = legs.at(-1);
  return {
    id: `split-segment-${index}`,
    origin: first?.origin?.name || null,
    origin_id: first?.origin?.id ? String(first.origin.id) : null,
    destination: last?.destination?.name || null,
    destination_id: last?.destination?.id ? String(last.destination.id) : null,
    departure: isoValue(plannedDeparture(first)),
    arrival: isoValue(plannedArrival(last)),
    price: money.price,
    currency: money.currency,
    price_source: money.source,
    fare_name: money.fareName || null,
    price_is_partial: Boolean(money.partialFare),
    legs: legs.map(normalizeLeg),
  };
}

async function analyzeSplitPoint(client, profileName, point, journey, body) {
  const legs = (journey?.legs || []).filter((leg) => !leg?.walking);
  const origin = legs[0]?.origin;
  const destination = legs.at(-1)?.destination;
  const originalDeparture = dateValue(plannedDeparture(legs[0]));
  const originalArrival = dateValue(plannedArrival(legs.at(-1)));
  if (!origin?.id || !destination?.id || !originalDeparture || !originalArrival) {
    throw new Error('original journey lacks station IDs or timestamps');
  }

  const firstSignature = expectedSignatureForPoint(journey, point, 'first');
  const secondSignature = expectedSignatureForPoint(journey, point, 'second');
  const [first, second] = await Promise.all([
    findExactJourney(client, profileName, String(origin.id), point.station.id, originalDeparture, point.arrival, firstSignature, body),
    findExactJourney(client, profileName, point.station.id, String(destination.id), point.departure, originalArrival, secondSignature, body),
  ]);
  if (!first || !second) return {status: 'no_exact_match'};

  const wantFirstClass = Boolean(body.first_class);
  const firstMoney = bestMoney(first, {firstClass: wantFirstClass});
  const secondMoney = bestMoney(second, {firstClass: wantFirstClass});
  // eligibilityKnown false covers journey.price fallbacks and unclassified fares: a price
  // /search itself would hide, that split analysis used to accept as the segment's "from" fare.
  if (firstMoney.price === null || secondMoney.price === null
      || firstMoney.eligibilityKnown !== true || secondMoney.eligibilityKnown !== true) {
    return {status: 'price_missing'};
  }
  if (firstMoney.partialFare || secondMoney.partialFare) return {status: 'partial_price'};

  const firstLegs = (first.legs || []).filter((leg) => !leg?.walking);
  const secondLegs = (second.legs || []).filter((leg) => !leg?.walking);
  const firstArrival = dateValue(plannedArrival(firstLegs.at(-1)));
  const secondDeparture = dateValue(plannedDeparture(secondLegs[0]));
  if (!firstArrival || !secondDeparture || firstArrival > secondDeparture) {
    return {status: 'invalid_connection'};
  }

  return {
    status: 'ok',
    profile: profileName,
    split_station: point.station,
    split_arrival: point.arrival.toISOString(),
    split_departure: point.departure.toISOString(),
    total_price: Math.round((firstMoney.price + secondMoney.price) * 100) / 100,
    segments: [normalizeSplitSegment(first, firstMoney, 1), normalizeSplitSegment(second, secondMoney, 2)],
  };
}

async function splitAnalyze(body) {
  cleanupCache();
  const token = String(body.analysis_token || '');
  const cached = journeyCache.get(token);
  if (!cached || cached.expiresAt <= Date.now()) {
    throw new HttpError(410, 'analysis token expired or unknown; repeat the journey search');
  }

  const profileName = cached.context?.profileName || 'dbnav';
  const client = clients[profileName];
  if (!client) throw new HttpError(500, `unknown cached DB profile: ${profileName}`);
  let journey = cached.journey;
  journey = await ensurePricedJourneyWithProfileGate(client, profileName, journey, body);
  const originalMoney = bestMoney(journey, {firstClass: Boolean(body.first_class)});
  if (originalMoney.price === null || originalMoney.partialFare || originalMoney.eligibilityKnown !== true) {
    return {
      status: 'unavailable',
      method: 'db-vendo-direct-two-ticket',
      profile: profileName,
      reason: 'Für die Gesamtverbindung wurde kein vollständiger, belastbarer DB-Preis geliefert.',
      split_options: [],
    };
  }

  const allPoints = extractSplitPoints(journey);
  if (!allPoints.length) {
    return {
      status: 'not_applicable',
      method: 'db-vendo-direct-two-ticket',
      profile: profileName,
      reason: 'Die Verbindung enthält keine nutzbaren Zwischenhalte für eine Teilung.',
      original_price: originalMoney.price,
      currency: originalMoney.currency,
      split_options: [],
    };
  }

  const maxPoints = Math.min(Math.max(Number(body.max_split_points || 4), 1), 10);
  const points = selectSplitPoints(allPoints, maxPoints);
  const diagnostics = [];

  // A budget overrun now keeps whatever points already finished instead of discarding them: the
  // old per-point deadline used the same SPLIT_TIMEOUT_MS as the overall race around it, so it
  // could only trigger at the moment the overall race was already rejecting the whole response.
  const rawResults = await mapWithConcurrencyBudget(points, 2, async (point) => {
    try {
      return await analyzeSplitPoint(client, profileName, point, journey, body);
    } catch (error) {
      return {status: 'failed', split_station: point.station, error: errorText(error)};
    }
  }, SPLIT_TIMEOUT_MS);
  const results = rawResults.map((result, index) => result || {status: 'timeout', split_station: points[index].station});

  const splitOptions = [];
  for (const result of results) {
    if (result?.status === 'ok') {
      const savings = Math.round((originalMoney.price - result.total_price) * 100) / 100;
      if (savings > 0) splitOptions.push({...result, savings});
      else diagnostics.push({status: 'not_cheaper', split_station: result.split_station, total_price: result.total_price});
    } else {
      diagnostics.push(result);
    }
  }
  splitOptions.sort((a, b) => b.savings - a.savings || a.total_price - b.total_price);

  return {
    status: splitOptions.length ? 'success' : 'no_saving_found',
    method: 'db-vendo-direct-two-ticket',
    profile: profileName,
    original_price: originalMoney.price,
    currency: originalMoney.currency,
    checked_split_points: points.length,
    available_split_points: allPoints.length,
    limited: allPoints.length > points.length,
    split_options: splitOptions.slice(0, 5),
    diagnostics,
  };
}

async function runSelfTests() {
  if (PROFILE_ORDER.join(',') !== 'dbnav,db') {
    throw new Error(`self-test profile order failed: ${PROFILE_ORDER.join(',')}`);
  }
  if (terminalCompatibility('Flughafen BER - Terminal 1-2', 'Flughafen BER - Terminal 5 [Bus Terminal]') >= 0) {
    throw new Error('self-test terminal mismatch was not rejected');
  }
  if (terminalCompatibility('Flughafen BER - Terminal 1-2', 'Flughafen BER - Terminal 1') <= 0) {
    throw new Error('self-test terminal overlap was not preferred');
  }
  if (airportIdentityCompatible('Flughafen BER - Terminal 1-2', 'Flughafen Köln/Bonn Terminal 1, Köln')) {
    throw new Error('self-test BER was confused with Köln/Bonn');
  }
  if (airportIdentityCompatible('Flughafen BER - Terminal 1-2', 'Frankfurt (Main) Flughafen Terminal 2')) {
    throw new Error('self-test BER was confused with Frankfurt');
  }
  if (!airportIdentityCompatible('Flughafen BER - Terminal 1-2', 'Flughafen BER - Terminal 1-2')) {
    throw new Error('self-test BER exact airport identity was rejected');
  }
  const airportResolverClient = {
    locations: async () => [
      {type: 'station', id: 'cgn-t1', name: 'Flughafen Köln/Bonn Terminal 1, Köln'},
      {type: 'station', id: 'fra-t2', name: 'Frankfurt (Main) Flughafen Terminal 2'},
      {type: 'station', id: 'ber-t12', name: 'Flughafen BER - Terminal 1-2'},
    ],
  };
  const resolvedBer = await resolveLocation(airportResolverClient, 'Flughafen BER - Terminal 1-2', 'self-test');
  if (resolvedBer.id !== 'ber-t12') {
    throw new Error(`self-test BER resolver selected wrong airport: ${JSON.stringify(resolvedBer)}`);
  }
  const wrongAirportOnlyClient = {
    locations: async () => [
      {type: 'station', id: 'cgn-t1', name: 'Flughafen Köln/Bonn Terminal 1, Köln'},
      {type: 'station', id: 'fra-t2', name: 'Frankfurt (Main) Flughafen Terminal 2'},
    ],
  };
  let wrongAirportRejected = false;
  try {
    await resolveLocation(wrongAirportOnlyClient, 'Flughafen BER - Terminal 1-2', 'self-test');
  } catch (error) {
    wrongAirportRejected = error?.status === 404;
  }
  if (!wrongAirportRejected) {
    throw new Error('self-test wrong-airport-only resolver did not fail closed');
  }
  const ticketMoney = bestMoney({
    tickets: [{name: "Erwachsenenpreis", priceObj: {amount: 5499, currency: 'EUR'}}],
  });
  if (ticketMoney.price !== 54.99) {
    throw new Error(`self-test ticket cents failed: ${ticketMoney.price}`);
  }
  const mixedTicketMoney = bestMoney({
    tickets: [
      {name: "Teilpreis", priceObj: {amount: 999, currency: 'EUR'}, partialFare: true},
      {name: "Erwachsenenpreis", priceObj: {amount: 5499, currency: 'EUR'}, partialFare: false},
    ],
  });
  if (mixedTicketMoney.price !== 54.99 || mixedTicketMoney.partialFare) {
    throw new Error(`self-test full fare preference failed: ${JSON.stringify(mixedTicketMoney)}`);
  }
  const classifiedFare = bestMoney({
    price: {amount: 3.50, currency: "EUR"},
    tickets: [{name: "Brandenburg-Berlin-Ticket Nacht", priceObj: {amount: 2700, currency: "EUR"}, firstClass: false}],
  });
  if (classifiedFare.price !== null) {
    throw new Error(`self-test regional group fare was exposed as regular adult fare: ${JSON.stringify(classifiedFare)}`);
  }
  const unclassifiedFare = bestMoney({tickets: [{name: "from", priceObj: {amount: 350, currency: "EUR"}}]});
  if (unclassifiedFare.price !== null) {
    throw new Error(`self-test unclassified reduced fare was exposed: ${JSON.stringify(unclassifiedFare)}`);
  }


  const journey = {
    legs: [
      {
        tripId: 'trip-a',
        line: {name: 'ICE 100'},
        origin: {id: 'start', name: 'Start'},
        destination: {id: 'split', name: 'Split'},
        plannedDeparture: '2030-08-15T06:00:00+02:00',
        plannedArrival: '2030-08-15T07:00:00+02:00',
        stopovers: [],
      },
      {
        tripId: 'trip-b',
        line: {name: 'RE 200'},
        origin: {id: 'split', name: 'Split'},
        destination: {id: 'end', name: 'End'},
        plannedDeparture: '2030-08-15T07:10:00+02:00',
        plannedArrival: '2030-08-15T08:00:00+02:00',
        stopovers: [],
      },
    ],
  };
  const points = extractSplitPoints(journey);
  if (points.length !== 1 || !points[0].transferPoint || points[0].station.id !== 'split') {
    throw new Error(`self-test transfer point failed: ${JSON.stringify(points)}`);
  }
  const expected = expectedSignatureForPoint(journey, points[0], 'second');
  if (!candidateMatchesExpected({legs: [journey.legs[1]]}, expected)) {
    throw new Error('self-test journey signature failed');
  }
  if (candidateMatchesExpected({legs: [journey.legs[0]]}, expected)) {
    throw new Error('self-test false journey match failed');
  }

  const originalDb = clients.db;
  const originalDbnav = clients.dbnav;
  const calls = [];
  const makeClient = (profileName, {failJourneys = false, priceCents = 5499} = {}) => ({
    locations: async (query) => [{type: 'station', id: query === 'Start' ? 'start' : 'end', name: query}],
    journeys: async () => {
      calls.push(`${profileName}:journeys`);
      if (failJourneys) throw new Error(`${profileName} intentionally failed`);
      return {
        journeys: [{
          refreshToken: `${profileName}-refresh`,
          legs: [{
            tripId: `${profileName}-trip`,
            line: {name: 'ICE 100', product: 'national'},
            origin: {id: 'start', name: 'Start'},
            destination: {id: 'end', name: 'End'},
            plannedDeparture: '2030-08-15T06:00:00+02:00',
            plannedArrival: '2030-08-15T08:00:00+02:00',
            stopovers: [],
          }],
        }],
      };
    },
    refreshJourney: async () => ({
      journey: {
        refreshToken: `${profileName}-refresh`,
        tickets: [{name: "Erwachsenenpreis", priceObj: {amount: priceCents, currency: 'EUR'}, partialFare: false}],
        legs: [{
          tripId: `${profileName}-trip`,
          line: {name: 'ICE 100', product: 'national'},
          origin: {id: 'start', name: 'Start'},
          destination: {id: 'end', name: 'End'},
          plannedDeparture: '2030-08-15T06:00:00+02:00',
          plannedArrival: '2030-08-15T08:00:00+02:00',
          stopovers: [],
        }],
      },
    }),
  });

  try {
    calls.length = 0;
    clients.dbnav = {
      locations: async (query) => [{type: 'station', id: query === 'Start' ? 'start' : 'end', name: query}],
      journeys: async (_origin, _destination, options) => {
        if (!options.departure || options.arrival) throw new Error('window self-test lost departure-based query');
        return {journeys: [
          {legs: [{
            tripId: 'regional-ok', line: {name: 'RE 1', product: 'regional'},
            origin: {id: 'start', name: 'Start'}, destination: {id: 'end', name: 'End'},
            plannedDeparture: '2030-08-15T06:30:00+02:00', plannedArrival: '2030-08-15T07:30:00+02:00', stopovers: [],
          }]},
          {legs: [{
            tripId: 'regional-late', line: {name: 'RE 2', product: 'regional'},
            origin: {id: 'start', name: 'Start'}, destination: {id: 'end', name: 'End'},
            plannedDeparture: '2030-08-15T10:30:00+02:00', plannedArrival: '2030-08-15T12:30:00+02:00', stopovers: [],
          }]},
        ]};
      },
      refreshJourney: async (journey) => ({journey}),
    };
    clients.db = makeClient('db', {priceCents: 9999});
    const bounded = await searchJourneys({
      origin: 'Start', destination: 'End', departure: '2030-08-15T06:00:00+02:00',
      arrival_before: '2030-08-15T11:45:00+02:00', mode: 'deutschlandticket', results: 8, with_prices: false,
    });
    if (bounded.journeys.length !== 1 || bounded.journeys[0]?.id?.includes('regional-late')) {
      throw new Error(`self-test bounded departure window failed: ${JSON.stringify(bounded)}`);
    }

    calls.length = 0;
    clients.dbnav = makeClient('dbnav', {priceCents: 4299});
    clients.db = makeClient('db', {priceCents: 9999});
    const primary = await searchJourneys({
      origin: 'Start', destination: 'End', departure: '2030-08-15T06:00:00+02:00',
      mode: 'all', results: 2, with_prices: true,
    });
    if (primary.source !== 'dbnav' || primary.journeys[0]?.price !== 42.99) {
      throw new Error(`self-test dbnav primary failed: ${JSON.stringify(primary)}`);
    }
    if (calls.some((call) => call.startsWith('db:'))) {
      throw new Error(`self-test db was called despite priced dbnav result: ${JSON.stringify(calls)}`);
    }
    if (primary.journeys[0]?.analysis_profile !== 'dbnav') {
      throw new Error(`self-test primary profile token failed: ${JSON.stringify(primary.journeys[0])}`);
    }

    calls.length = 0;
    clients.dbnav = makeClient('dbnav', {failJourneys: true});
    clients.db = makeClient('db', {priceCents: 5499});
    const fallback = await searchJourneys({
      origin: 'Start', destination: 'End', departure: '2030-08-15T06:00:00+02:00',
      mode: 'all', results: 2, with_prices: true,
    });
    if (fallback.source !== 'db' || fallback.journeys[0]?.price !== 54.99) {
      throw new Error(`self-test db fallback failed: ${JSON.stringify(fallback)}`);
    }
    if (fallback.attempts.map((attempt) => attempt.profile).join(',') !== 'dbnav,db') {
      throw new Error(`self-test fallback order failed: ${JSON.stringify(fallback.attempts)}`);
    }
    if (fallback.journeys[0]?.analysis_profile !== 'db') {
      throw new Error(`self-test fallback profile token failed: ${JSON.stringify(fallback.journeys[0])}`);
    }

    calls.length = 0;
    dbnavBlockedUntil = Date.now() + 5000;
    clients.dbnav = makeClient('dbnav', {priceCents: 4299});
    clients.db = makeClient('db', {priceCents: 5499});
    const circuitFallback = await searchJourneys({
      origin: 'Start', destination: 'End', departure: '2030-08-15T06:00:00+02:00',
      mode: 'all', results: 2, with_prices: true,
    });
    if (circuitFallback.source !== 'db' || circuitFallback.attempts[0]?.skipped !== true) {
      throw new Error(`self-test dbnav circuit fallback failed: ${JSON.stringify(circuitFallback)}`);
    }
    if (calls.some((call) => call.startsWith('dbnav:'))) {
      throw new Error(`self-test dbnav circuit still called dbnav: ${JSON.stringify(calls)}`);
    }
    dbnavBlockedUntil = 0;

    const blockedRefreshClient = {
      refreshJourney: async () => {
        const error = new Error('OPS_BLOCKED');
        error.code = 'OPS_BLOCKED';
        throw error;
      },
    };
    await refreshJourneySafely(
      blockedRefreshClient,
      'dbnav',
      {refreshToken: 'blocked-refresh', legs: [{plannedDeparture: '2030-08-15T06:00:00+02:00'}]},
      {with_prices: true},
    );
    if (!dbnavCircuitOpen()) {
      throw new Error('self-test refresh OPS_BLOCKED did not open dbnav circuit');
    }
    dbnavBlockedUntil = 0;

    // Split lookups must respect the dbnav circuit and the global concurrency gate.
    let splitCalls = 0;
    let splitActive = 0;
    let splitPeak = 0;
    const splitClient = {
      journeys: async () => {
        splitCalls += 1;
        splitActive += 1;
        splitPeak = Math.max(splitPeak, splitActive);
        await new Promise((resolve) => setTimeout(resolve, 20));
        splitActive -= 1;
        return {journeys: []};
      },
    };
    dbnavBlockedUntil = Date.now() + 5000;
    let splitBlocked = null;
    try {
      await findExactJourney(splitClient, 'dbnav', 'A', 'B', new Date('2030-08-15T06:00:00+02:00'), new Date('2030-08-15T08:00:00+02:00'), null, {});
    } catch (error) {
      splitBlocked = error;
    }
    if (splitBlocked?.code !== 'DBNAV_CIRCUIT_OPEN' || splitCalls !== 0) {
      throw new Error(`self-test split lookup ignored the dbnav circuit: ${splitBlocked?.code} calls=${splitCalls}`);
    }
    dbnavBlockedUntil = 0;
    await Promise.all(Array.from({length: DBNAV_MAX_CONCURRENCY * 3}, () => findExactJourney(
      splitClient, 'dbnav', 'A', 'B', new Date('2030-08-15T06:00:00+02:00'), new Date('2030-08-15T08:00:00+02:00'), null, {},
    )));
    if (splitPeak > DBNAV_MAX_CONCURRENCY || splitCalls !== DBNAV_MAX_CONCURRENCY * 3) {
      throw new Error(`self-test split lookups exceeded the dbnav gate: peak=${splitPeak} calls=${splitCalls}`);
    }
    const unpricedSplit = {
      refreshToken: 'split-refresh',
      legs: [{
        tripId: 'split-trip',
        plannedDeparture: '2030-08-15T04:00:00.000Z',
        plannedArrival: '2030-08-15T06:00:00.000Z',
      }],
    };
    let refreshActive = 0;
    let refreshPeak = 0;
    const refreshClient = {
      journeys: async () => ({journeys: [unpricedSplit]}),
      refreshJourney: async () => {
        refreshActive += 1;
        refreshPeak = Math.max(refreshPeak, refreshActive);
        await new Promise((resolve) => setTimeout(resolve, 20));
        refreshActive -= 1;
        return {journey: {...unpricedSplit, price: {amount: 10, currency: 'EUR'}}};
      },
    };
    const refreshedSplits = await Promise.all(Array.from({length: DBNAV_MAX_CONCURRENCY * 3}, () => findExactJourney(
      refreshClient, 'dbnav', 'A', 'B', new Date('2030-08-15T06:00:00+02:00'),
      new Date('2030-08-15T08:00:00+02:00'), {tripIds: ['split-trip'], lines: []}, {},
    )));
    if (refreshPeak > DBNAV_MAX_CONCURRENCY || refreshedSplits.some((journey) => bestMoney(journey).price !== 10)) {
      throw new Error(`self-test split price refresh escaped the dbnav gate: peak=${refreshPeak}`);
    }
    dbnavBlockedUntil = Date.now() + 5000;
    // A verified, ticketed price (not the bare journey.price fallback, which eligibilityKnown:false
    // now correctly treats as needing a refresh - see the "self-test full fare preference" checks above).
    const pricedSplit = {...unpricedSplit, tickets: [{name: 'Erwachsenenpreis', priceObj: {amount: 1000, currency: 'EUR'}, partialFare: false}]};
    if (await ensurePricedJourneyWithProfileGate(refreshClient, 'dbnav', pricedSplit, {}) !== pricedSplit) {
      throw new Error('self-test priced split should not need a dbnav slot');
    }
    let refreshBlocked = false;
    try {
      await ensurePricedJourneyWithProfileGate(refreshClient, 'dbnav', unpricedSplit, {});
    } catch (error) {
      refreshBlocked = error?.code === 'DBNAV_CIRCUIT_OPEN';
    }
    if (!refreshBlocked) throw new Error('self-test split price refresh ignored the dbnav circuit');
    dbnavBlockedUntil = 0;
    splitPeak = 0;
    await Promise.all(Array.from({length: 4}, () => findExactJourney(
      splitClient, 'db', 'A', 'B', new Date('2030-08-15T06:00:00+02:00'), new Date('2030-08-15T08:00:00+02:00'), null, {},
    )));
    if (splitPeak !== 4) {
      throw new Error(`self-test the db profile should not be throttled by the dbnav gate: peak=${splitPeak}`);
    }

    // The dbnav wait queue is bounded in length and time, and a released slot goes to the
    // next waiter rather than to whoever calls next.
    let gateActive = 0;
    let gatePeak = 0;
    const hold = (ms) => withDbnavSlot(async () => {
      gateActive += 1;
      gatePeak = Math.max(gatePeak, gateActive);
      await new Promise((resolve) => setTimeout(resolve, ms));
      gateActive -= 1;
    });
    const overflow = Array.from({length: DBNAV_MAX_CONCURRENCY + DBNAV_MAX_QUEUE + 3}, () => hold(30).then(() => 'ok', (error) => error.code));
    const overflowResults = await Promise.all(overflow);
    const busy = overflowResults.filter((result) => result === 'DBNAV_BUSY').length;
    if (busy !== 3 || gatePeak > DBNAV_MAX_CONCURRENCY) {
      throw new Error(`self-test dbnav queue bound failed: busy=${busy} peak=${gatePeak}`);
    }
    gatePeak = 0;
    const late = [];
    const first = Array.from({length: DBNAV_MAX_CONCURRENCY + 2}, () => hold(15));
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let i = 0; i < 4; i += 1) late.push(hold(5));
    await Promise.all([...first, ...late]);
    if (gatePeak > DBNAV_MAX_CONCURRENCY || dbnavActive !== 0 || dbnavWaiters.length !== 0) {
      throw new Error(`self-test dbnav slot hand-off failed: peak=${gatePeak} active=${dbnavActive} waiting=${dbnavWaiters.length}`);
    }
    // Explicit transport intent and departure boards use the same product filters.
    const boardWhen = '2030-08-15T06:00:00+02:00';
    const boardRows = [
      ['S1', 'suburban', 'East', false], ['S1', 'suburban', 'West', false],
      ['RE 7', 'regionalExpress', 'East', false], ['Bus 72', 'bus', 'Central', false],
      ['ICE 10', 'nationalExpress', 'Central', false], ['S2', 'suburban', 'East', true],
    ].map(([name, product, direction, cancelled], index) => ({
      tripId: `board-${index}`, stop: {id: 'start', name: 'Start'},
      line: {name, product}, direction, cancelled,
      plannedWhen: `2030-08-15T06:${String(10 + index).padStart(2, '0')}:00+02:00`,
      when: `2030-08-15T06:${String(11 + index).padStart(2, '0')}:00+02:00`, delay: 60,
    }));
    let boardCalls = 0;
    clients.dbnav = {...makeClient('dbnav'), departures: async (_id, opt) => {
      boardCalls += 1;
      if (opt.when.toISOString() !== new Date(boardWhen).toISOString()) throw new Error('board time lost');
      if (opt.products.nationalExpress) throw new Error('local board enabled ICE');
      return {departures: [...boardRows, boardRows[0], {...boardRows[3], tripId: 'foreign-stop', stop: {id: 'other', name: 'Other station'}}]};
    }};
    for (const [transportMode, count] of [['suburban', 2], ['bus', 1], ['local_train', 3]]) {
      const result = await departuresWithProfile('dbnav', {
        station: 'Start', when: boardWhen, transport_mode: transportMode, deutschlandticket_only: true,
        duration_minutes: 90, limit: 8,
      });
      if (result.departures.length !== count || result.departures.some((row) => row.cancelled)) {
        throw new Error(`board transport/dedupe/cancellation filter failed: ${transportMode}`);
      }
      if (transportMode === 'suburban' && new Set(result.departures.map((row) => row.direction)).size !== 2) {
        throw new Error('board lost a direction');
      }
      if (result.departures[0].delay_minutes !== 1) throw new Error('board delay units lost');
      if (result.departures.some((item) => !item.station_match_verified)) throw new Error('related stop leaked into requested board');
      if (transportMode === 'bus' && result.related_departures.length !== 1) throw new Error('related board evidence lost');
    }
    const parentBoard = normalizeDeparture({...boardRows[0], stop: {id: 'child', station: {id: 'start'}}}, {id: 'start', name: 'Start'});
    if (!parentBoard.station_match_verified) throw new Error('explicit parent station relation lost');
    const noticeRow = {...boardRows[0], line: {...boardRows[0].line, fahrtNr: 123}, remarks: [{type: 'warning', text: 'Fixture bridge works', url: 'https://example.com/notice'}]};
    if (normalizeDeparture(noticeRow, {id: 'start', name: 'Start'}).remarks[0]?.text !== 'Fixture bridge works') throw new Error('board notice lost');
    if (normalizeLeg({...noticeRow, origin: {id: 'start'}, destination: {id: 'end'}}).remarks[0]?.text !== 'Fixture bridge works') throw new Error('journey notice lost');
    clients.dbnav = {...makeClient('dbnav'), departures: async () => ({departures: [{...noticeRow, cancelled: true}]})};
    clients.db = {...makeClient('db'), departures: async () => {throw new Error('cancelled primary evidence replaced by fallback');}};
    const onlyCancelled = await searchDepartures({station: 'Start', when: boardWhen, duration_minutes: 90, limit: 8});
    if (onlyCancelled.cancelled_departures.length !== 1 || onlyCancelled.attempts.length !== 1) throw new Error('cancelled board lost');
    if (onlyCancelled.cancelled_departures[0].train_number !== '123') throw new Error('cancelled board lost train number');
    if (onlyCancelled.source_window_minutes !== 60) throw new Error('dbnav window limit hidden');
    const cancelledBoard = normalizeDeparture({...boardRows[0], cancelled: true, when: null, delay: null}, {id: 'start', name: 'Start'});
    if (cancelledBoard.delay_minutes !== null) throw new Error('missing actual time fabricated a delay');
    const products = transportProducts('local_train', 'all');
    if (!products.suburban || !products.regional || !products.regionalExpress || products.bus || products.tram || products.national) {
      throw new Error('local-train product selection failed');
    }
    let rejected = false;
    try { await searchDepartures({station: 'Start', transport_mode: 'invented'}); }
    catch (error) { rejected = error instanceof HttpError && error.status === 400; }
    if (!rejected || boardCalls !== 3) throw new Error('invalid mode was not refused before I/O');
    const baseJourney = (await makeClient('fixture').journeys()).journeys[0];
    clients.dbnav = {...makeClient('dbnav'), journeys: async (_from, _to, opt) => {
      if (!opt.products.bus || opt.products.suburban || opt.products.national) throw new Error('destination mode lost');
      return {journeys: [{...baseJourney, legs: [{...baseJourney.legs[0], line: {name: 'Bus 72', product: 'bus'}}]}]};
    }};
    const directed = await departuresWithProfile('dbnav', {
      station: 'Start', destination: 'End', when: boardWhen, duration_minutes: 90, limit: 8, transport_mode: 'bus',
    });
    if (directed.departures.length !== 1 || directed.destination !== 'End' || directed.departures[0].product !== 'bus') {
      throw new Error('departure destination routing failed');
    }

    // Issue: split analysis accepted the unverified journey.price fallback (no tickets array) as
    // a usable "original" price, the same fare /search itself refuses to show.
    clients.dbnav = makeClient('dbnav');
    clients.db = makeClient('db');
    const unverifiedLegs = [{
      tripId: 'unverified-trip', line: {name: 'ICE 100', product: 'national'},
      origin: {id: 'start', name: 'Start'}, destination: {id: 'end', name: 'End'},
      plannedDeparture: '2030-08-15T06:00:00+02:00', plannedArrival: '2030-08-15T08:00:00+02:00', stopovers: [],
    }];
    const unverifiedToken = cacheJourney(
      {refreshToken: 'unverified-refresh', price: {amount: 42, currency: 'EUR'}, legs: unverifiedLegs},
      {profileName: 'dbnav', cffiSessionKey: null},
    );
    clients.dbnav = {
      ...makeClient('dbnav'),
      // A refresh that still comes back with no tickets - the price stays unverified even after
      // the retry ensurePricedJourney performs.
      refreshJourney: async () => ({journey: {refreshToken: 'unverified-refresh', price: {amount: 42, currency: 'EUR'}, legs: unverifiedLegs}}),
    };
    const unverifiedSplit = await splitAnalyze({analysis_token: unverifiedToken});
    if (unverifiedSplit.status !== 'unavailable') {
      throw new Error(`self-test unverified journey.price fallback was accepted by splitAnalyze: ${JSON.stringify(unverifiedSplit)}`);
    }

    // Issue: bestMoney always dropped first-class tickets, so a first_class:true request never
    // got a price even when the upstream returned one.
    const firstClassJourney = {
      refreshToken: 'fc-refresh',
      tickets: [{name: 'Erwachsenenpreis', priceObj: {amount: 8000, currency: 'EUR'}, firstClass: true, partialFare: false}],
      legs: unverifiedLegs,
    };
    if (bestMoney(firstClassJourney, {firstClass: false}).price !== null) {
      throw new Error('self-test a second-class request should not receive a first-class price');
    }
    if (bestMoney(firstClassJourney, {firstClass: true}).price !== 80) {
      throw new Error(`self-test a first-class request did not receive its own price: ${JSON.stringify(bestMoney(firstClassJourney, {firstClass: true}))}`);
    }

    // Issue: departuresWithProfile(destination) cached every candidate journey for split
    // analysis, even though it only ever reads legs[0] and discards the analysis token -
    // filling the shared 200-entry cache with tokens nobody can redeem.
    clients.dbnav = makeClient('dbnav');
    const cacheSizeBeforeBoard = journeyCache.size;
    await departuresWithProfile('dbnav', {station: 'Start', destination: 'End', when: boardWhen, duration_minutes: 90, limit: 8});
    if (journeyCache.size !== cacheSizeBeforeBoard) {
      throw new Error(`self-test departures-with-destination cached split tokens it never uses: ${journeyCache.size - cacheSizeBeforeBoard} new entries`);
    }

    // Issue: a refresh's OPS_BLOCKED inside an otherwise-successful search was wiped out right
    // after, because the success path reset the circuit unconditionally.
    clients.dbnav = {
      ...makeClient('dbnav'),
      refreshJourney: async () => { const blocked = new Error('OPS_BLOCKED'); blocked.code = 'OPS_BLOCKED'; throw blocked; },
    };
    clients.db = makeClient('db', {priceCents: 5499});
    dbnavBlockedUntil = 0;
    await searchJourneys({
      origin: 'Start', destination: 'End', departure: '2030-08-15T06:00:00+02:00',
      mode: 'all', results: 2, with_prices: true,
    });
    if (!dbnavCircuitOpen()) {
      throw new Error('self-test a nested refresh OPS_BLOCKED was cleared by its own successful search');
    }
    dbnavBlockedUntil = 0;

    // Issue: malformed input (bad timestamp) made four upstream location lookups and still came
    // back 200 {status:'empty'} instead of a 400, indistinguishable from a real empty result.
    calls.length = 0;
    clients.dbnav = makeClient('dbnav');
    clients.db = makeClient('db');
    let rejectedMalformedSearch = false;
    try {
      await searchJourneys({origin: 'Start', destination: 'End', departure: 'not-a-timestamp'});
    } catch (error) {
      rejectedMalformedSearch = error instanceof HttpError && error.status === 400;
    }
    if (!rejectedMalformedSearch || calls.length !== 0) {
      throw new Error(`self-test malformed search input should be rejected before any upstream call: rejected=${rejectedMalformedSearch} calls=${calls.length}`);
    }

    // Issue: a 404 "station not found" from one profile's own index aborted /departures
    // entirely instead of falling through to the other profile, unlike /search.
    clients.dbnav = {locations: async () => [], departures: async () => { throw new Error('dbnav should not be reached once its own station lookup failed'); }};
    clients.db = {
      locations: async (query) => [{type: 'station', id: query === 'Start' ? 'start' : 'end', name: query}],
      departures: async () => ({departures: [boardRows[0]]}),
    };
    const departuresFallback = await searchDepartures({station: 'Start', when: boardWhen, duration_minutes: 90, limit: 8});
    if (departuresFallback.source !== 'db' || !departuresFallback.departures.length) {
      throw new Error(`self-test departures did not fall back past a 404 from one profile: ${JSON.stringify(departuresFallback)}`);
    }

    // Issue: OPS_BLOCKED on a non-2xx bridge status never opened the circuit, because the status
    // check ran before the body was inspected.
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({status: 403, body: JSON.stringify({code: 'OPS_BLOCKED', status: 'OPS_BLOCKED'})}),
      });
      dbnavBlockedUntil = 0;
      let opsBlockedOnNon2xx = false;
      try {
        await cffiDbnavRequest(
          {profile: {transformReqBody: (_ctx, reqBody) => reqBody, transformReq: (_ctx, req) => req, defaultLanguage: 'de'}, opt: {}},
          'self-test-agent',
          {endpoint: 'https://example.invalid', path: '/test', method: 'GET'},
        );
      } catch (error) {
        opsBlockedOnNon2xx = error?.code === 'OPS_BLOCKED' && dbnavCircuitOpen();
      }
      if (!opsBlockedOnNon2xx) throw new Error('self-test OPS_BLOCKED on a non-2xx bridge status did not open the circuit');
    } finally {
      globalThis.fetch = originalFetch;
      dbnavBlockedUntil = 0;
    }

    // Issue: GET /locations bypassed the dbnav concurrency gate and circuit breaker entirely.
    clients.dbnav = makeClient('dbnav');
    dbnavBlockedUntil = Date.now() + 5000;
    const blockedSuggestions = await suggestLocations('Start');
    if (blockedSuggestions.attempts.find((attempt) => attempt.profile === 'dbnav')?.ok !== false) {
      throw new Error('self-test /locations ignored the dbnav circuit breaker');
    }
    dbnavBlockedUntil = 0;

    // mapWithConcurrencyBudget must keep results that finished before the budget and leave
    // unfinished slots for the caller to fill as timeouts, instead of discarding everything the
    // way the old shared-deadline withTimeout(mapWithConcurrency(...)) race did.
    const budgetResults = await mapWithConcurrencyBudget([10, 10, 1000, 1000], 2, async (delay) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return {status: 'ok', delay};
    }, 150);
    if (budgetResults[0]?.status !== 'ok' || budgetResults[1]?.status !== 'ok') {
      throw new Error(`self-test mapWithConcurrencyBudget lost results that finished before the budget: ${JSON.stringify(budgetResults)}`);
    }
    if (budgetResults[2] !== undefined || budgetResults[3] !== undefined) {
      throw new Error(`self-test mapWithConcurrencyBudget should leave points that outran the budget for the caller to mark as timeout: ${JSON.stringify(budgetResults)}`);
    }
  } finally {
    clients.db = originalDb;
    clients.dbnav = originalDbnav;
  }

  console.log('db-api self-tests: OK (dbnav -> db, refresh prices, block circuit, curl_cffi session context)');
}

async function suggestLocations(query) {
  if (!query || query.length < 2) throw new HttpError(400, 'q must contain at least two characters');
  const lists = await Promise.allSettled(PROFILE_ORDER.map(async (profileName) => {
    const client = clients[profileName];
    const fetchItems = () => withTimeout(client.locations(query, {
      results: 20, stops: true, addresses: false, poi: false, language: 'de',
    }), REQUEST_TIMEOUT_MS, `${profileName} location suggestions`);
    // Station autocomplete fires on every keystroke; without the dbnav gate it bypassed the
    // concurrency limit and kept hitting dbnav during an open circuit, unlike every other
    // dbnav call (search, departures, split pricing).
    const items = profileName === 'dbnav' ? await withDbnavSlot(fetchItems) : await fetchItems();
    return (Array.isArray(items) ? items : []).filter((item) =>
      (item?.type === 'station' || item?.type === 'stop') && item.id
    ).map((item) => ({
      provider: 'db', provider_id: String(item.id), name: item.name || String(item.id),
      latitude: item.location?.latitude ?? null, longitude: item.location?.longitude ?? null,
      is_station: item.type === 'station',
      products: item.products || {},
      // DB products include nearby/related stops. They are not evidence of
      // the transport mode at this exact stop; retain them separately.
    }));
  }));
  const seen = new Set();
  const locations = [];
  for (const settled of lists) {
    if (settled.status !== 'fulfilled') continue;
    for (const item of settled.value) {
      if (seen.has(item.provider_id)) continue;
      seen.add(item.provider_id); locations.push(item);
    }
  }
  return {
    locations: locations.slice(0, 20),
    status: lists.some((item) => item.status === 'fulfilled') ? 'ok' : 'failed',
    attempts: lists.map((item, index) => ({profile: PROFILE_ORDER[index], ok: item.status === 'fulfilled'})),
  };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      cleanupCache();
      return send(res, 200, {
        status: 'ok',
        service: 'dbnav-db-search-and-split',
        cache_entries: journeyCache.size,
        profile_order: PROFILE_ORDER,
        dbnav_circuit_open: dbnavCircuitOpen(),
        dbnav_active_requests: dbnavActive,
        dbnav_max_concurrency: DBNAV_MAX_CONCURRENCY,
        capabilities: ['dbnav-first', 'db-fallback', 'prices-via-refreshJourney', 'split-ticket', 'deutschlandticket', 'arrival-search', 'bestprice', 'non-optimal-routes', 'curl-cffi-firefox-pool', 'fingerprint-session-sticky', 'dbnav-block-circuit-breaker', 'dbnav-concurrency-gate', 'departure-board', 'explicit-transport-mode'],
      });
    }
    if (req.method === 'POST' && req.url === '/search') {
      const body = await readJson(req);
      const sessionKey = crypto.randomUUID();
      const result = await cffiSessionStorage.run(
        {sessionKey},
        () => searchJourneys(body),
      );
      return send(res, 200, result);
    }
    if (req.method === 'POST' && req.url === '/departures') {
      const body = await readJson(req);
      const result = await cffiSessionStorage.run({sessionKey: crypto.randomUUID()}, () => searchDepartures(body));
      return send(res, 200, result);
    }
    if (req.method === 'GET' && req.url.startsWith('/locations?')) {
      const query = new URL(req.url, 'http://localhost').searchParams.get('q')?.trim();
      return send(res, 200, await suggestLocations(query));
    }
    if (req.method === 'POST' && req.url === '/split') {
      const body = await readJson(req);
      const cached = journeyCache.get(String(body.analysis_token || ''));
      const sessionKey = cached?.context?.cffiSessionKey || crypto.randomUUID();
      const result = await cffiSessionStorage.run(
        {sessionKey},
        () => splitAnalyze(body),
      );
      return send(res, 200, result);
    }
    return send(res, 404, {status: 'error', error: 'not found'});
  } catch (error) {
    console.error(error);
    const status = Number.isInteger(error?.status) ? error.status : 502;
    return send(res, status, {
      status: 'error',
      error: errorText(error),
      details: error?.details,
    });
  }
});

if (process.env.REISEVERGLEICH_SELF_TEST === '1') {
  await runSelfTests();
} else {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`db-api listening on :${PORT}`);
  });
}
