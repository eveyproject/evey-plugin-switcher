const { test } = require("node:test");
const assert = require("node:assert/strict");
const plex = require("../lib/plex");
const { fakePlex, guids, movie, show, episode, historyRow } = require("./fixtures/server");

// Plex dates are epoch seconds; records carry them as RFC 3339 UTC.
const iso = (sec) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");

// Heat's file as a real 1.43 server lists it under Media[].Part[].
const HEAT_PART = { id: 1, key: "/library/parts/1/1/file.mkv", file: "/data/movies/Heat (1995)/Heat (1995).mkv", size: 70664, container: "mkv" };
const HEAT_FILES = [{ path: HEAT_PART.file, library_relative_path: "Heat (1995)/Heat (1995).mkv", size_bytes: 70664 }];

function collector() {
  const batches = [];
  return {
    batches,
    importBatch: async (records) => { batches.push(records); return { imported: records.length }; },
    get records() { return batches.flat(); },
  };
}

function library(extra = {}) {
  return {
    accounts: [
      { id: 0, key: "/accounts/0", name: "" },
      { id: 1, key: "/accounts/1", name: "Alice", thumb: "" },
      { id: 23, key: "/accounts/23", name: "Kids" },
      { id: 24, key: "/accounts/24", name: "  " },
    ],
    sections: [
      {
        key: "1", type: "movie", title: "Movies", locations: ["/data/movies"],
        items: [
          movie(1, "Heat", 1995, {
            Guid: guids("imdb://tt0113277", "tmdb://949", "tvdb://1305"),
            viewCount: 2, lastViewedAt: 1700000500, originalTitle: "Heat",
            Media: [{ id: 1, duration: 7020000, container: "mkv", Part: [HEAT_PART] }],
          }),
          movie(2, "The Matrix", 1999, { Guid: guids("imdb://tt0133093", "tmdb://603"), viewOffset: 120000, lastViewedAt: 1700000600 }),
          movie(3, "Alien", 1979, { Guid: guids("imdb://tt0078748", "tmdb://348"), viewOffset: 59999 }),
          movie(4, "Unseen", 2001, { Guid: guids("tmdb://1") }),
          movie(5, "Old Film", 1950, { guid: "com.plexapp.agents.imdb://tt0042192?lang=en", viewCount: 1 }),
          movie(6, "Local Film", 2010, { guid: "local://6", viewCount: 1 }),
        ],
      },
      {
        key: "2", type: "show", title: "TV",
        shows: [
          show(10, "Breaking Bad", 2008, { Guid: guids("imdb://tt0903747", "tmdb://1396", "tvdb://81189") }),
          show(20, "Legacy Show", 1999, { guid: "com.plexapp.agents.thetvdb://70000?lang=en" }),
        ],
        items: [
          episode(11, 10, "Breaking Bad", 1, 1, {
            Guid: guids("imdb://tt0959621", "tmdb://62085", "tvdb://349232"),
            viewCount: 1, lastViewedAt: 1700000700,
          }),
          episode(12, 10, "Breaking Bad", 1, 2, { Guid: guids("tvdb://349233", "tmdb://1396"), viewOffset: 600000 }),
          episode(13, 10, "Breaking Bad", 1, 3, { Guid: guids("tvdb://349235") }),
          episode(21, 20, "Legacy Show", 2, 5, { guid: "com.plexapp.agents.thetvdb://70000/2/5?lang=en", viewCount: 3, lastViewedAt: 1700000800 }),
        ],
      },
      { key: "9", type: "artist", title: "Music", items: [] },
    ],
    history: [],
    ...extra,
  };
}

