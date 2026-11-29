// node --test suite for lib/: the payloads below have the shape a Jellyfin
// 12.4 server returns (PascalCase keys, ProviderIds "Tmdb"/"Imdb"/"Tvdb",
// UserData with 7-decimal dates, IndexNumberEnd on a multi-episode file,
// Path and MediaSources[].Path/Size, /Library/VirtualFolders Locations).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const jf = require("../lib/jellyfin.js");
const { readPayload, toResponse, fromStruct } = require("../lib/events.js");
const { handleEvent, answer } = require("./legacy.js").forKind("jellyfin");
const files = require("../lib/files.js");

const USER = "c667b37b270742d5bd6e47edbf4f3606";

const heat = {
  Name: "Heat",
  OriginalTitle: "Heat",
  Id: "e12451172622a2dde24d629c942b1433",
  RunTimeTicks: 102000000000,
  ProductionYear: 1995,
  ProviderIds: { Imdb: "tt0113277", Tmdb: "949" },
  IsFolder: false,
  Type: "Movie",
  UserData: {
    PlaybackPositionTicks: 0,
    PlayCount: 2,
    IsFavorite: false,
    LastPlayedDate: "1999-11-20T21:15:42.1234567Z",
    Played: true,
    Key: "e1245117-2622-a2dd-e24d-629c942b1433",
    ItemId: "e12451172622a2dde24d629c942b1433",
  },
};

const amelie = {
  Name: "Amélie",
  OriginalTitle: "Le Fabuleux Destin d'Amélie Poulain",
  Id: "3c24b3083289883aa3ead9dd545f9693",
  RunTimeTicks: 73200000000,
  ProductionYear: 2001,
  ProviderIds: { Imdb: "tt0211915", Tmdb: "194" },
  Type: "Movie",
  UserData: {
    PlayedPercentage: 32.7,
    PlaybackPositionTicks: 24000000000,
    PlayCount: 0,
    LastPlayedDate: "1999-11-25T19:00:00.0000000Z",
    Played: false,
  },
};

const seriesBB = {
  Name: "Breaking Bad",
  OriginalTitle: "Breaking Bad",
  Id: "0103bf114d246eff2e430b236d57c65a",
  ProductionYear: 2008,
  ProviderIds: { Imdb: "tt0903747", Tmdb: "1396", Tvdb: "81189" },
  Type: "Series",
};

const multiEp = {
  Name: "Cat's in the Bag... / ...And the Bag's in the River",
  Id: "ded698452c12bc842a05b29a38b2692c",
  RunTimeTicks: 30001280000,
  IndexNumber: 2,
  IndexNumberEnd: 3,
  ParentIndexNumber: 1,
  ProviderIds: { Tmdb: "62086", Tvdb: "349235" },
  Type: "Episode",
  SeriesName: "Breaking Bad",
  SeriesId: "0103bf114d246eff2e430b236d57c65a",
  SeasonId: "ae8c7ee5d42ee4adaf77be120aa8f750",
  UserData: { PlaybackPositionTicks: 0, PlayCount: 1, Played: true },
};

const fakeRes = (status, body, truncated = false) => ({ status, body: Buffer.from(body), truncated });
const json = (v) => fakeRes(200, JSON.stringify(v));

test("a movie maps to a WatchRecord", () => {
  const r = jf.toWatchRecord(heat, USER);
  assert.deepEqual(r, {
    source_user_id: USER,
    played: true,
    position_ms: 0,
    duration_ms: 10200000,
    play_count: 2,
    source_item_id: heat.Id,
    last_played_at: "1999-11-20T21:15:42.1234567Z",
    files: [],
    kind: "movie",
    ids: { imdb: "tt0113277", tmdb: "949" },
    show_ids: {},
    title: "Heat",
    original_title: "Heat",
    year: 1995,
    favorite: false,
    rating: 0,
  });
  const a = jf.toWatchRecord(amelie, USER);
  assert.equal(a.played, false);
  assert.equal(a.position_ms, 2400000);
  assert.equal(a.original_title, "Le Fabuleux Destin d'Amélie Poulain");
});

