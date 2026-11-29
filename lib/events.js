// The two events the host asks this plugin, for one source (one granted
// server) at a time: the request is read from payload_json and the answer
// goes back in the typed history_users / history_export fields, never in the
// deprecated google.protobuf.Struct result. An older host that only fills the
// Struct payload is still read.
//
// Each source is a Jellyfin or a Plex server. The payload's server_kind
// names the strategy when the administrator set it; otherwise the server is
// asked what it is, once per source for the plugin's lifetime. Every
// FetchLan and ImportWatchHistory call carries the payload's source_id: the
// host refuses a call that names no source while the plugin has several.

"use strict";

const jellyfin = require("./jellyfin");
const plex = require("./plex");

// Detection order: Jellyfin's probe is a plain JSON GET, Plex's needs the
// Accept header to answer JSON, both answer without a key.
const STRATEGIES = [jellyfin, plex];
const BY_KIND = new Map(STRATEGIES.map((s) => [s.KIND, s]));

// Read only for an older host that leaves payload_json empty. The
// well-known types come from protobufjs's bundled definitions, whose Value
// fields are camelCase (stringValue, ...) even with keepCase: both are read.
function fromValue(v) {
  if (!v || typeof v !== "object") return null;
  const pick = (camel, snake) => (v[camel] !== undefined ? v[camel] : v[snake]);
  let x;
  if ((x = pick("stringValue", "string_value")) !== undefined) return x;
  if ((x = pick("numberValue", "number_value")) !== undefined) return x;
  if ((x = pick("boolValue", "bool_value")) !== undefined) return x;
  if ((x = pick("structValue", "struct_value")) !== undefined) return fromStruct(x);
  if ((x = pick("listValue", "list_value")) !== undefined) return ((x && x.values) || []).map(fromValue);
  return null;
}

function fromStruct(s) {
  const out = {};
  const fields = (s && s.fields) || {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromValue(v);
  return out;
}

// The request's payload: payload_json when set, else the Struct payload.
// Throws when payload_json is not a JSON object.
function readPayload(request) {
  const raw = request && typeof request.payload_json === "string" ? request.payload_json.trim() : "";
  if (raw === "") return fromStruct(request && request.payload);
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    v = undefined;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("payload_json is not a JSON object");
  return v;
}

// The EventResponse for a handleEvent result.
function toResponse(eventType, result) {
  if (result === null) return { handled: false };
  if (eventType === "history.users") {
    return { handled: true, history_users: { users: result.error ? [] : result.users || [], error: result.error || "" } };
  }
  if (eventType === "history.export") {
    return { handled: true, history_export: { sent: result.sent || 0, error: result.error || "" } };
  }
  return { handled: true, result_json: JSON.stringify(result) };
}

function message(err) {
  if (!err) return "unknown error";
  return String(err.details || err.message || err);
}

function text(v) {
  return typeof v === "string" ? v.trim() : "";
}

const MSG_UNKNOWN_SERVER =
  "the server of this source answers neither as Jellyfin (GET /System/Info/Public) nor as Plex (GET /identity): " +
  "check its address, or set its server type on the plugin's page";

// The host-facing calls of one source, with the strategy's headers.
function bind(ctx, sourceId, headers) {
  return {
    fetchLan: (path) => ctx.fetchLan({ path, source_id: sourceId, headers }),
    importBatch: (records, playlists = []) => ctx.importBatch({ records, playlists, source_id: sourceId }),
  };
}

// The strategy for one source: server_kind when set, else the cached
// detection, else a probe of each server type. Throws with a clear message
// when nothing answers; a FetchLan refusal keeps the host's own words.
async function strategyFor(payload, ctx) {
  const kind = text(payload && payload.server_kind).toLowerCase();
  if (kind) {
    const s = BY_KIND.get(kind);
    if (!s) throw new Error(`server type "${kind}" is not one this plugin reads (jellyfin or plex)`);
    return s;
  }
  const sourceId = text(payload && payload.source_id);
  const cache = ctx.cache;
  if (cache && cache.has(sourceId)) return cache.get(sourceId);
  for (const s of STRATEGIES) {
    if (await s.detect(bind(ctx, sourceId, s.HEADERS).fetchLan)) {
      if (cache) cache.set(sourceId, s);
      if (ctx.log) ctx.log(`source ${sourceId || "(only one)"}: detected ${s.KIND}`);
      return s;
    }
  }
  throw new Error(MSG_UNKNOWN_SERVER);
}

// Returns the result object for a handled event, or null when the event is
// not this plugin's.
async function handleEvent(eventType, payload, ctx) {
  if (eventType !== "history.users" && eventType !== "history.export") return null;
  const sourceId = text(payload && payload.source_id);
  let userId = "";
  if (eventType === "history.export") {
    const raw = payload ? payload.source_user_id : undefined;
    userId = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : "";
    if (!userId) return { sent: 0, error: "no source_user_id in the request" };
  }
  let strategy;
  try {
    strategy = await strategyFor(payload, ctx);
  } catch (err) {
    return eventType === "history.users" ? { error: message(err) } : { sent: 0, error: message(err) };
  }
  const calls = bind(ctx, sourceId, strategy.HEADERS);
  if (eventType === "history.users") {
    try {
      return { users: await strategy.listUsers(calls.fetchLan, ctx.log) };
    } catch (err) {
      return { error: message(err) };
    }
  }
  const { sent, skipped, error } = await strategy.exportHistory({
    fetchLan: calls.fetchLan, importBatch: calls.importBatch, sourceUserId: userId, log: ctx.log,
  });
  if (error) return { sent, error };
  const out = { sent };
  if (skipped > 0) {
    out.skipped = skipped;
    out.warning = strategy.skippedWarning(skipped);
  }
  return out;
}

const OURS = new Set(["history.users", "history.export"]);

// One OnEvent call, request to response. Never throws.
async function answer(request, ctx) {
  const type = request && request.event_type;
  if (!OURS.has(type)) return { handled: false };
  let payload = null;
  let result;
  try {
    payload = readPayload(request);
    result = await handleEvent(type, payload, ctx);
  } catch (err) {
    result = { sent: 0, error: message(err) };
  }
  if (result && result.error) {
    // A failed answer drops the detection of its source: the administrator
    // may have pointed it at another server meanwhile.
    if (ctx.cache && payload) ctx.cache.delete(text(payload.source_id));
    if (ctx.log) ctx.log(`${type}: ${result.error}`);
  }
  // HistoryExportResult has no field for the skipped episodes.
  if (ctx.log && result && result.warning) ctx.log(`${type}: ${result.warning}`);
  return toResponse(type, result);
}

module.exports = { handleEvent, answer, readPayload, toResponse, fromStruct, strategyFor, MSG_UNKNOWN_SERVER };