test("accounts listing skips id 0 and empty names, keeps ids exact and marks the owner", async () => {
  const { fetchLan, calls } = fakePlex(library());
  const users = await plex.listUsers(fetchLan);
  assert.deepEqual(users, [{ id: "1", name: "Alice (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }, { id: "23", name: "Kids", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }]);
  assert.deepEqual(calls, ["/accounts"]);
});

test("accounts listing of an unclaimed server (only the Administrator entry)", async () => {
  const { fetchLan } = fakePlex(library({ accounts: [{ id: 1, key: "/accounts/1", name: "Administrator", thumb: "" }] }));
  assert.deepEqual(await plex.listUsers(fetchLan), [{ id: "1", name: "Administrator (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }]);
});

test("accounts listing: languages and mode mapped, \"C.\" and missing become empty", async () => {
  const { fetchLan } = fakePlex(library({ accounts: [
    { id: 1, name: "Alice", thumb: "", defaultAudioLanguage: "fr", defaultSubtitleLanguage: "en", subtitleMode: 1, autoSelectAudio: true },
    { id: 2, name: "Bob", thumb: "", defaultAudioLanguage: "C.", defaultSubtitleLanguage: "C.", subtitleMode: 0 },
    { id: 3, name: "Cy" },
  ] }));
  const users = await plex.listUsers(fetchLan);
  assert.deepEqual(users.map((u) => [u.audio_language, u.subtitle_language, u.subtitle_mode]), [
    ["fr", "en", "1"], ["", "", "0"], ["", "", ""],
  ]);
});

test("accounts listing: avatar from a server-path thumb only, 32 KiB cap, failures never fail the list", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const accounts = [
    { id: 1, name: "Path", thumb: "/accounts/1/thumb" },
    { id: 2, name: "Remote", thumb: "https://plex.tv/users/abc/avatar" },
    { id: 3, name: "Big", thumb: "/big" },
    { id: 4, name: "Bad", thumb: "/bad" },
    { id: 5, name: "Boom", thumb: "/boom" },
    { id: 6, name: "Edge", thumb: "/edge" },
  ];
  const calls = [];
  const fetchLan = async (p) => {
    calls.push(p);
    const u = new URL(p, "http://plex.invalid");
    if (u.pathname === "/accounts") return { status: 200, truncated: false, body: Buffer.from(JSON.stringify({ MediaContainer: { Account: accounts } })) };
    assert.equal(u.pathname, "/photo/:/transcode");
    assert.equal(u.searchParams.get("width"), "96");
    assert.equal(u.searchParams.get("height"), "96");
    const thumb = u.searchParams.get("url");
    if (thumb === "/accounts/1/thumb") return { status: 200, truncated: false, body: png };
    if (thumb === "/big") return { status: 200, truncated: false, body: Buffer.alloc(32 * 1024 + 1) };
    if (thumb === "/edge") return { status: 200, truncated: false, body: Buffer.alloc(32 * 1024) };
    if (thumb === "/bad") return { status: 404, truncated: false, body: Buffer.from("") };
    throw new Error("connection reset");
  };
  const users = await plex.listUsers(fetchLan);
  assert.deepEqual(users.map((u) => (u.avatar_base64 ? "pic" : "")), ["pic", "", "", "", "", "pic"]);
  assert.equal(users[0].avatar_base64, png.toString("base64"));
  assert.ok(!calls.some((c) => c.includes("plex.tv")), "an absolute thumb is never fetched");
});

test("Guid parsing: modern ids, the three legacy forms and junk", () => {
  assert.deepEqual(plex.parseGuid("tmdb://949"), { own: { tmdb: "949" }, show: {} });
  assert.deepEqual(plex.parseGuid("imdb://tt0113277"), { own: { imdb: "tt0113277" }, show: {} });
  assert.deepEqual(plex.parseGuid("tvdb://81189"), { own: { tvdb: "81189" }, show: {} });
  assert.deepEqual(plex.parseGuid("com.plexapp.agents.imdb://tt0042192?lang=en"), { own: { imdb: "tt0042192" }, show: {} });
  assert.deepEqual(plex.parseGuid("com.plexapp.agents.themoviedb://603?lang=fr"), { own: { tmdb: "603" }, show: {} });
  // An episode under the legacy series agent names the SHOW's id.
  assert.deepEqual(plex.parseGuid("com.plexapp.agents.thetvdb://81189/1/2?lang=en"), { own: {}, show: { tvdb: "81189" } });
  assert.deepEqual(plex.parseGuid("com.plexapp.agents.thetvdb://81189?lang=en"), { own: { tvdb: "81189" }, show: {} });
  assert.deepEqual(plex.parseGuid("com.plexapp.agents.themoviedb://1396/1/1?lang=en"), { own: {}, show: { tmdb: "1396" } });
  for (const junk of ["plex://movie/5d77", "local://38", "com.plexapp.agents.none://abc", "tmdb://0", "imdb://none", "tvdb://", "", undefined, "imdb://xyz"]) {
    assert.deepEqual(plex.parseGuid(junk), { own: {}, show: {} }, String(junk));
  }
  assert.deepEqual(plex.parseGuid("imdb://0113277"), { own: { imdb: "tt0113277" }, show: {} });
});

test("the Guid array wins over the legacy string", () => {
  const { ids } = plex.itemIds({ guid: "com.plexapp.agents.imdb://tt1?lang=en", Guid: guids("imdb://tt2", "tmdb://3") });
  assert.deepEqual(ids, { imdb: "tt2", tmdb: "3" });
});

test("owner export: movie and episode mapping, view-state filter, show id join", async () => {
  const { fetchLan } = fakePlex(library());
  const c = collector();
  const res = await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "1" });
  assert.equal(res.error, undefined);
  const byKey = Object.fromEntries(c.records.map((r) => [r.source_item_id, r]));
  // 3 (59 999 ms), 4 (untouched), 13 (untouched) are left out.
  assert.deepEqual(Object.keys(byKey).sort(), ["1", "11", "12", "2", "21", "5", "6"]);
  assert.equal(res.sent, 7);

  assert.deepEqual(byKey["1"], {
    source_user_id: "1", kind: "movie", ids: { imdb: "tt0113277", tmdb: "949", tvdb: "1305" }, show_ids: {},
    title: "Heat", original_title: "Heat", year: 1995, duration_ms: 7020000, source_item_id: "1",
    played: true, play_count: 2, position_ms: 0, last_played_at: iso(1700000500), files: HEAT_FILES, rating: 0,
  });
  assert.equal(byKey["2"].played, false);
  assert.equal(byKey["2"].position_ms, 120000);
  assert.equal(byKey["2"].play_count, 0);
  assert.deepEqual(byKey["5"].ids, { imdb: "tt0042192" });
  // No ids at all: still sent, the core falls back on title + year.
  assert.deepEqual(byKey["6"].ids, {});
  assert.equal(byKey["6"].title, "Local Film");
  assert.equal(byKey["6"].year, 2010);
  assert.equal(byKey["6"].last_played_at, "");

  assert.deepEqual(byKey["11"], {
    source_user_id: "1", kind: "episode", ids: { imdb: "tt0959621", tmdb: "62085", tvdb: "349232" },
    show_ids: { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" }, season: 1, episode: 1,
    title: "Breaking Bad", original_title: "", year: 2008, duration_ms: 2880000, source_item_id: "11",
    played: true, play_count: 1, position_ms: 0, last_played_at: iso(1700000700), files: [], rating: 0,
  });
  // An episode id equal to the show's is dropped.
  assert.deepEqual(byKey["12"].ids, { tvdb: "349233" });
  assert.equal(byKey["12"].position_ms, 600000);
  // Legacy series agent: the show's tvdb comes from the show listing and the
  // episode's guid, never as the episode's own id.
  assert.deepEqual(byKey["21"].ids, {});
  assert.deepEqual(byKey["21"].show_ids, { tvdb: "70000" });
  assert.equal(byKey["21"].year, 1999);
  assert.equal(byKey["21"].season, 2);
  assert.equal(byKey["21"].episode, 5);
});

test("the show listing is read once per show section, before its episodes", async () => {
  const { fetchLan, calls } = fakePlex(library());
  await plex.exportHistory({ fetchLan, importBatch: async () => {}, sourceUserId: "1" });
  const shows = calls.filter((p) => p.startsWith("/library/sections/2/all?type=2"));
  const eps = calls.filter((p) => p.startsWith("/library/sections/2/all?type=4"));
  assert.equal(shows.length, 1);
  assert.ok(calls.indexOf(shows[0]) < calls.indexOf(eps[0]));
  assert.ok(!calls.some((p) => p.startsWith("/library/sections/9/")), "music sections are not read");
  assert.ok(calls.every((p) => !p.includes("/library/sections/1/all") || p.includes("includeGuids=1")));
});

test("pagination across pages, including a server that returns short pages", async () => {
  const items = [];
  for (let i = 1; i <= 451; i++) items.push(movie(i, `Film ${i}`, 2000, { viewCount: 1, Guid: guids(`tmdb://${i}`) }));
  const lib = { accounts: [], history: [], sections: [{ key: "1", type: "movie", title: "Movies", items }] };

  const full = fakePlex(lib);
  const c1 = collector();
  const r1 = await plex.exportHistory({ fetchLan: full.fetchLan, importBatch: c1.importBatch, sourceUserId: "1" });
  assert.equal(r1.sent, 451);
  const starts = full.calls.filter((p) => p.includes("type=1")).map((p) => new URL(p, "http://x").searchParams.get("X-Plex-Container-Start"));
  assert.deepEqual(starts, ["0", "200", "400"]);
  assert.ok(full.calls.every((p) => !p.includes("type=1") || p.includes("X-Plex-Container-Size=200")));

  // The server caps pages at 70: the plugin advances by what it got.
  const capped = fakePlex({ ...lib, maxPage: 70 });
  const c2 = collector();
  const r2 = await plex.exportHistory({ fetchLan: capped.fetchLan, importBatch: c2.importBatch, sourceUserId: "1" });
  assert.equal(r2.sent, 451);
  assert.equal(new Set(c2.records.map((r) => r.source_item_id)).size, 451);

  // No totalSize: the loop ends on the first empty page.
  const noTotal = fakePlex({
    ...lib,
    override(u) {
      if (!u.pathname.endsWith("/all")) return null;
      const s = Number(u.searchParams.get("X-Plex-Container-Start"));
      const slice = items.slice(s, s + 200);
      return { status: 200, truncated: false, body: Buffer.from(JSON.stringify({ MediaContainer: { size: slice.length, ...(slice.length ? { Metadata: slice } : {}) } })) };
    },
  });
  const c3 = collector();
  const r3 = await plex.exportHistory({ fetchLan: noTotal.fetchLan, importBatch: c3.importBatch, sourceUserId: "1" });
  assert.equal(r3.sent, 451);
  assert.equal(noTotal.calls.filter((p) => p.includes("/all")).length, 4);
});

test("records go out in batches of at most 500", async () => {
  const items = [];
  for (let i = 1; i <= 1201; i++) items.push(movie(i, `Film ${i}`, 2000, { viewCount: 1 }));
  const { fetchLan } = fakePlex({ accounts: [], history: [], sections: [{ key: "1", type: "movie", title: "M", items }] });
  const c = collector();
  const res = await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "1" });
  assert.equal(res.sent, 1201);
  assert.deepEqual(c.batches.map((b) => b.length), [500, 500, 201]);
});

test("another account: history rows folded per item and joined to the library ids", async () => {
  const lib = library();
  const [heat, matrix] = lib.sections[0].items;
  const [ep1, ep2] = lib.sections[1].items;
  lib.history = [
    historyRow(1, heat, 23, 1700001000),
    historyRow(2, heat, 23, 1700003000),
    historyRow(3, heat, 23, 1700002000),
    historyRow(4, ep1, 23, 1700004000),
    historyRow(5, matrix, 1, 1700005000), // the owner's: not asked
    historyRow(6, ep2, 24, 1700006000),
    { ...historyRow(7, heat, 23, 1700007000), type: "track" }, // music: ignored
  ];
  const { fetchLan, calls } = fakePlex(lib);
  const c = collector();
  const res = await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "23" });
  assert.equal(res.error, undefined);
  assert.equal(res.sent, 2);
  const byKey = Object.fromEntries(c.records.map((r) => [r.source_item_id, r]));
  assert.deepEqual(byKey["1"], {
    source_user_id: "23", kind: "movie", ids: { imdb: "tt0113277", tmdb: "949", tvdb: "1305" }, show_ids: {},
    title: "Heat", original_title: "Heat", year: 1995, duration_ms: 7020000, source_item_id: "1",
    played: true, play_count: 3, position_ms: 0, last_played_at: iso(1700003000), files: HEAT_FILES,
  });
  assert.equal(byKey["11"].kind, "episode");
  assert.deepEqual(byKey["11"].show_ids, { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" });
  assert.equal(byKey["11"].play_count, 1);
  const hist = calls.find((p) => p.startsWith("/status/sessions/history/all"));
  assert.ok(hist.includes("accountID=23") && hist.includes("sort=viewedAt:desc") && hist.includes("X-Plex-Container-Start=0"));
});

test("a history row whose item left the library keeps its titles and numbers, no ids", async () => {
  const lib = library();
  // The real server drops ratingKey and key from a row once the item is gone.
  lib.history = [
    historyRow(1, { type: "episode", title: "Gone Episode", grandparentTitle: "Breaking Bad", parentIndex: 1, index: 6 }, 23, 1700001000),
    historyRow(2, { type: "episode", title: "Gone Episode", grandparentTitle: "Breaking Bad", parentIndex: 1, index: 6 }, 23, 1700002000),
    historyRow(3, { type: "episode", title: "Pilot", grandparentTitle: "Deleted Show", parentIndex: 1, index: 1 }, 23, 1700003000),
    historyRow(4, { type: "movie", title: "Gone Film", originallyAvailableAt: "1984-06-08" }, 23, 1700004000),
  ];
  const { fetchLan } = fakePlex(lib);
  const c = collector();
  const res = await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "23" });
  assert.equal(res.sent, 3);
  const find = (t) => c.records.find((r) => r.title === t);
  const bb = find("Breaking Bad");
  const deleted = find("Deleted Show");
  const film = find("Gone Film");
  assert.deepEqual(bb, {
    source_user_id: "23", kind: "episode", ids: {}, show_ids: { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" },
    season: 1, episode: 6, title: "Breaking Bad", original_title: "", year: 2008, duration_ms: 0, source_item_id: "",
    played: true, play_count: 2, position_ms: 0, last_played_at: iso(1700002000), files: [],
  });
  assert.deepEqual(deleted.show_ids, {});
  assert.equal(deleted.title, "Deleted Show");
  assert.equal(deleted.year, 0);
  assert.equal(film.kind, "movie");
  assert.equal(film.title, "Gone Film");
  assert.equal(film.year, 1984);
  assert.deepEqual(film.ids, {});
});

test("a 401 says the token was refused, after one request: never retried", async () => {
  const unauthorized = () => ({ status: 401, truncated: false, body: Buffer.from("<html><head><title>Unauthorized</title></head></html>") });
  let plexFake = fakePlex(library({ override: unauthorized }));
  await assert.rejects(plex.listUsers(plexFake.fetchLan), /the Plex token was refused/);
  assert.equal(plexFake.calls.length, 1);
  for (const user of ["1", "23"]) {
    plexFake = fakePlex(library({ override: unauthorized }));
    const res = await plex.exportHistory({ fetchLan: plexFake.fetchLan, importBatch: async () => assert.fail("nothing to import"), sourceUserId: user });
    assert.match(res.error, /the Plex token was refused/);
    assert.equal(res.sent, 0);
    assert.equal(plexFake.calls.length, 1, `account ${user}: one request`);
  }
});

test("files: every part of every version, relative to the longest section Location", () => {
  const roots = ["/data", "/data/movies/"];
  const item = {
    Media: [
      { id: 1, Part: [
        { file: "/data/movies/Heat (1995)/Heat (1995) - pt1.mkv", size: 100 },
        { file: "/data/movies/Heat (1995)/Heat (1995) - pt2.mkv", size: 200 },
      ] },
      { id: 2, Part: [{ file: "/data/movies/Heat (1995)/Heat (1995) - 2160p.mkv", size: 9007199254740991 }] },
      { id: 3, Part: [{ file: "/data/movies/Heat (1995)/Heat (1995) - pt1.mkv", size: 100 }, { size: 5 }] },
    ],
  };
  assert.deepEqual(plex.itemFiles(item, roots).map((f) => [f.library_relative_path, f.size_bytes]), [
    ["Heat (1995)/Heat (1995) - pt1.mkv", 100],
    ["Heat (1995)/Heat (1995) - pt2.mkv", 200],
    ["Heat (1995)/Heat (1995) - 2160p.mkv", 9007199254740991],
  ]);
  assert.deepEqual(plex.itemFiles({ Media: [{ Part: [{ file: "/other/x.mkv" }] }] }, roots),
    [{ path: "/other/x.mkv", library_relative_path: "", size_bytes: 0 }]);
  assert.deepEqual(plex.itemFiles({}, roots), []);
  assert.deepEqual(plex.itemFiles({ Media: [{ Part: [{ file: "D:\\Films\\Heat.mkv", size: 1 }] }] }, ["d:\\films"]).map((f) => f.library_relative_path),
    ["Heat.mkv"]);
});

test("a failed, truncated or invalid page stops the export with an error, never as the end of the library", async () => {
  const items = [];
  for (let i = 1; i <= 450; i++) items.push(movie(i, `Film ${i}`, 2000, { viewCount: 1 }));
  const cases = [
    [{ status: 500, truncated: false, body: Buffer.from("") }, /HTTP 500 for \/library\/sections\/1\/all$/],
    [{ status: 200, truncated: true, body: Buffer.from('{"MediaContainer":{"size":200,"Metadata":[{"ratingKey"') }, /cut at the host's size limit/],
    [{ status: 200, truncated: false, body: Buffer.from('{"MediaContainer":{"size":200,"Metad') }, /not valid JSON/],
    [{ status: 200, truncated: false, body: Buffer.from("<MediaContainer size=\"0\"/>") }, /not valid JSON/],
    [{ status: 200, truncated: false, body: Buffer.from("{}") }, /no MediaContainer/],
    [{ status: 302, truncated: false, body: Buffer.from("") }, /HTTP 302/],
  ];
  for (const [bad, re] of cases) {
    const { fetchLan } = fakePlex({
      accounts: [], history: [], sections: [{ key: "1", type: "movie", title: "M", items }],
      override: (u) => (u.searchParams.get("X-Plex-Container-Start") === "200" ? bad : null),
    });
    const c = collector();
    const res = await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "1", batchSize: 50 });
    assert.match(res.error, re);
    // What was read before the failure was already handed over, nothing after.
    assert.equal(res.sent, 200);
  }
});

