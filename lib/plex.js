// The Plex strategy: reads one Plex Media Server's watch state and turns it
// into Evey watch records. Pure: the caller hands in `fetchLan(path)`
// (resolves to {status, body, truncated}) and `importBatch(records)`, both
// already bound to one source, so the whole logic runs in tests without a
// host or a server. It exports the same interface as lib/jellyfin.js:
// detect, listUsers, exportHistory.

const { int32, sourceFile, rfc3339 } = require("./files");

const PAGE_SIZE = 200;
const BATCH_SIZE = 500;
// The owner's account on a Plex server is always 1; 0 is a system entry.
const OWNER_ID = "1";
// Under a minute in is noise (the core applies the same floor).
const MIN_POSITION_MS = 60000;
// The host's limits on SourcePlaylist: 2000 items each, 50 a call. Calls are
// also kept to 2000 items in all, about the size of four record batches.
const MAX_PLAYLIST_ITEMS = 2000;
const PLAYLISTS_PER_CALL = 50;
const PLAYLIST_ITEMS_PER_CALL = 2000;

class PlexError extends Error {}

// ---- HTTP ----------------------------------------------------------------

function bare(path) {
  const i = path.indexOf("?");
  return i < 0 ? path : path.slice(0, i);
}

function withQuery(path, params) {
  const q = new URLSearchParams(params).toString();
  if (!q) return path;
  return path + (path.includes("?") ? "&" : "?") + q;
}

async function getJSON(fetchLan, path) {
  const res = await fetchLan(path);
  const status = Number(res && res.status);
  // A refused token is reported as is: no second try.
  if (status === 401) {
    throw new PlexError("the Plex token was refused (HTTP 401): check the X-Plex-Token in the plugin's network settings");
  }
  if (status !== 200) {
    throw new PlexError(`Plex answered HTTP ${status} for ${bare(path)}`);
  }
  if (res.truncated) {
    throw new PlexError(`the answer for ${bare(path)} was cut at the host's size limit`);
  }
  const text = Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body ?? "");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new PlexError(`the answer for ${bare(path)} is not valid JSON`);
  }
  if (!doc || typeof doc !== "object" || !doc.MediaContainer || typeof doc.MediaContainer !== "object") {
    throw new PlexError(`the answer for ${bare(path)} has no MediaContainer`);
  }
  return doc.MediaContainer;
}

// Sequential pages. A page that fails throws: it is never read as the end of
// the library. The loop ends on an empty page or once totalSize is reached,
// whichever comes first, and advances by the number of items actually
// returned (a server may cap the page below the size asked).
async function forEachPage(fetchLan, path, onItems, pageSize = PAGE_SIZE) {
  let start = 0;
  for (;;) {
    const mc = await getJSON(fetchLan, withQuery(path, {
      "X-Plex-Container-Start": String(start),
      "X-Plex-Container-Size": String(pageSize),
    }));
    const items = Array.isArray(mc.Metadata) ? mc.Metadata : [];
    if (items.length === 0) return;
    await onItems(items);
    start += items.length;
    const total = Number(mc.totalSize);
    if (Number.isFinite(total) && total > 0 && start >= total) return;
  }
}

// ---- ids -----------------------------------------------------------------

function cleanId(key, value) {
  const v = String(value ?? "").trim();
  if (!v || v === "0" || v.toLowerCase() === "none" || v.toLowerCase() === "null") return "";
  if (key === "imdb") {
    if (/^tt\d+$/i.test(v)) return "tt" + v.slice(2);
    if (/^\d+$/.test(v)) return "tt" + v;
    return "";
  }
  return /^\d+$/.test(v) ? v : "";
}

const MODERN = { tmdb: "tmdb", imdb: "imdb", tvdb: "tvdb" };
const LEGACY = {
  "com.plexapp.agents.imdb": "imdb",
  "com.plexapp.agents.themoviedb": "tmdb",
  "com.plexapp.agents.thetvdb": "tvdb",
};