test("an episode maps with the show's ids, title and year, and its range", () => {
  const info = { ids: jf.mapProviderIds(seriesBB.ProviderIds), year: 2008, name: "Breaking Bad", originalTitle: "Breaking Bad" };
  const r = jf.toWatchRecord(multiEp, USER, info);
  assert.equal(r.kind, "episode");
  assert.deepEqual(r.ids, { tmdb: "62086", tvdb: "349235" });
  assert.deepEqual(r.show_ids, { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" });
  assert.equal(r.season, 1);
  assert.equal(r.episode, 2);
  assert.equal(r.episode_end, 3);
  assert.equal(r.title, "Breaking Bad");
  assert.equal(r.year, 2008);
  assert.equal(r.played, true);
  assert.equal(r.play_count, 1);
  assert.equal(r.duration_ms, 3000128);
  assert.equal(r.last_played_at, "");
});

test("an episode id equal to the show's is dropped from the episode", () => {
  const info = { ids: { tvdb: "81189", tmdb: "1396" }, year: 2008, name: "Breaking Bad" };
  const ep = { ...multiEp, ProviderIds: { Tvdb: "81189", Tmdb: "62086" } };
  assert.deepEqual(jf.toWatchRecord(ep, USER, info).ids, { tmdb: "62086" });
});

test("a special is season 0, and a single episode has no end", () => {
  const sp = { ...multiEp, ParentIndexNumber: 0, IndexNumber: 1, IndexNumberEnd: undefined };
  const r = jf.toWatchRecord(sp, USER, { ids: {}, year: 0 });
  assert.equal(r.season, 0);
  assert.equal(r.episode, 1);
  assert.equal(r.episode_end, 0);
});

test("an episode without numbers is kept with its own ids, else skipped", () => {
  const noNum = { ...multiEp, ParentIndexNumber: undefined, IndexNumber: undefined, IndexNumberEnd: undefined };
  const kept = jf.toWatchRecord(noNum, USER, { ids: {}, year: 0 });
  assert.equal(kept.season, 0);
  assert.equal(kept.episode, 0);
  assert.deepEqual(kept.ids, { tmdb: "62086", tvdb: "349235" });
  assert.equal(jf.toWatchRecord({ ...noNum, ProviderIds: {} }, USER, { ids: {}, year: 0 }), null);
});

test("ticks are 100 ns: divided by 10000 for milliseconds", () => {
  assert.equal(jf.ticksToMs(24000000000), 2400000);
  assert.equal(jf.ticksToMs(9999), 0);
  assert.equal(jf.ticksToMs(null), 0);
  assert.equal(jf.ticksToMs(-5), 0);
  assert.equal(jf.ticksToMs(612345678901), 61234567);
  // int32 in the WatchRecord: clamped, never wrapped.
  assert.equal(jf.ticksToMs(1e20), files.INT32_MAX);
});

test("Jellyfin dates parse with their 7 decimals, fewer, none, or an offset", () => {
  // RFC 3339 in UTC, the fraction kept without its trailing zeros.
  assert.equal(jf.parseJellyfinDate("1999-11-27T18:30:00.9999999Z"), "1999-11-27T18:30:00.9999999Z");
  assert.equal(jf.parseJellyfinDate("1999-11-27T18:30:00.5Z"), "1999-11-27T18:30:00.5Z");
  assert.equal(jf.parseJellyfinDate("1999-11-27T18:30:00Z"), "1999-11-27T18:30:00Z");
  assert.equal(jf.parseJellyfinDate("1999-11-27T18:30:00"), "1999-11-27T18:30:00Z");
  assert.equal(jf.parseJellyfinDate("1999-11-27T20:30:00.0000000+02:00"), "1999-11-27T18:30:00Z");
  assert.equal(jf.parseJellyfinDate("1999-11-27T00:30:00-01:30"), "1999-11-27T02:00:00Z");
  assert.equal(jf.parseJellyfinDate("0001-01-01T00:00:00.0000000Z"), "");
  assert.equal(jf.parseJellyfinDate(""), "");
  assert.equal(jf.parseJellyfinDate(undefined), "");
  assert.equal(jf.parseJellyfinDate("yesterday"), "");
});

test("ProviderIds keys are matched in any case and sentinels are dropped", () => {
  assert.deepEqual(jf.mapProviderIds({ TMDB: "949", imdb: "tt0113277", TvDb: "81189" }),
    { tmdb: "949", imdb: "tt0113277", tvdb: "81189" });
  assert.deepEqual(jf.mapProviderIds({ Tmdb: "0", Imdb: "none", Tvdb: "" }), {});
  assert.deepEqual(jf.mapProviderIds({ Tmdb: " 949 ", Imdb: "113277", Tvdb: "-1" }), { tmdb: "949", imdb: "tt0113277" });
  assert.deepEqual(jf.mapProviderIds({ Imdb: "TT0133093", TmdbCollection: "10", Zap2It: "x" }), { imdb: "tt0133093" });
  assert.deepEqual(jf.mapProviderIds({ Tmdb: "abc", Imdb: "tt", Tvdb: "null" }), {});
  assert.deepEqual(jf.mapProviderIds(null), {});
});

// A fake server: /Items pages from two lists, series lookups, users.
function fakeServer({ played = [], resumable = [], favorites = [], liked = [], series = [], users = [], folders, playlists = [], hook } = {}) {
  const calls = [];
  const fetchLan = async (path) => {
    calls.push(path);
    if (hook) {
      const r = hook(path, calls.length);
      if (r) return r;
    }
    const [p, q = ""] = path.split("?");
    const params = new URLSearchParams(q);
    if (p === "/Users") return json(users);
    // Playlists: {id, name, mediaType, owner, visibleTo: [user ids], items}.
    let m = /^\/Users\/([^/]+)\/Items$/.exec(p);
    if (m && params.get("includeItemTypes") === "Playlist") {
      const vis = playlists.filter((pl) => (pl.visibleTo || [pl.owner]).includes(m[1]));
      return json({ Items: vis.map((pl) => ({ Id: pl.id, Name: pl.name, Type: "Playlist", MediaType: pl.mediaType || "Video" })), TotalRecordCount: vis.length });
    }
    m = /^\/Users\/([^/]+)\/Items\/([^/]+)$/.exec(p);
    if (m) {
      const pl = playlists.find((x) => x.id === m[2] && (x.visibleTo || [x.owner]).includes(m[1]));
      if (!pl) return fakeRes(404, "");
      const admin = users.some((u) => u.Id === m[1] && u.Policy && u.Policy.IsAdministrator);
      return json({ Id: pl.id, Name: pl.name, Type: "Playlist", CanDelete: admin || pl.owner === m[1] });
    }
    m = /^\/Playlists\/([^/]+)\/Items$/.exec(p);
    if (m) {
      const pl = playlists.find((x) => x.id === m[1]);
      const start = Number(params.get("startIndex"));
      const limit = Number(params.get("limit"));
      return json({ Items: pl.items.slice(start, start + limit), TotalRecordCount: pl.items.length, StartIndex: start });
    }
    if (p === "/Library/VirtualFolders") return folders ? json(folders) : fakeRes(404, "");
    if (p === "/Items" && params.get("ids")) {
      const want = new Set(params.get("ids").split(","));
      return json({ Items: series.filter((s) => want.has(s.Id)), TotalRecordCount: want.size, StartIndex: 0 });
    }
    if (p === "/Items") {
      const f = params.get("filters");
      const list = params.get("isPlayed") === "true" ? played : f === "IsResumable" ? resumable
        : f === "IsFavorite" ? favorites : f === "Likes" ? liked : null;
      if (!list) return fakeRes(400, "bad filter");
      const start = Number(params.get("startIndex"));
      const limit = Number(params.get("limit"));
      return json({ Items: list.slice(start, start + limit), TotalRecordCount: list.length, StartIndex: start });
    }
    return fakeRes(404, "");
  };
  return { fetchLan, calls };
}

test("users: languages and mode from Configuration, null becomes empty", async () => {
  const { fetchLan } = fakeServer({ users: [
    { Id: "u1", Name: "A", Policy: {}, Configuration: { AudioLanguagePreference: "fre", SubtitleLanguagePreference: "eng", SubtitleMode: "Always" } },
    { Id: "u2", Name: "B", Policy: {}, Configuration: { AudioLanguagePreference: null, SubtitleLanguagePreference: "", SubtitleMode: "Default" } },
    { Id: "u3", Name: "C", Policy: {} },
  ] });
  assert.deepEqual(await jf.listUsers(fetchLan), [
    { id: "u1", name: "A", avatar_base64: "", audio_language: "fre", subtitle_language: "eng", subtitle_mode: "Always", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] },
    { id: "u2", name: "B", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "Default", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] },
    { id: "u3", name: "C", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] },
  ]);
});