test("a host refusal from FetchLan is passed on in its own words", async () => {
  const fetchLan = async () => { const e = new Error("9 FAILED_PRECONDITION: no LAN destination granted"); e.details = "no LAN destination granted"; throw e; };
  const res = await plex.exportHistory({ fetchLan, importBatch: async () => {}, sourceUserId: "1" });
  assert.equal(res.sent, 0);
  assert.equal(res.error, "no LAN destination granted");
});

test("an import refusal from the host stops the export and keeps the count", async () => {
  const items = [];
  for (let i = 1; i <= 30; i++) items.push(movie(i, `Film ${i}`, 2000, { viewCount: 1 }));
  const { fetchLan } = fakePlex({ accounts: [], history: [], sections: [{ key: "1", type: "movie", title: "M", items }] });
  let n = 0;
  const importBatch = async () => { if (++n === 2) { const e = new Error("x"); e.details = "no import is running"; throw e; } };
  const res = await plex.exportHistory({ fetchLan, importBatch, sourceUserId: "1", batchSize: 10 });
  assert.equal(res.sent, 10);
  assert.equal(res.error, "no import is running");
});

test("an invalid account id is refused before any request", async () => {
  const { fetchLan, calls } = fakePlex(library());
  for (const id of ["0", "", "abc", undefined]) {
    const res = await plex.exportHistory({ fetchLan, importBatch: async () => {}, sourceUserId: id });
    assert.match(res.error, /unknown Plex account/);
  }
  assert.equal(calls.length, 0);
});