// Parses one guid string. `own` holds an id of the item itself; `show` an id
// of the show it belongs to: the legacy series agents name an episode as
// SHOWID/SEASON/EPISODE, so that id is the show's, never the episode's.
function parseGuid(guid) {
  const out = { own: {}, show: {} };
  const m = /^([a-z0-9.]+):\/\/([^?#]*)/i.exec(String(guid ?? "").trim());
  if (!m) return out;
  const scheme = m[1].toLowerCase();
  const key = MODERN[scheme] || LEGACY[scheme];
  if (!key) return out;
  const parts = m[2].split("/").filter(Boolean);
  if (parts.length === 0) return out;
  const id = cleanId(key, decodeURIComponent(parts[0]));
  if (!id) return out;
  if (LEGACY[scheme] && parts.length > 1) out.show[key] = id;
  else out.own[key] = id;
  return out;
}

// The item's own ids and, when the legacy guid tells, its show's ids. The
// Guid array (modern agents, includeGuids=1) wins over the legacy string.
function itemIds(item) {
  const ids = {};
  const show = {};
  for (const g of Array.isArray(item.Guid) ? item.Guid : []) {
    const p = parseGuid(g && g.id);
    Object.assign(ids, p.own);
  }
  const legacy = parseGuid(item.guid);
  for (const [k, v] of Object.entries(legacy.own)) if (!ids[k]) ids[k] = v;
  Object.assign(show, legacy.show);
  return { ids, show };
}

// An episode id equal to its show's id is the show's, carried over by a
// careless agent: dropping it keeps the episode from matching the series.
function dropShared(ids, showIds) {
  const out = {};
  for (const [k, v] of Object.entries(ids)) if (showIds[k] !== v) out[k] = v;
  return out;
}

function sameIds(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (a[k] && b[k] && a[k] !== b[k]) return false;
  return true;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function yearOf(dateString) {
  const m = /^(\d{4})-/.exec(String(dateString ?? ""));
  return m ? Number(m[1]) : 0;
}

// A library without an agent names an item after its folder, "Heat (1995)",
// and gives it no year: the year is read back from the name.
function titleYear(title, year) {
  const t = String(title ?? "");
  const y = num(year);
  if (y > 0) return { title: t, year: y };
  const m = /^(.*\S)\s+\((\d{4})\)$/.exec(t);
  return m ? { title: m[1], year: Number(m[2]) } : { title: t, year: 0 };
}

// Plex dates are epoch seconds: RFC 3339 UTC, "" when unknown.
function timestamp(epochSeconds) {
  return rfc3339(Math.floor(num(epochSeconds)) * 1000);
}

// The item's files, Media[].Part[] (file and size), each made relative to
// the longest of its library's Location paths that holds it.
function itemFiles(item, roots) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(item && item.Media) ? item.Media : []) {
    for (const part of Array.isArray(m && m.Part) ? m.Part : []) {
      const f = sourceFile(part && part.file, part && part.size, roots);
      if (f && !seen.has(f.path)) {
        seen.add(f.path);
        out.push(f);
      }
    }
  }
  return out;
}

// ---- library -------------------------------------------------------------

async function listSections(fetchLan) {
  const mc = await getJSON(fetchLan, "/library/sections");
  const dirs = Array.isArray(mc.Directory) ? mc.Directory : [];
  return dirs
    .filter((d) => d && (d.type === "movie" || d.type === "show") && d.key != null)
    .map((d) => ({
      key: String(d.key),
      type: d.type,
      title: d.title || "",
      roots: (Array.isArray(d.Location) ? d.Location : []).map((l) => l && l.path).filter((x) => typeof x === "string" && x),
    }));
}

function movieRecord(item, roots) {
  const { ids } = itemIds(item);
  const ty = titleYear(item.title, item.year);
  return {
    kind: "movie",
    ids,
    show_ids: {},
    title: ty.title,
    original_title: item.originalTitle || "",
    year: ty.year,
    duration_ms: int32(item.duration),
    source_item_id: String(item.ratingKey ?? ""),
    files: itemFiles(item, roots),
  };
}

function episodeRecord(item, shows, roots) {
  const own = itemIds(item);
  const show = shows.get(String(item.grandparentRatingKey ?? "")) || null;
  const showIds = { ...(show ? show.ids : {}) };
  for (const [k, v] of Object.entries(own.show)) if (!showIds[k]) showIds[k] = v;
  return {
    kind: "episode",
    ids: dropShared(own.ids, showIds),
    show_ids: showIds,
    season: num(item.parentIndex),
    episode: num(item.index),
    title: show ? show.title : titleYear(item.grandparentTitle).title,
    original_title: show ? show.originalTitle : "",
    year: show ? show.year : 0,
    duration_ms: int32(item.duration),
    source_item_id: String(item.ratingKey ?? ""),
    files: itemFiles(item, roots),
  };
}

// Walks every movie and episode of every library and hands each one, as a
// record template plus the raw item, to `onItem`. Resolves to the shows
// (ratingKey -> ids, titles, year) and the sections it read.
async function walkLibrary(fetchLan, onItem, pageSize) {
  const sections = await listSections(fetchLan);
  const shows = new Map();
  for (const s of sections) {
    const base = `/library/sections/${encodeURIComponent(s.key)}/all`;
    if (s.type === "movie") {
      await forEachPage(fetchLan, `${base}?type=1&includeGuids=1`, async (items) => {
        for (const it of items) if (it.type === undefined || it.type === "movie") await onItem(movieRecord(it, s.roots), it);
      }, pageSize);
      continue;
    }
    await forEachPage(fetchLan, `${base}?type=2&includeGuids=1`, async (items) => {
      for (const it of items) {
        const { ids } = itemIds(it);
        const ty = titleYear(it.title, it.year);
        shows.set(String(it.ratingKey), {
          ids,
          year: ty.year,
          title: ty.title,
          originalTitle: it.originalTitle || "",
        });
      }
    }, pageSize);
    await forEachPage(fetchLan, `${base}?type=4&includeGuids=1`, async (items) => {
      for (const it of items) if (it.type === undefined || it.type === "episode") await onItem(episodeRecord(it, shows, s.roots), it);
    }, pageSize);
  }
  return { shows, sections };
}

// ---- batching ------------------------------------------------------------

// An episode without its number and without ids of its own can match
// nothing in Evey (date-based shows, half-scanned items).
function unmatchable(record) {
  return record.kind === "episode" && !(record.episode > 0) && Object.keys(record.ids).length === 0;
}

function batcher(importBatch, sourceUserId, batchSize) {
  let pending = [];
  let sent = 0;
  let skipped = 0;
  async function flush() {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    await importBatch(batch, []);
    sent += batch.length;
  }
  return {
    async add(record) {
      if (unmatchable(record)) {
        skipped += 1;
        return;
      }
      pending.push({ ...record, source_user_id: sourceUserId });
      if (pending.length >= batchSize) await flush();
    },
    flush,
    skip() { skipped += 1; },
    get sent() { return sent; },
    get skipped() { return skipped; },
  };
}

// ---- users ---------------------------------------------------------------

// A picture bigger than this is left out: the host refuses it anyway.
const MAX_AVATAR_BYTES = 32 * 1024;

// "C." is how an unclaimed server spells "not set".
function language(v) {
  const t = String(v ?? "").trim();
  return t === "C." ? "" : t;
}

// Only a thumb that is a path on this server can be fetched: an absolute
// URL points at plex.tv, which the plugin cannot reach. Best effort: any
// failure is an empty picture and never fails the users answer.
async function fetchAvatar(fetchLan, thumb) {
  const t = String(thumb ?? "");
  if (!t.startsWith("/")) return "";
  try {
    // The server's own resizer: the original can be several MB.
    const res = await fetchLan(withQuery("/photo/:/transcode", { width: "96", height: "96", minSize: "1", url: t }));
    if (Number(res && res.status) !== 200 || res.truncated) return "";
    const bytes = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body ?? "");
    if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return "";
    return bytes.toString("base64");
  } catch {
    return "";
  }
}