test("users: avatar only with PrimaryImageTag, fetched small, base64; one failure never fails the list", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const calls = [];
  const users = [
    { Id: "has", Name: "Has", Policy: {}, PrimaryImageTag: "t" },
    { Id: "none", Name: "None", Policy: {} },
    { Id: "big", Name: "Big", Policy: {}, PrimaryImageTag: "t" },
    { Id: "bad", Name: "Bad", Policy: {}, PrimaryImageTag: "t" },
    { Id: "boom", Name: "Boom", Policy: {}, PrimaryImageTag: "t" },
    { Id: "edge", Name: "Edge", Policy: {}, PrimaryImageTag: "t" },
  ];
  const fetchLan = async (path) => {
    calls.push(path);
    if (path === "/Users") return json(users);
    if (path === "/Users/has/Images/Primary?maxWidth=96&quality=80") return fakeRes(200, png);
    if (path.startsWith("/Users/big/")) return fakeRes(200, Buffer.alloc(32 * 1024 + 1));
    if (path.startsWith("/Users/edge/")) return fakeRes(200, Buffer.alloc(32 * 1024));
    if (path.startsWith("/Users/bad/")) return fakeRes(404, "");
    throw new Error("connection reset");
  };
  const out = await jf.listUsers(fetchLan);
  assert.deepEqual(out.map((u) => u.avatar_base64 === "" ? "" : "pic"), ["pic", "", "", "", "", "pic"]);
  assert.equal(out[0].avatar_base64, png.toString("base64"));
  assert.ok(!calls.some((p) => p.includes("/none/")), "no request for a user without a picture");
});

function collector() {
  const batches = [];
  const playlistCalls = [];
  return {
    batches,
    playlistCalls,
    importBatch: async (records, playlists = []) => {
      if (records.length > 0) batches.push(records);
      if (playlists.length > 0) playlistCalls.push(playlists);
      return { imported: records.length };
    },
  };
}

const movie = (i, ud = { Played: true, PlayCount: 1 }) => ({
  Name: `Movie ${i}`, Id: `m${String(i).padStart(5, "0")}`, Type: "Movie", ProductionYear: 2000,
  RunTimeTicks: 60000000000, ProviderIds: { Tmdb: String(1000 + i) }, UserData: ud,
});

test("played and resumable are both read, an item in both is sent once", async () => {
  const both = { ...amelie, UserData: { ...amelie.UserData, Played: true } };
  const { fetchLan, calls } = fakeServer({ played: [heat, both], resumable: [both] });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.deepEqual(res, { sent: 2, skipped: 0, playlists: 0 });
  assert.deepEqual(c.batches.flat().map((r) => r.source_item_id), [heat.Id, amelie.Id]);
  assert.ok(calls.some((p) => p.includes("isPlayed=true")));
  assert.ok(calls.some((p) => p.includes("filters=IsResumable")));
  for (const p of calls.filter((x) => x.startsWith("/Items"))) assert.ok(p.includes(`userId=${USER}`), p);
});