test("a library without an agent: the year is read back from the folder-style title", async () => {
  // Shape seen on a real server with agent tv.plex.agents.none: no year, no Guid.
  const items = [
    { ratingKey: "45", type: "movie", title: "Alien (1979)", guid: "tv.plex.agents.none://45", duration: 600128, viewCount: 1 },
    { ratingKey: "46", type: "movie", title: "Heat", guid: "tv.plex.agents.none://46", viewCount: 1 },
  ];
  const { fetchLan } = fakePlex({ accounts: [], history: [], sections: [{ key: "5", type: "movie", title: "NoAgent", items }] });
  const c = collector();
  await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "1" });
  assert.deepEqual(c.records.map((r) => [r.title, r.year, r.ids]), [["Alien", 1979, {}], ["Heat", 0, {}]]);
});

test("a gone episode joins its show by title only when that title names one show", async () => {
  const row = (id, showTitle) => historyRow(id, { type: "episode", title: "Gone", grandparentTitle: showTitle, parentIndex: 1, index: 6 }, 23, 1700000000 + id);
  const lib = {
    accounts: [], items: [],
    history: [row(1, "Breaking Bad"), row(2, "The Office")],
    sections: [
      { key: "2", type: "show", title: "TV", items: [], shows: [
        show(10, "Breaking Bad", 2008, { Guid: guids("tvdb://81189") }),
        show(30, "The Office", 2005, { Guid: guids("tvdb://73244") }),
      ] },
      // The same Breaking Bad without ids (unmatched library) does not blur it;
      // another "The Office" with other ids does.
      { key: "4", type: "show", title: "Legacy", items: [], shows: [
        show(39, "Breaking Bad", 0, { guid: "local://39" }),
        show(40, "The Office", 2001, { Guid: guids("tvdb://78107") }),
      ] },
    ],
  };
  const { fetchLan } = fakePlex(lib);
  const c = collector();
  await plex.exportHistory({ fetchLan, importBatch: c.importBatch, sourceUserId: "23" });
  const bb = c.records.find((r) => r.title === "Breaking Bad");
  const office = c.records.find((r) => r.title === "The Office");
  assert.deepEqual([bb.show_ids, bb.year], [{ tvdb: "81189" }, 2008]);
  assert.deepEqual([office.show_ids, office.year], [{}, 0]);
});