async function listUsers(fetchLan) {
  const mc = await getJSON(fetchLan, "/accounts");
  const accounts = Array.isArray(mc.Account) ? mc.Account : [];
  const users = [];
  for (const a of accounts) {
    const id = String(a && a.id != null ? a.id : "").trim();
    const name = String((a && a.name) || "").trim();
    if (!id || id === "0" || !name) continue;
    users.push({
      id,
      name: id === OWNER_ID ? `${name} (owner)` : name,
      avatar_base64: await fetchAvatar(fetchLan, a.thumb),
      audio_language: language(a.defaultAudioLanguage),
      subtitle_language: language(a.defaultSubtitleLanguage),
      subtitle_mode: a.subtitleMode == null ? "" : String(a.subtitleMode),
      // A local server keeps no parental limits or library sharing: those
      // live on plex.tv (managed users, shared libraries), which the plugin
      // cannot reach. Every account reads as unrestricted.
      has_parental_limit: false,
      parental_max_age: 0,
      blocked_tags: [],
      all_libraries: true,
      libraries: [],
    });
  }
  return users;
}

// ---- export --------------------------------------------------------------

// Plex keeps a 0-10 userRating (half stars, 5 stars = 10) for the account
// whose token reads the library. Only a clear opinion is folded: 4 stars and
// more is a like, one star or less a dislike, the middle stays unrated.
function userRatingToRating(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 8) return 1;
  if (n <= 2) return -1;
  return 0;
}