test("pagination reads every page, PAGE_SIZE at a time", async () => {
  const played = Array.from({ length: 1234 }, (_, i) => movie(i));
  const { fetchLan, calls } = fakeServer({ played });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.equal(res.sent, 1234);
  const starts = calls.filter((p) => p.includes("isPlayed=true")).map((p) => new URLSearchParams(p.split("?")[1]).get("startIndex"));
  assert.equal(jf.PAGE_SIZE, 200);
  assert.deepEqual(starts, ["0", "200", "400", "600", "800", "1000", "1200"]);
  assert.ok(calls.every((p) => !p.startsWith("/Items?") || p.includes("ids=") || p.includes("limit=200")));
  assert.equal(new Set(c.batches.flat().map((r) => r.source_item_id)).size, 1234);
});

test("records go to the host in batches of at most 500", async () => {
  const played = Array.from({ length: 1001 }, (_, i) => movie(i));
  const { fetchLan } = fakeServer({ played });
  const c = collector();
  await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.deepEqual(c.batches.map((b) => b.length), [500, 500, 1]);
});

test("series ids are resolved in batched calls, each series once per export", async () => {
  const shows = Array.from({ length: 150 }, (_, i) => ({
    Id: `s${i}`, Name: `Show ${i}`, Type: "Series", ProductionYear: 1990 + (i % 30), ProviderIds: { Tvdb: String(5000 + i) },
  }));
  const eps = [];
  for (const s of shows) for (let e = 1; e <= 4; e++) {
    eps.push({ Id: `${s.Id}e${e}`, Type: "Episode", SeriesId: s.Id, SeriesName: s.Name, ParentIndexNumber: 1, IndexNumber: e, UserData: { Played: true } });
  }
  const { fetchLan, calls } = fakeServer({ played: eps, resumable: [eps[0], eps[599]], series: shows });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.equal(res.sent, 600);
  const lookups = calls.filter((p) => p.includes("ids="));
  const asked = lookups.flatMap((p) => new URLSearchParams(p.split("?")[1]).get("ids").split(","));
  assert.equal(asked.length, 150, "each series asked once");
  assert.ok(lookups.every((p) => new URLSearchParams(p.split("?")[1]).get("ids").split(",").length <= jf.SERIES_IDS_PER_CALL));
  const last = c.batches.flat().find((r) => r.source_item_id === "s149e4");
  assert.deepEqual(last.show_ids, { tvdb: "5149" });
  assert.equal(last.year, 1990 + (149 % 30));
  assert.equal(last.title, "Show 149");
});

test("episodes without numbers or ids are skipped and counted", async () => {
  const bad = { Id: "x1", Type: "Episode", SeriesId: "s", SeriesName: "S", UserData: { Played: true } };
  const { fetchLan } = fakeServer({ played: [heat, bad], series: [{ Id: "s", Name: "S", ProviderIds: {} }] });
  const c = collector();
  const out = await handleEvent("history.export", { source_user_id: USER }, { fetchLan, importBatch: c.importBatch });
  assert.equal(out.sent, 1);
  assert.equal(out.skipped, 1);
  assert.match(out.warning, /1 episodes/);
});

const failing = (res) => fakeServer({ played: [heat], hook: (p) => (p.includes("startIndex=0") && p.includes("isPlayed") ? res : null) }).fetchLan;

test("an empty 503 is Jellyfin's network policy refusing Evey", async () => {
  await assert.rejects(jf.exportUser({ fetchLan: failing(fakeRes(503, "")), importBatch: async () => {}, userId: USER }),
    { message: jf.MSG_REFUSED_BY_NETWORK });
  const other = await jf.exportUser({ fetchLan: failing(fakeRes(503, "Server is starting")), importBatch: async () => {}, userId: USER })
    .catch((e) => e.message);
  assert.match(other, /HTTP 503/);
});

test("a 401 says the key was refused", async () => {
  await assert.rejects(jf.getJson(async () => fakeRes(401, ""), "/Users"), { message: jf.MSG_KEY_REFUSED });
});