// --- ratings and playlists ------------------------------------------------

test("userRating folds to a like at 8 and up, a dislike at 2 and below, else none", () => {
  const cases = [[10, 1], [8, 1], [7.9, 0], [6, 0], [3, 0], [2, -1], [1, -1], [0.5, -1], [0, 0], [undefined, 0], [null, 0], ["9.0", 1]];
  for (const [v, want] of cases) assert.equal(plex.userRatingToRating(v), want, String(v));
});

test("owner export: a rated item is sent even unplayed, a middle rating alone is not", async () => {
  const lib = {
    accounts: [], history: [],
    sections: [{ key: "1", type: "movie", title: "Movies", items: [
      { ratingKey: "1", type: "movie", title: "Liked", year: 2001, userRating: 10 },
      { ratingKey: "2", type: "movie", title: "Disliked", year: 2002, userRating: 2 },
      { ratingKey: "3", type: "movie", title: "Middle", year: 2003, userRating: 6 },
      { ratingKey: "4", type: "movie", title: "Seen and liked", year: 2004, userRating: 8, viewCount: 1 },
    ] }],
  };
  const c = collector();
  const res = await plex.exportHistory({ fetchLan: fakePlex(lib).fetchLan, importBatch: c.importBatch, sourceUserId: "1" });
  assert.equal(res.error, undefined);
  assert.deepEqual(c.records.map((r) => [r.source_item_id, r.played, r.rating]), [["1", false, 1], ["2", false, -1], ["4", true, 1]]);
});