async function exportOwner(fetchLan, out, pageSize) {
  return walkLibrary(fetchLan, async (rec, item) => {
    const viewCount = num(item.viewCount);
    const viewOffset = num(item.viewOffset);
    const rating = userRatingToRating(item.userRating);
    if (viewCount <= 0 && viewOffset < MIN_POSITION_MS && rating === 0) return;
    await out.add({
      ...rec,
      played: viewCount > 0,
      play_count: int32(viewCount),
      position_ms: int32(viewOffset),
      last_played_at: timestamp(item.lastViewedAt),
      rating,
    });
  }, pageSize);
}

// The owner's video playlists, as the token reads them: a local server
// lists only the playlists of the account whose token asks. Smart playlists
// are left out: a copy of their rules' result at one moment is not what the
// user built, and it can be the whole library.
async function ownerPlaylists(fetchLan) {
  const mc = await getJSON(fetchLan, "/playlists?playlistType=video");
  const out = [];
  for (const p of Array.isArray(mc.Metadata) ? mc.Metadata : []) {
    if (!p || p.ratingKey == null || p.smart === true || p.smart === 1 || p.smart === "1") continue;
    if (p.playlistType !== undefined && p.playlistType !== "video") continue;
    out.push({ id: String(p.ratingKey), name: String(p.title || "") });
  }
  return out;
}

// One playlist's movies and episodes as record templates, in order, at most
// MAX_PLAYLIST_ITEMS. Each item is read with its section's roots and the
// shows the library walk found.
async function playlistRecords(fetchLan, playlistId, shows, sections, pageSize, onSkip) {
  const roots = new Map(sections.map((s) => [s.key, s.roots]));
  const out = [];
  let full = false;
  const path = `/playlists/${encodeURIComponent(playlistId)}/items?includeGuids=1`;
  await forEachPage(fetchLan, path, (items) => {
    for (const it of items) {
      if (full) return;
      const r = roots.get(String(it.librarySectionID ?? "")) || [];
      let rec = null;
      if (it.type === "movie") rec = movieRecord(it, r);
      else if (it.type === "episode") rec = episodeRecord(it, shows, r);
      if (!rec) continue;
      if (unmatchable(rec)) {
        onSkip();
        continue;
      }
      out.push(rec);
      if (out.length >= MAX_PLAYLIST_ITEMS) full = true;
    }
  }, pageSize);
  return out;
}

// Sends the owner's playlists after the records, in calls of at most
// PLAYLISTS_PER_CALL playlists and PLAYLIST_ITEMS_PER_CALL items. Resolves
// to the number of playlists sent.
async function exportPlaylists(fetchLan, importBatch, sourceUserId, library, pageSize, onSkip) {
  let group = [];
  let groupItems = 0;
  let sent = 0;
  const send = async () => {
    if (group.length === 0) return;
    await importBatch([], group);
    sent += group.length;
    group = [];
    groupItems = 0;
  };
  for (const pl of await ownerPlaylists(fetchLan)) {
    // Items name media only: the host ignores their watch fields.
    const items = (await playlistRecords(fetchLan, pl.id, library.shows, library.sections, pageSize, onSkip))
      .map((r) => ({ ...r, source_user_id: sourceUserId }));
    if (items.length === 0) continue;
    if (group.length >= PLAYLISTS_PER_CALL || groupItems + items.length > PLAYLIST_ITEMS_PER_CALL) await send();
    group.push({ source_user_id: sourceUserId, id: pl.id, name: pl.name, items });
    groupItems += items.length;
  }
  await send();
  return sent;
}