test("a truncated answer stops the export, it is never the end of the library", async () => {
  const played = Array.from({ length: 700 }, (_, i) => movie(i));
  const { fetchLan } = fakeServer({ played, hook: (p) => (p.includes("startIndex=600") ? fakeRes(200, "{\"Items\":[", true) : null) });
  const c = collector();
  const out = await handleEvent("history.export", { source_user_id: USER }, { fetchLan, importBatch: c.importBatch });
  assert.match(out.error, /cut at the host's size limit/);
  assert.equal(out.sent, 500, "the first full batch went out, nothing after the cut page");
});

test("invalid JSON and other statuses stop the export with a clear error", async () => {
  await assert.rejects(jf.exportUser({ fetchLan: failing(fakeRes(200, "<html>")), importBatch: async () => {}, userId: USER }),
    /not valid JSON/);
  await assert.rejects(jf.exportUser({ fetchLan: failing(fakeRes(500, "boom")), importBatch: async () => {}, userId: USER }),
    /HTTP 500 to \/Items$/);
  await assert.rejects(jf.exportUser({ fetchLan: async () => json({ nope: 1 }), importBatch: async () => {}, userId: USER }),
    /no Items/);
});

test("a FailedPrecondition from FetchLan is passed on with its message", async () => {
  const err = Object.assign(new Error("9 FAILED_PRECONDITION: address changed"), { code: 9, details: "address changed" });
  const out = await handleEvent("history.users", {}, { fetchLan: async () => { throw err; } });
  assert.deepEqual(out, { error: "address changed" });
  const other = Object.assign(new Error("14 UNAVAILABLE: no connection"), { code: 14, details: "no connection" });
  const out2 = await handleEvent("history.users", {}, { fetchLan: async () => { throw other; } });
  assert.equal(out2.error, "could not reach Jellyfin (/Users): no connection");
});

test("a failing ImportWatchHistory stops the export and reports what was sent", async () => {
  const played = Array.from({ length: 1200 }, (_, i) => movie(i));
  const { fetchLan } = fakeServer({ played });
  let n = 0;
  const importBatch = async () => {
    if (++n === 2) throw Object.assign(new Error("9 FAILED_PRECONDITION: no import running"), { code: 9, details: "no import running" });
  };
  const out = await handleEvent("history.export", { source_user_id: USER }, { fetchLan, importBatch });
  assert.deepEqual(out, { sent: 500, error: "no import running" });
});

test("users: disabled ones are skipped", async () => {
  const users = [
    { Name: "admin", Id: "c667", Policy: { IsAdministrator: true, IsDisabled: false, IsHidden: true } },
    { Name: "alice", Id: "022b", Policy: { IsAdministrator: false, IsDisabled: false } },
    { Name: "bob", Id: "f679", Policy: { IsAdministrator: false, IsDisabled: true } },
  ];
  const { fetchLan } = fakeServer({ users });
  assert.deepEqual(await handleEvent("history.users", {}, { fetchLan }),
    { users: [{ id: "c667", name: "admin", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }, { id: "022b", name: "alice", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }] });
  const refused = await handleEvent("history.users", {}, { fetchLan: async () => fakeRes(401, "") });
  assert.deepEqual(refused, { error: jf.MSG_KEY_REFUSED });
});

test("camelCase answers are read too", async () => {
  const r = jf.toWatchRecord({ name: "Heat", id: "e1", type: "Movie", productionYear: 1995, providerIds: { tmdb: "949" },
    userData: { played: true, playCount: 1 } }, USER);
  assert.equal(r.title, "Heat");
  assert.deepEqual(r.ids, { tmdb: "949" });
  assert.equal(r.played, true);
});

test("an unknown event is not handled, an export without a user is refused", async () => {
  assert.equal(await handleEvent("metadata.request", {}, {}), null);
  assert.deepEqual(await handleEvent("history.export", {}, {}), { sent: 0, error: "no source_user_id in the request" });
});

test("the items request asks for the fields the records need, 500 a page", () => {
  const p = new URLSearchParams(jf.itemsPath(USER, { isPlayed: "true" }, 500).split("?")[1]);
  assert.equal(p.get("userId"), USER);
  assert.equal(p.get("recursive"), "true");
  assert.equal(p.get("includeItemTypes"), "Movie,Episode");
  assert.equal(p.get("fields"), "ProviderIds,OriginalTitle,Path,MediaSources");
  assert.equal(p.get("enableUserData"), "true");
  assert.equal(p.get("limit"), "200");
  assert.equal(p.get("startIndex"), "500");
});

// --- files -------------------------------------------------------------

// Trimmed from a 12.4 server's /Items?userId=...&fields=Path,MediaSources
// (a non-administrator user) and its /Library/VirtualFolders.
const realFolders = [
  { Name: "Movies", Locations: ["/media/movies"], CollectionType: "movies", ItemId: "f137a2dd21bbc1b99aa5c0f6bf02a805" },
  { Name: "Shows", Locations: ["/media/tv"], CollectionType: "tvshows", ItemId: "a656b907eb3a73532e40e44b968d0225" },
];
const realHeat = {
  ...heat,
  Path: "/media/movies/Heat (1995)/Heat (1995).mkv",
  MediaSources: [{
    Protocol: "File", Id: heat.Id, Path: "/media/movies/Heat (1995)/Heat (1995).mkv", Type: "Default",
    Container: "mkv", Size: 295965, Name: "Heat (1995)", IsRemote: false, MediaStreams: [{ Codec: "h264", Type: "Video", Index: 0 }],
  }],
};
const realEp = {
  ...multiEp,
  Path: "/media/tv/Breaking Bad/Season 01/Breaking Bad - S01E02-E03.mkv",
  MediaSources: [{ Protocol: "File", Path: "/media/tv/Breaking Bad/Season 01/Breaking Bad - S01E02-E03.mkv", Size: 295965, Type: "Default" }],
};

test("files come from MediaSources, relative to the library folder", async () => {
  const { fetchLan, calls } = fakeServer({ played: [realHeat, realEp], folders: realFolders, series: [seriesBB] });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.deepEqual(res, { sent: 2, skipped: 0, playlists: 0 });
  assert.equal(calls[0], "/Library/VirtualFolders");
  assert.equal(calls.filter((p) => p === "/Library/VirtualFolders").length, 1, "read once per export");
  const [m, e] = c.batches.flat();
  assert.deepEqual(m.files, [{
    path: "/media/movies/Heat (1995)/Heat (1995).mkv", library_relative_path: "Heat (1995)/Heat (1995).mkv", size_bytes: 295965,
  }]);
  assert.deepEqual(e.files, [{
    path: "/media/tv/Breaking Bad/Season 01/Breaking Bad - S01E02-E03.mkv",
    library_relative_path: "Breaking Bad/Season 01/Breaking Bad - S01E02-E03.mkv", size_bytes: 295965,
  }]);
});

test("every version is a file; a remote source is not; Path alone has no size", () => {
  const roots = ["/media/movies"];
  const two = {
    ...realHeat,
    MediaSources: [
      realHeat.MediaSources[0],
      { Protocol: "File", Path: "/media/movies/Heat (1995)/Heat (1995) - 2160p.mkv", Size: 9007199254740991 },
      { Protocol: "Http", Path: "https://example.invalid/heat.m3u8", Size: 10 },
      { Protocol: "File", Path: "/media/movies/Heat (1995)/Heat (1995).mkv", Size: 295965 },
    ],
  };
  assert.deepEqual(jf.itemFiles(two, roots).map((f) => [f.library_relative_path, f.size_bytes]), [
    ["Heat (1995)/Heat (1995).mkv", 295965],
    ["Heat (1995)/Heat (1995) - 2160p.mkv", 9007199254740991],
  ]);
  assert.deepEqual(jf.itemFiles({ Path: "/elsewhere/x.mkv" }, roots), [{ path: "/elsewhere/x.mkv", library_relative_path: "", size_bytes: 0 }]);
  assert.deepEqual(jf.itemFiles({}, roots), []);
});

test("relative paths: longest root, Windows separators and case, no partial folder name", () => {
  assert.equal(files.relativePath("/media/movies/A/a.mkv", ["/media", "/media/movies/"]), "A/a.mkv");
  assert.equal(files.relativePath("/media/movies2/a.mkv", ["/media/movies"]), "");
  assert.equal(files.relativePath("/media/movies", ["/media/movies"]), "");
  assert.equal(files.relativePath("D:\\Films\\Heat (1995)\\Heat.mkv", ["d:\\films"]), "Heat (1995)/Heat.mkv");
  assert.equal(files.relativePath("\\\\nas\\share\\tv\\S\\e.mkv", ["\\\\NAS\\share\\tv\\"]), "S/e.mkv");
  assert.equal(files.relativePath("/Media/movies/a.mkv", ["/media/movies"]), "", "case counts on a Unix path");
});

test("library folders: 403 and 404 go on without relative paths, a 401 stops", async () => {
  for (const status of [403, 404]) {
    const { fetchLan } = fakeServer({ played: [realHeat], hook: (p) => (p === "/Library/VirtualFolders" ? fakeRes(status, "") : null) });
    const c = collector();
    const logs = [];
    await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER, log: (m) => logs.push(m) });
    assert.equal(c.batches.flat()[0].files[0].library_relative_path, "");
    assert.equal(c.batches.flat()[0].files[0].size_bytes, 295965);
    assert.match(logs[0], /library folders not readable/);
  }
});

