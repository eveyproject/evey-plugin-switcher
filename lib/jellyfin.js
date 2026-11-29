// The Jellyfin strategy: reads one Jellyfin server's users and watch state
// and turns them into Evey WatchRecords. Pure logic: the caller hands in
// `fetchLan(path)` (one GET to the granted server, the key added by the host)
// and `importBatch(records)` (one HostService.ImportWatchHistory call), both
// already bound to one source, so the whole thing runs in tests without gRPC.
// It exports the same interface as lib/plex.js: detect, listUsers,
// exportHistory.

"use strict";

const { int32, sourceFile, rfc3339 } = require("./files");

// MediaSources carries every stream of every version (about 3 KB an item
// measured): 200 a page keeps a page far below the host's 8 MiB.
const PAGE_SIZE = 200;
const BATCH_SIZE = 500;
const SERIES_IDS_PER_CALL = 100;
const TICKS_PER_MS = 10000;
// The host's limits on SourcePlaylist: 2000 items each, 50 a call. Calls are
// also kept to 2000 items in all, about the size of four record batches.
const MAX_PLAYLIST_ITEMS = 2000;
const PLAYLISTS_PER_CALL = 50;
const PLAYLIST_ITEMS_PER_CALL = 2000;

const ITEM_FIELDS = "ProviderIds,OriginalTitle,Path,MediaSources";
const SERIES_FIELDS = "ProviderIds,OriginalTitle";

// FailedPrecondition: no destination granted, revoked, or its address changed.
const GRPC_FAILED_PRECONDITION = 9;

const MSG_REFUSED_BY_NETWORK =
  "Jellyfin refused the request: its network settings (LAN networks / remote access) do not allow Evey's address";
const MSG_KEY_REFUSED =
  "the API key was refused: check the key, sent with Evey's \"Jellyfin (Authorization header)\" preset";

class JellyfinError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Jellyfin answers PascalCase, but camelCase on some paths and versions:
// read either.
function field(obj, name) {
  if (!obj || typeof obj !== "object") return undefined;
  if (obj[name] !== undefined) return obj[name];
  const camel = name.charAt(0).toLowerCase() + name.slice(1);
  return obj[camel];
}

function bodyText(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  return Buffer.from(body).toString("utf8");
}

// The path without its query: the host adds the key there, so a message that
// names the request never carries more than the endpoint.
function endpoint(path) {
  const q = path.indexOf("?");
  return q < 0 ? path : path.slice(0, q);
}

async function getJson(fetchLan, path) {
  let res;
  try {
    res = await fetchLan(path);
  } catch (err) {
    const msg = (err && (err.details || err.message)) || String(err);
    if (err && err.code === GRPC_FAILED_PRECONDITION) throw new JellyfinError(msg);
    throw new JellyfinError(`could not reach Jellyfin (${endpoint(path)}): ${msg}`);
  }
  const status = Number(res && res.status);
  const text = bodyText(res && res.body);
  if (status === 503 && text.trim() === "") throw new JellyfinError(MSG_REFUSED_BY_NETWORK, status);
  // A refused key is reported as is: no second try with another form of it.
  if (status === 401) throw new JellyfinError(MSG_KEY_REFUSED, status);
  if (status !== 200) throw new JellyfinError(`Jellyfin answered HTTP ${status} to ${endpoint(path)}`, status);
  if (res.truncated) {
    throw new JellyfinError(`Jellyfin's answer to ${endpoint(path)} was cut at the host's size limit`);
  }
  try {
    return JSON.parse(text);
  } catch (_e) {
    throw new JellyfinError(`Jellyfin's answer to ${endpoint(path)} is not valid JSON`);
  }
}