const movieItem = (i) => ({ ratingKey: String(i), type: "movie", title: `Film ${i}`, year: 2000, librarySectionID: 1 });

test("playlists: the owner's manual video playlists only, after the records, never for another account", async () => {
  const lib = {
    accounts: [], history: [],
    sections: [{ key: "1", type: "movie", title: "Movies", locations: ["/data/movies"], items: [{ ...movieItem(1), viewCount: 1 }] }],
    playlists: [
      { ratingKey: "50", title: "Mine", items: [movieItem(2), movieItem(1)] },
      { ratingKey: "51", title: "Smart", smart: true, items: [movieItem(1)] },
      { ratingKey: "52", title: "Empty", items: [] },
      { ratingKey: "53", title: "Songs", playlistType: "audio", items: [{ ratingKey: "9", type: "track", title: "T" }] },
    ],
  };
  const { fetchLan, calls } = fakePlex(lib);
  const order = [];
  const importBatch = async (records, playlists = []) => {
    if (records.length) order.push("records");
    if (playlists.length) order.push(playlists.map((p) => p.id));
  };
  const res = await plex.exportHistory({ fetchLan, importBatch, sourceUserId: "1" });
  assert.equal(res.playlists, 1);
  assert.deepEqual(order, ["records", ["50"]]);
  assert.ok(calls.some((p) => p.startsWith("/playlists?playlistType=video")));
  assert.ok(!calls.some((p) => p.startsWith("/playlists/51/")), "a smart playlist is not read");

  const other = fakePlex({ ...lib, accounts: [], history: [] });
  const r2 = await plex.exportHistory({ fetchLan: other.fetchLan, importBatch: async () => {}, sourceUserId: "7" });
  assert.equal(r2.playlists, 0);
  assert.ok(!other.calls.some((p) => p.startsWith("/playlists")), "another account's playlists are not on the server");
});

test("playlists: at most 2000 items each, 50 a call and 2000 items a call", async () => {
  const lib = {
    accounts: [], history: [],
    sections: [{ key: "1", type: "movie", title: "Movies", items: [] }],
    playlists: [
      { ratingKey: "big", title: "Big", items: Array.from({ length: 2100 }, (_, i) => movieItem(i + 1)) },
      ...Array.from({ length: 60 }, (_, i) => ({ ratingKey: `p${i}`, title: `P${i}`, items: [movieItem(i + 1)] })),
    ],
  };
  const sent = [];
  const res = await plex.exportHistory({
    fetchLan: fakePlex(lib).fetchLan,
    importBatch: async (records, playlists = []) => { if (playlists.length) sent.push(playlists); },
    sourceUserId: "1",
  });
  assert.equal(res.error, undefined);
  assert.equal(res.playlists, 61);
  assert.equal(sent[0][0].items.length, plex.MAX_PLAYLIST_ITEMS);
  for (const call of sent) {
    assert.ok(call.length <= plex.PLAYLISTS_PER_CALL);
    assert.ok(call.reduce((n, p) => n + p.items.length, 0) <= 2000);
  }
});