test("a refused key is one request and its error, never retried", async () => {
  let n = 0;
  const fetchLan = async () => { n++; return fakeRes(401, ""); };
  const exp = await answer({ event_type: "history.export", payload_json: JSON.stringify({ source_user_id: USER }) },
    { fetchLan, importBatch: async () => assert.fail("nothing to import") });
  assert.equal(n, 1);
  assert.deepEqual(exp, { handled: true, history_export: { sent: 0, error: jf.MSG_KEY_REFUSED } });
  n = 0;
  const users = await answer({ event_type: "history.users", payload_json: "{}" }, { fetchLan });
  assert.equal(n, 1);
  assert.deepEqual(users, { handled: true, history_users: { users: [], error: jf.MSG_KEY_REFUSED } });
});

// --- plugin API version 2 ----------------------------------------------

test("the request is read from payload_json, the Struct only when it is empty", () => {
  assert.deepEqual(readPayload({ payload_json: '{"source_user_id":"u1"}', payload: { fields: { source_user_id: { stringValue: "old" } } } }),
    { source_user_id: "u1" });
  assert.deepEqual(readPayload({ payload_json: "  ", payload: { fields: { source_user_id: { stringValue: "old" } } } }),
    { source_user_id: "old" });
  assert.deepEqual(readPayload({}), {});
  for (const bad of ["[1]", "null", "3", "{nope"]) assert.throws(() => readPayload({ payload_json: bad }), /payload_json is not a JSON object/);
  assert.deepEqual(fromStruct({ fields: { source_user_id: { stringValue: "u1" }, n: { number_value: 2 } } }), { source_user_id: "u1", n: 2 });
});

test("answers use the typed results and keep the error", async () => {
  const users = [{ Name: "alice", Id: "022b", Policy: {} }];
  const { fetchLan } = fakeServer({ users, played: [heat] });
  const c = collector();
  assert.deepEqual(await answer({ event_type: "history.users", payload_json: "{}" }, { fetchLan }),
    { handled: true, history_users: { users: [{ id: "022b", name: "alice", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }], error: "" } });
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: `{"source_user_id":"${USER}"}` }, { fetchLan, importBatch: c.importBatch }),
    { handled: true, history_export: { sent: 1, error: "" } });
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: "{}" }, { fetchLan }),
    { handled: true, history_export: { sent: 0, error: "no source_user_id in the request" } });
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: "[]" }, { fetchLan }),
    { handled: true, history_export: { sent: 0, error: "payload_json is not a JSON object" } });
  assert.deepEqual(await answer({ event_type: "metadata.request", payload_json: "{}" }, { fetchLan }), { handled: false });
  assert.deepEqual(toResponse("history.export", { sent: 3, skipped: 1, warning: "w" }), { handled: true, history_export: { sent: 3, error: "" } });
});