function query(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${String(v).split(",").map(encodeURIComponent).join(",")}`)
    .join("&");
}

// --- conversions --------------------------------------------------------

const SENTINELS = new Set(["", "0", "-1", "none", "null", "undefined", "n/a", "na", "unknown"]);

function normalizeId(key, raw) {
  if (raw === undefined || raw === null) return "";
  const v = String(raw).trim();
  if (SENTINELS.has(v.toLowerCase())) return "";
  if (key === "imdb") {
    const m = /^(?:tt)?(\d+)$/i.exec(v);
    if (!m || /^0+$/.test(m[1])) return "";
    return "tt" + m[1].padStart(7, "0");
  }
  if (!/^\d+$/.test(v) || /^0+$/.test(v)) return "";
  return v.replace(/^0+/, "");
}

const PROVIDER_KEYS = { tmdb: "tmdb", imdb: "imdb", tvdb: "tvdb" };

// ProviderIds {"Tmdb": "949", "Imdb": "tt0113277"} -> {tmdb, imdb}, keys
// compared case-insensitively, sentinel values dropped.
function mapProviderIds(providerIds) {
  const out = {};
  if (!providerIds || typeof providerIds !== "object") return out;
  for (const [k, raw] of Object.entries(providerIds)) {
    const key = PROVIDER_KEYS[String(k).toLowerCase()];
    if (!key || out[key]) continue;
    const v = normalizeId(key, raw);
    if (v) out[key] = v;
  }
  return out;
}

// Clamped to int32 (about 24 days), the WatchRecord field's range.
function ticksToMs(ticks) {
  const n = Number(ticks);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return int32(n / TICKS_PER_MS);
}

// Jellyfin writes "1999-11-20T21:15:42.1234567Z" (up to 7 decimals, sometimes
// fewer, sometimes no zone, which means UTC). Returns an RFC 3339 UTC string,
// or "" when the date is missing or is .NET's "never" (year 1).
function parseJellyfinDate(s) {
  if (typeof s !== "string") return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(s.trim());
  if (!m) return "";
  const [, y, mo, d, h, mi, sec, frac, zone] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  if (zone && zone !== "Z") {
    const sign = zone[0] === "-" ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60000;
  }
  if (+y < 1971 || !Number.isFinite(ms)) return "";
  const base = rfc3339(ms).replace(/Z$/, "");
  const digits = frac ? frac.slice(0, 9).replace(/0+$/, "") : "";
  return digits ? `${base}.${digits}Z` : `${base}Z`;
}

// The item's files: each version in MediaSources (path and size), else the
// item's own Path without a size. `roots` are the library folders.
function itemFiles(item, roots) {
  const out = [];
  const seen = new Set();
  const sources = field(item, "MediaSources");
  for (const src of Array.isArray(sources) ? sources : []) {
    const protocol = field(src, "Protocol");
    if (protocol !== undefined && protocol !== "File") continue;
    const f = sourceFile(field(src, "Path"), field(src, "Size"), roots);
    if (f && !seen.has(f.path)) {
      seen.add(f.path);
      out.push(f);
    }
  }
  if (out.length === 0) {
    const f = sourceFile(field(item, "Path"), 0, roots);
    if (f) out.push(f);
  }
  return out;
}

// Jellyfin derives Likes from the numeric UserData.Rating (measured on
// 12.4: 6.5 and above is true, below is false, absent while no rating is
// set; the like and dislike buttons store 10 and 1). Only that opinion is
// read: the number itself has no Evey equivalent.
function likesToRating(likes) {
  if (likes === true) return 1;
  if (likes === false) return -1;
  return 0;
}

function intOrNull(v) {
  return Number.isInteger(v) ? v : null;
}

// --- records ------------------------------------------------------------

// Returns a WatchRecord, or null for an episode that carries neither its
// numbers nor ids of its own (nothing the host could match it on).
function toWatchRecord(item, sourceUserId, seriesInfo, roots = []) {
  const ud = field(item, "UserData") || {};
  const type = field(item, "Type");
  const base = {
    source_user_id: sourceUserId,
    played: field(ud, "Played") === true,
    position_ms: ticksToMs(field(ud, "PlaybackPositionTicks")),
    duration_ms: ticksToMs(field(item, "RunTimeTicks")),
    play_count: int32(field(ud, "PlayCount")),
    last_played_at: parseJellyfinDate(field(ud, "LastPlayedDate")),
    source_item_id: String(field(item, "Id") || ""),
    files: itemFiles(item, roots),
    favorite: field(ud, "IsFavorite") === true,
    rating: likesToRating(field(ud, "Likes")),
  };

  if (type === "Movie") {
    return {
      ...base,
      kind: "movie",
      ids: mapProviderIds(field(item, "ProviderIds")),
      show_ids: {},
      title: field(item, "Name") || "",
      original_title: field(item, "OriginalTitle") || "",
      year: intOrNull(field(item, "ProductionYear")) || 0,
    };
  }
  if (type !== "Episode") return null;

  const series = seriesInfo || { ids: {}, year: 0, name: "", originalTitle: "" };
  const showIds = series.ids || {};
  // An episode id equal to the show's is the show's, never the episode's.
  const ids = {};
  for (const [k, v] of Object.entries(mapProviderIds(field(item, "ProviderIds")))) {
    if (showIds[k] !== v) ids[k] = v;
  }
  const season = intOrNull(field(item, "ParentIndexNumber"));
  const episode = intOrNull(field(item, "IndexNumber"));
  const end = intOrNull(field(item, "IndexNumberEnd"));
  if ((season === null || episode === null) && Object.keys(ids).length === 0) return null;
  return {
    ...base,
    kind: "episode",
    ids,
    show_ids: showIds,
    season: season === null ? 0 : season,
    episode: episode === null ? 0 : episode,
    episode_end: end !== null && episode !== null && end > episode ? end : 0,
    title: field(item, "SeriesName") || series.name || "",
    original_title: series.originalTitle || "",
    year: series.year || 0,
  };
}

// --- server calls -------------------------------------------------------

// A picture bigger than this is left out: the host refuses it anyway.
const MAX_AVATAR_BYTES = 32 * 1024;

function bodyBytes(body) {
  if (body == null) return Buffer.alloc(0);
  return Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : body);
}

// Best effort: a missing, oversized or failed picture is an empty string, it
// never fails the users answer.
async function fetchAvatar(fetchLan, userId) {
  try {
    const res = await fetchLan(`/Users/${encodeURIComponent(userId)}/Images/Primary?maxWidth=96&quality=80`);
    if (Number(res && res.status) !== 200 || res.truncated) return "";
    const bytes = bodyBytes(res.body);
    if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return "";
    return bytes.toString("base64");
  } catch (_e) {
    return "";
  }
}

// Unset preferences come as null or "": both mean "no preference".
function pref(config, name) {
  const v = field(config, name);
  return v == null ? "" : String(v).trim();
}

// MaxParentalRating is Jellyfin's rating score, which is an age (measured
// with /Localization/ParentalRatings on 12.4: G 0, PG 10, PG-13 13, TV-14 14,
// R 17, NC-17 17); null means no limit. MaxParentalSubRating, AllowedTags
// and BlockUnratedItems have no Evey equivalent and are not read.
function parental(policy) {
  const max = field(policy, "MaxParentalRating");
  const tags = field(policy, "BlockedTags");
  const out = {
    has_parental_limit: Number.isFinite(max) && max >= 0,
    parental_max_age: Number.isFinite(max) && max >= 0 ? int32(max) : 0,
    blocked_tags: [],
  };
  const seen = new Set();
  for (const t of Array.isArray(tags) ? tags : []) {
    const v = typeof t === "string" ? t.trim() : "";
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.blocked_tags.push(v);
    }
  }
  return out;
}

const NON_MEDIA_FOLDERS = new Set(["boxsets", "playlists"]);

// EnabledFolders holds the ids of /Library/VirtualFolders (ItemId). A folder
// id the server no longer lists is dropped.
function libraryAccess(policy, folders) {
  if (field(policy, "EnableAllFolders") !== false) return { all_libraries: true, libraries: [] };
  const byId = new Map();
  for (const f of folders) {
    const id = String(field(f, "ItemId") || "");
    if (id) byId.set(id.toLowerCase().replace(/-/g, ""), f);
  }
  const libraries = [];
  const enabled = field(policy, "EnabledFolders");
  for (const raw of Array.isArray(enabled) ? enabled : []) {
    const f = byId.get(String(raw).toLowerCase().replace(/-/g, ""));
    if (!f) continue;
    // Collections and playlists are folders of the server, not media
    // libraries: Evey has no library to match them with.
    if (NON_MEDIA_FOLDERS.has(String(field(f, "CollectionType") || "").toLowerCase())) continue;
    const locs = field(f, "Locations");
    libraries.push({
      name: String(field(f, "Name") || ""),
      paths: (Array.isArray(locs) ? locs : []).filter((l) => typeof l === "string" && l),
    });
  }
  return { all_libraries: false, libraries };
}

async function listUsers(fetchLan, log) {
  const users = await getJson(fetchLan, "/Users");
  if (!Array.isArray(users)) throw new JellyfinError("Jellyfin's user list is not a list");
  // The folders are read only when a user is restricted to some of them.
  const restricted = users.some((u) => field(field(u, "Policy") || {}, "EnableAllFolders") === false);
  const folders = restricted ? await virtualFolders(fetchLan, log) : [];
  const out = [];
  for (const u of users) {
    const policy = field(u, "Policy") || {};
    if (field(policy, "IsDisabled") === true) continue;
    const id = field(u, "Id");
    if (!id) continue;
    const config = field(u, "Configuration") || {};
    out.push({
      id: String(id),
      name: String(field(u, "Name") || id),
      // The image tag is set only for a user who has a picture.
      avatar_base64: field(u, "PrimaryImageTag") ? await fetchAvatar(fetchLan, String(id)) : "",
      audio_language: pref(config, "AudioLanguagePreference"),
      subtitle_language: pref(config, "SubtitleLanguagePreference"),
      subtitle_mode: pref(config, "SubtitleMode"),
      ...parental(policy),
      ...libraryAccess(policy, folders),
    });
  }
  return out;
}

function itemsPath(userId, filter, startIndex) {
  return "/Items?" + query({
    userId,
    recursive: "true",
    includeItemTypes: "Movie,Episode",
    fields: ITEM_FIELDS,
    enableUserData: "true",
    enableImages: "false",
    ...filter,
    sortBy: "SortName,ProductionYear,DateCreated",
    sortOrder: "Ascending",
    startIndex,
    limit: PAGE_SIZE,
  });
}

// Every page of one filtered listing. A failed page throws: it is never read
// as the end of the library.
async function* pages(fetchLan, userId, filter) {
  let start = 0;
  for (;;) {
    const page = await getJson(fetchLan, itemsPath(userId, filter, start));
    const items = field(page, "Items");
    if (!Array.isArray(items)) throw new JellyfinError("Jellyfin's item list has no Items");
    if (items.length === 0) return;
    yield items;
    start += items.length;
    const total = Number(field(page, "TotalRecordCount"));
    if (Number.isFinite(total) && start >= total) return;
  }
}

// The folders of every library (/Library/VirtualFolders Locations), to give
// each file its path relative to its library. A key that may not read them
// (403) or a server without the endpoint (404) leaves the relative paths
// empty; any other failure stops the export like every other call.
async function virtualFolders(fetchLan, log) {
  let folders;
  try {
    folders = await getJson(fetchLan, "/Library/VirtualFolders");
  } catch (err) {
    if (err instanceof JellyfinError && (err.status === 403 || err.status === 404)) {
      if (log) log(`library folders not readable (${err.message}): no library paths or names`);
      return [];
    }
    throw err;
  }
  return Array.isArray(folders) ? folders : [];
}

async function libraryRoots(fetchLan, log) {
  const roots = [];
  for (const f of await virtualFolders(fetchLan, log)) {
    const locs = field(f, "Locations");
    for (const l of Array.isArray(locs) ? locs : []) if (typeof l === "string" && l) roots.push(l);
  }
  return roots;
}

async function resolveSeries(fetchLan, userId, seriesIds, cache) {
  const missing = [...new Set(seriesIds)].filter((id) => id && !cache.has(id));
  for (let i = 0; i < missing.length; i += SERIES_IDS_PER_CALL) {
    const chunk = missing.slice(i, i + SERIES_IDS_PER_CALL);
    const page = await getJson(fetchLan, "/Items?" + query({
      userId,
      ids: chunk.join(","),
      fields: SERIES_FIELDS,
      enableUserData: "false",
      enableImages: "false",
    }));
    const items = field(page, "Items");
    if (!Array.isArray(items)) throw new JellyfinError("Jellyfin's series list has no Items");
    for (const s of items) {
      cache.set(String(field(s, "Id")), {
        ids: mapProviderIds(field(s, "ProviderIds")),
        year: intOrNull(field(s, "ProductionYear")) || 0,
        name: field(s, "Name") || "",
        originalTitle: field(s, "OriginalTitle") || "",
      });
    }
    // A series Jellyfin no longer returns still gets an entry: no second call.
    for (const id of chunk) if (!cache.has(id)) cache.set(id, { ids: {}, year: 0, name: "", originalTitle: "" });
  }
}

// The listings an export reads, in order. Jellyfin's Dislikes filter is not
// used: on 12.4 it also returns every item without a rating (measured), so a
// dislike reaches Evey only on an item another listing returns.
const EXPORT_FILTERS = [
  { isPlayed: "true" },
  { filters: "IsResumable" },
  { filters: "IsFavorite" },
  { filters: "Likes" },
];

// Turns fresh items into records, resolving their series first. Returns the
// number of episodes that could not be sent.
async function toRecords(fetchLan, userId, items, seriesCache, roots, out) {
  const seriesIds = items
    .filter((it) => field(it, "Type") === "Episode")
    .map((it) => String(field(it, "SeriesId") || ""));
  await resolveSeries(fetchLan, userId, seriesIds, seriesCache);
  let skipped = 0;
  for (const it of items) {
    const type = field(it, "Type");
    if (type !== "Movie" && type !== "Episode") continue;
    const rec = toWatchRecord(it, userId, seriesCache.get(String(field(it, "SeriesId") || "")), roots);
    if (rec) out.push(rec);
    else skipped++;
  }
  return skipped;
}

function isVideoPlaylist(pl) {
  const mt = field(pl, "MediaType");
  return mt === undefined || mt === null || mt === "" || mt === "Video" || mt === "Unknown";
}

// The user's view of one item, or null when the user cannot see it.
async function userItem(fetchLan, userId, itemId) {
  try {
    return await getJson(fetchLan, `/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(itemId)}`);
  } catch (err) {
    if (err instanceof JellyfinError && err.status === 404) return null;
    throw err;
  }
}

// The video playlists the user owns. A user sees every public playlist too:
// CanDelete in the user's own view of the playlist tells the owner apart
// (measured on 12.4: true on the user's own, false on another's public
// one). An administrator may delete any playlist, so for an administrator a
// playlist a non-administrator user owns is left out; a public playlist of
// another administrator cannot be told apart and goes to both.
async function ownPlaylists(fetchLan, userId, others) {
  const page = await getJson(fetchLan, `/Users/${encodeURIComponent(userId)}/Items?` + query({
    recursive: "true",
    includeItemTypes: "Playlist",
    enableUserData: "false",
    enableImages: "false",
  }));
  const items = field(page, "Items");
  if (!Array.isArray(items)) throw new JellyfinError("Jellyfin's playlist list has no Items");
  const out = [];
  for (const pl of items) {
    const id = String(field(pl, "Id") || "");
    if (!id || !isVideoPlaylist(pl)) continue;
    const mine = await userItem(fetchLan, userId, id);
    if (!mine || field(mine, "CanDelete") !== true) continue;
    let ownedByOther = false;
    for (const other of others) {
      const theirs = await userItem(fetchLan, other, id);
      if (theirs && field(theirs, "CanDelete") === true) {
        ownedByOther = true;
        break;
      }
    }
    if (!ownedByOther) out.push({ id, name: String(field(pl, "Name") || "") });
  }
  return out;
}

// The other enabled non-administrator users, for an administrator's export;
// empty for anyone else.
async function nonAdminOthers(fetchLan, userId) {
  const users = await getJson(fetchLan, "/Users");
  if (!Array.isArray(users)) throw new JellyfinError("Jellyfin's user list is not a list");
  const me = users.find((u) => String(field(u, "Id")) === userId);
  if (!me || field(field(me, "Policy") || {}, "IsAdministrator") !== true) return [];
  return users
    .filter((u) => {
      const p = field(u, "Policy") || {};
      return String(field(u, "Id")) !== userId && field(p, "IsAdministrator") !== true && field(p, "IsDisabled") !== true;
    })
    .map((u) => String(field(u, "Id")));
}

// One playlist's movies and episodes, in order, at most MAX_PLAYLIST_ITEMS.
async function playlistItems(fetchLan, userId, playlistId) {
  const out = [];
  let start = 0;
  while (out.length < MAX_PLAYLIST_ITEMS) {
    const page = await getJson(fetchLan, `/Playlists/${encodeURIComponent(playlistId)}/Items?` + query({
      userId,
      fields: ITEM_FIELDS,
      enableUserData: "false",
      enableImages: "false",
      startIndex: start,
      limit: PAGE_SIZE,
    }));
    const items = field(page, "Items");
    if (!Array.isArray(items)) throw new JellyfinError("Jellyfin's playlist items have no Items");
    if (items.length === 0) break;
    out.push(...items);
    start += items.length;
    const total = Number(field(page, "TotalRecordCount"));
    if (Number.isFinite(total) && start >= total) break;
  }
  return out.slice(0, MAX_PLAYLIST_ITEMS);
}

// Sends every played, resumable, favorite or liked movie and episode of one
// user, then the user's own video playlists. Resolves to {sent, skipped,
// playlists}; throws a JellyfinError (with `sent` set) on the first failure.
async function exportUser({ fetchLan, importBatch, userId, log }) {
  const seen = new Set();
  const seriesCache = new Map();
  let pending = [];
  let sent = 0;
  let skipped = 0;
  let playlistsSent = 0;

  const flush = async (all) => {
    while (pending.length >= BATCH_SIZE || (all && pending.length > 0)) {
      const batch = pending.slice(0, BATCH_SIZE);
      await importBatch(batch, []);
      pending = pending.slice(batch.length);
      sent += batch.length;
    }
  };

  try {
    const roots = await libraryRoots(fetchLan, log);
    for (const filter of EXPORT_FILTERS) {
      for await (const items of pages(fetchLan, userId, filter)) {
        const fresh = items.filter((it) => {
          const id = String(field(it, "Id") || "");
          if (!id || seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        skipped += await toRecords(fetchLan, userId, fresh, seriesCache, roots, pending);
        await flush(false);
      }
    }
    await flush(true);

    // Playlists go after the records, in calls of at most PLAYLISTS_PER_CALL
    // playlists and PLAYLIST_ITEMS_PER_CALL items.
    const others = await nonAdminOthers(fetchLan, userId);
    let group = [];
    let groupItems = 0;
    const sendGroup = async () => {
      if (group.length === 0) return;
      await importBatch([], group);
      playlistsSent += group.length;
      group = [];
      groupItems = 0;
    };
    for (const pl of await ownPlaylists(fetchLan, userId, others)) {
      const items = [];
      // Items have no watch state to carry: the host ignores those fields.
      skipped += await toRecords(fetchLan, userId, await playlistItems(fetchLan, userId, pl.id), seriesCache, roots, items);
      if (items.length === 0) continue;
      if (group.length >= PLAYLISTS_PER_CALL || groupItems + items.length > PLAYLIST_ITEMS_PER_CALL) await sendGroup();
      group.push({ source_user_id: userId, id: pl.id, name: pl.name, items });
      groupItems += items.length;
    }
    await sendGroup();
  } catch (err) {
    const e = err instanceof JellyfinError ? err : new JellyfinError(
      (err && (err.details || err.message)) || String(err));
    e.sent = sent;
    throw e;
  }
  if (skipped > 0 && log) log(`${skipped} episodes without season, episode number or ids were skipped`);
  if (playlistsSent > 0 && log) log(`${playlistsSent} playlists sent`);
  return { sent, skipped, playlists: playlistsSent };
}

// The strategy interface lib/events.js dispatches to.

const KIND = "jellyfin";
const HEADERS = { Accept: "application/json" };

// True when the server answers as Jellyfin: GET /System/Info/Public needs no
// key and names the product. A FetchLan refusal (no such source, address
// changed) is thrown as is; any other answer is simply "not Jellyfin".
async function detect(fetchLan) {
  const res = await fetchLan("/System/Info/Public");
  if (Number(res && res.status) !== 200 || res.truncated) return false;
  let info;
  try {
    info = JSON.parse(bodyText(res.body));
  } catch (_e) {
    return false;
  }
  const product = field(info, "ProductName");
  return typeof product === "string" && /jellyfin/i.test(product);
}

// exportUser as a result object, never a throw: {sent, skipped, playlists}
// or {sent, error}.
async function exportHistory({ fetchLan, importBatch, sourceUserId, log }) {
  try {
    return await exportUser({ fetchLan, importBatch, userId: String(sourceUserId), log });
  } catch (err) {
    return { sent: err.sent || 0, skipped: 0, playlists: 0, error: (err && (err.details || err.message)) || String(err) };
  }
}

function skippedWarning(n) {
  return `${n} episodes had no season, episode number or ids and were not sent`;
}

module.exports = {
  KIND,
  HEADERS,
  detect,
  exportHistory,
  skippedWarning,
  PAGE_SIZE,
  BATCH_SIZE,
  SERIES_IDS_PER_CALL,
  MAX_PLAYLIST_ITEMS,
  PLAYLISTS_PER_CALL,
  MSG_REFUSED_BY_NETWORK,
  MSG_KEY_REFUSED,
  JellyfinError,
  getJson,
  mapProviderIds,
  normalizeId,
  ticksToMs,
  parseJellyfinDate,
  toWatchRecord,
  itemFiles,
  libraryRoots,
  listUsers,
  exportUser,
  parental,
  libraryAccess,
  likesToRating,
  itemsPath,
};