// Another account's state is only in the server's play history: one row per
// completed play. Rows are folded per item; an item no longer in the library
// has lost its ratingKey and keeps only its titles and numbers.
async function exportFromHistory(fetchLan, accountId, out, pageSize) {
  const library = new Map();
  const { shows } = await walkLibrary(fetchLan, (rec) => { if (rec.source_item_id) library.set(rec.source_item_id, rec); }, pageSize);
  // A show title names one show only when every listing of it that carries
  // ids agrees (the same show in two libraries); one without ids adds nothing.
  const showsByTitle = new Map();
  for (const s of shows.values()) {
    if (Object.keys(s.ids).length === 0) continue;
    const k = s.title.toLowerCase();
    const seen = showsByTitle.get(k);
    if (seen === undefined) showsByTitle.set(k, s);
    else if (seen && !sameIds(seen.ids, s.ids)) showsByTitle.set(k, null);
  }

  const plays = new Map();
  const path = `/status/sessions/history/all?accountID=${encodeURIComponent(accountId)}&sort=viewedAt:desc`;
  await forEachPage(fetchLan, path, (rows) => {
    for (const row of rows) {
      if (!row || (row.type !== "movie" && row.type !== "episode")) continue;
      if (row.accountID != null && String(row.accountID) !== String(accountId)) continue;
      const rk = row.ratingKey != null ? String(row.ratingKey) : "";
      const key = rk && library.has(rk)
        ? `rk:${rk}`
        : `t:${row.type}|${row.grandparentTitle || ""}|${row.title || ""}|${num(row.parentIndex)}|${num(row.index)}`;
      const agg = plays.get(key);
      if (agg) {
        agg.count += 1;
        agg.last = Math.max(agg.last, num(row.viewedAt));
      } else {
        plays.set(key, { row, rk, count: 1, last: num(row.viewedAt) });
      }
    }
  }, pageSize);

  for (const { row, rk, count, last } of plays.values()) {
    let rec = rk ? library.get(rk) : undefined;
    if (!rec) rec = orphanRecord(row, showsByTitle);
    await out.add({ ...rec, played: true, play_count: int32(count), position_ms: 0, last_played_at: timestamp(last) });
  }
}

function orphanRecord(row, showsByTitle) {
  if (row.type === "movie") {
    const ty = titleYear(row.title, yearOf(row.originallyAvailableAt));
    return {
      kind: "movie",
      ids: {},
      show_ids: {},
      title: ty.title,
      original_title: "",
      year: ty.year,
      duration_ms: 0,
      source_item_id: row.ratingKey != null ? String(row.ratingKey) : "",
      files: [],
    };
  }
  const showTitle = titleYear(row.grandparentTitle).title;
  const show = showsByTitle.get(showTitle.toLowerCase()) || null;
  return {
    kind: "episode",
    ids: {},
    show_ids: show ? { ...show.ids } : {},
    season: num(row.parentIndex),
    episode: num(row.index),
    title: showTitle,
    original_title: show ? show.originalTitle : "",
    year: show ? show.year : 0,
    duration_ms: 0,
    source_item_id: row.ratingKey != null ? String(row.ratingKey) : "",
    files: [],
  };
}

async function exportHistory({ fetchLan, importBatch, sourceUserId, pageSize = PAGE_SIZE, batchSize = BATCH_SIZE }) {
  const id = String(sourceUserId ?? "").trim();
  const out = batcher(importBatch, id, batchSize);
  let playlists = 0;
  try {
    if (!/^\d+$/.test(id) || id === "0") throw new PlexError(`unknown Plex account "${id}"`);
    if (id === OWNER_ID) {
      const library = await exportOwner(fetchLan, out, pageSize);
      await out.flush();
      playlists = await exportPlaylists(fetchLan, importBatch, id, library, pageSize, () => out.skip());
    } else {
      await exportFromHistory(fetchLan, id, out, pageSize);
      await out.flush();
    }
    return { sent: out.sent, skipped: out.skipped, playlists };
  } catch (e) {
    return { sent: out.sent, skipped: out.skipped, playlists, error: errorText(e) };
  }
}

function errorText(e) {
  if (!e) return "unknown error";
  return String(e.details || e.message || e);
}

// ---- strategy interface ----------------------------------------------------

const KIND = "plex";
// Plex wants a stable client identifier on every request.
const HEADERS = { Accept: "application/json", "X-Plex-Client-Identifier": "evey-plugin-switcher" };

// True when the server answers as Plex: GET /identity needs no token and
// carries the server's machineIdentifier. A FetchLan refusal is thrown as
// is; any other answer is simply "not Plex".
async function detect(fetchLan) {
  const res = await fetchLan("/identity");
  if (Number(res && res.status) !== 200 || res.truncated) return false;
  let doc;
  try {
    doc = JSON.parse(Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body ?? ""));
  } catch {
    return false;
  }
  const mc = doc && typeof doc === "object" ? doc.MediaContainer : null;
  return !!mc && typeof mc.machineIdentifier === "string" && mc.machineIdentifier.trim() !== "";
}

function skippedWarning(n) {
  return `${n} episodes had no episode number and no ids and were not sent`;
}

module.exports = {
  KIND,
  HEADERS,
  detect,
  skippedWarning,
  PAGE_SIZE,
  BATCH_SIZE,
  MAX_PLAYLIST_ITEMS,
  PLAYLISTS_PER_CALL,
  PlexError,
  userRatingToRating,
  parseGuid,
  itemIds,
  itemFiles,
  listUsers,
  exportHistory,
  errorText,
};