test("typed answers and records survive the real proto encoding", () => {
  const protoLoader = require("@grpc/proto-loader");
  const def = protoLoader.loadSync(new URL("../plugin_api.proto", import.meta.url).pathname, { keepCase: true });
  const R = def["plugin.v1.EventResponse"];
  const back = R.deserialize(R.serialize({ handled: true, history_export: { sent: 500, error: "x" } }));
  assert.equal(back.history_export.sent, 500);
  assert.equal(back.history_export.error, "x");
  assert.equal(back.result, undefined);
  const u = R.deserialize(R.serialize(toResponse("history.users", { users: [{ id: "a", name: "A" }] })));
  assert.deepEqual(u.history_users.users, [{ id: "a", name: "A" }]);
  const N = def["plugin.v1.EventNotification"];
  const req = N.deserialize(N.serialize({ event_type: "history.export", payload_json: `{"source_user_id":"${USER}"}` }));
  assert.deepEqual(readPayload(req), { source_user_id: USER });

  const W = def["plugin.v1.ImportWatchHistoryRequest"];
  const rec = jf.toWatchRecord({ ...realHeat, RunTimeTicks: 1e20 }, USER, undefined, ["/media/movies"]);
  const w = W.deserialize(W.serialize({ records: [rec] })).records[0];
  assert.equal(w.duration_ms, files.INT32_MAX);
  assert.equal(w.last_played_at, "1999-11-20T21:15:42.1234567Z");
  assert.deepEqual(w.files, [{ path: realHeat.Path, library_relative_path: "Heat (1995)/Heat (1995).mkv", size_bytes: 295965 }]);
});

// --- favorites, likes, parental limits, libraries, playlists -------------

test("likes fold to 1 and -1, an unset opinion is 0, the number is not read", () => {
  assert.equal(jf.likesToRating(true), 1);
  assert.equal(jf.likesToRating(false), -1);
  assert.equal(jf.likesToRating(undefined), 0);
  assert.equal(jf.likesToRating(null), 0);
  const liked = jf.toWatchRecord({ ...heat, UserData: { ...heat.UserData, Likes: true, Rating: 7.5, IsFavorite: true } }, USER);
  assert.equal(liked.rating, 1);
  assert.equal(liked.favorite, true);
  const disliked = jf.toWatchRecord({ ...heat, UserData: { ...heat.UserData, Likes: false, Rating: 1 } }, USER);
  assert.equal(disliked.rating, -1);
  assert.equal(disliked.favorite, false);
});

test("parental: MaxParentalRating is the age, null is no limit, tags trimmed and deduplicated", () => {
  assert.deepEqual(jf.parental({ MaxParentalRating: 13, BlockedTags: [" horror", "Horror", "", "gore"] }),
    { has_parental_limit: true, parental_max_age: 13, blocked_tags: ["horror", "gore"] });
  assert.deepEqual(jf.parental({ MaxParentalRating: 0, BlockedTags: [] }),
    { has_parental_limit: true, parental_max_age: 0, blocked_tags: [] });
  assert.deepEqual(jf.parental({ MaxParentalRating: null, BlockedTags: ["x"] }),
    { has_parental_limit: false, parental_max_age: 0, blocked_tags: ["x"] });
  assert.deepEqual(jf.parental({}), { has_parental_limit: false, parental_max_age: 0, blocked_tags: [] });
});

const realFoldersWithIds = [
  { Name: "Movies", ItemId: "f137a2dd21bbc1b99aa5c0f6bf02a805", Locations: ["/media/movies"] },
  { Name: "Shows", ItemId: "a656b907eb3a73532e40e44b968d0225", Locations: ["/media/tv", "/media/tv2"] },
];

test("libraries: all folders, or the enabled ones by id with their locations, an unknown id dropped", () => {
  assert.deepEqual(jf.libraryAccess({ EnableAllFolders: true, EnabledFolders: [] }, realFoldersWithIds),
    { all_libraries: true, libraries: [] });
  assert.deepEqual(jf.libraryAccess({ EnableAllFolders: false, EnabledFolders: ["a656b907-eb3a-7353-2e40-e44b968d0225", "dead"] }, realFoldersWithIds),
    { all_libraries: false, libraries: [{ name: "Shows", paths: ["/media/tv", "/media/tv2"] }] });
  assert.deepEqual(jf.libraryAccess({ EnableAllFolders: false, EnabledFolders: [] }, realFoldersWithIds),
    { all_libraries: false, libraries: [] });
  // A collections or playlists folder is not a media library: left out.
  const withCollections = [...realFoldersWithIds, { Name: "Collections", CollectionType: "boxsets", ItemId: "c0ffee", Locations: ["/config/data/collections"] }];
  assert.deepEqual(jf.libraryAccess({ EnableAllFolders: false, EnabledFolders: ["c0ffee"] }, withCollections),
    { all_libraries: false, libraries: [] });
});

test("users: parental and libraries from the Policy; the folders are read only for a restricted user", async () => {
  const open = fakeServer({ users: [{ Id: "u1", Name: "A", Policy: { EnableAllFolders: true } }] });
  const [a] = await jf.listUsers(open.fetchLan);
  assert.equal(a.all_libraries, true);
  assert.ok(!open.calls.includes("/Library/VirtualFolders"));
  const shut = fakeServer({
    folders: realFoldersWithIds,
    users: [{ Id: "u2", Name: "B", Policy: { MaxParentalRating: 10, BlockedTags: ["gore"], EnableAllFolders: false, EnabledFolders: ["f137a2dd21bbc1b99aa5c0f6bf02a805"] } }],
  });
  const [b] = await jf.listUsers(shut.fetchLan);
  assert.deepEqual([b.has_parental_limit, b.parental_max_age, b.blocked_tags, b.all_libraries, b.libraries],
    [true, 10, ["gore"], false, [{ name: "Movies", paths: ["/media/movies"] }]]);
});

test("favorites and likes are read too, even unplayed, each item once", async () => {
  const fav = { ...amelie, Id: "fav1", UserData: { Played: false, PlayCount: 0, IsFavorite: true } };
  const like = { ...heat, Id: "like1", UserData: { Played: false, PlayCount: 0, Likes: true, Rating: 10 } };
  const heatFav = { ...heat, UserData: { ...heat.UserData, IsFavorite: true } };
  const { fetchLan, calls } = fakeServer({ played: [heatFav], favorites: [fav, heatFav], liked: [like, fav] });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: USER });
  assert.equal(res.sent, 3);
  const recs = c.batches.flat();
  assert.deepEqual(recs.map((r) => [r.source_item_id, r.played, r.favorite, r.rating]),
    [[heat.Id, true, true, 0], ["fav1", false, true, 0], ["like1", false, false, 1]]);
  assert.ok(calls.some((p) => p.includes("filters=IsFavorite") && p.includes("includeItemTypes=Movie,Episode")));
  assert.ok(calls.some((p) => p.includes("filters=Likes")));
  assert.ok(!calls.some((p) => p.includes("filters=Dislikes")), "Dislikes also returns unrated items");
});

const ADMIN = "c667b37b270742d5bd6e47edbf4f3606";
const ALICE = "022bc6a92c794741b01203eb744138d1";
const plUsers = [
  { Id: ADMIN, Name: "admin", Policy: { IsAdministrator: true } },
  { Id: ALICE, Name: "alice", Policy: {} },
];

test("playlists: the user's own video playlists, in order, after the records", async () => {
  const playlists = [
    { id: "own", name: "Soirée", owner: ALICE, items: [{ ...amelie, Id: "a" }, heat] },
    { id: "pub", name: "Public of admin", owner: ADMIN, visibleTo: [ADMIN, ALICE], items: [heat] },
    { id: "music", name: "Songs", owner: ALICE, mediaType: "Audio", items: [heat] },
  ];
  const { fetchLan, calls } = fakeServer({ users: plUsers, played: [heat], playlists });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: ALICE });
  assert.equal(res.playlists, 1);
  assert.equal(c.playlistCalls.length, 1);
  const [pl] = c.playlistCalls[0];
  assert.deepEqual([pl.source_user_id, pl.id, pl.name], [ALICE, "own", "Soirée"]);
  assert.deepEqual(pl.items.map((r) => r.source_item_id), ["a", heat.Id]);
  assert.ok(!calls.some((p) => p.startsWith("/Playlists/music/")), "an audio playlist is not read");
  assert.ok(calls.some((p) => p.startsWith("/Playlists/own/Items?") && p.includes(`userId=${ALICE}`)));
});

test("playlists: an administrator does not take a playlist a non-administrator owns", async () => {
  const playlists = [
    { id: "alicepub", name: "Alice public", owner: ALICE, visibleTo: [ADMIN, ALICE], items: [heat] },
    { id: "mine", name: "Admin's", owner: ADMIN, visibleTo: [ADMIN, ALICE], items: [heat] },
  ];
  const { fetchLan } = fakeServer({ users: plUsers, playlists });
  const c = collector();
  await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: ADMIN });
  assert.deepEqual(c.playlistCalls.flat().map((p) => p.id), ["mine"]);
});

test("playlists: at most 2000 items each, 50 a call and 2000 items a call, empty ones not sent", async () => {
  const many = Array.from({ length: 2100 }, (_, i) => movie(i));
  const small = (n) => ({ id: `p${n}`, name: `P${n}`, owner: ALICE, items: [movie(n)] });
  const playlists = [
    { id: "big", name: "Big", owner: ALICE, items: many },
    { id: "empty", name: "Empty", owner: ALICE, items: [] },
    ...Array.from({ length: 60 }, (_, i) => small(i)),
  ];
  const { fetchLan } = fakeServer({ users: plUsers, playlists });
  const c = collector();
  const res = await jf.exportUser({ fetchLan, importBatch: c.importBatch, userId: ALICE });
  assert.equal(res.playlists, 61);
  assert.equal(c.playlistCalls[0].length, 1);
  assert.equal(c.playlistCalls[0][0].items.length, jf.MAX_PLAYLIST_ITEMS);
  for (const call of c.playlistCalls) {
    assert.ok(call.length <= jf.PLAYLISTS_PER_CALL);
    assert.ok(call.reduce((n, p) => n + p.items.length, 0) <= 2000);
  }
  assert.ok(!c.playlistCalls.flat().some((p) => p.id === "empty"));
});
