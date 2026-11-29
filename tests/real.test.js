// Pages recorded from a real Plex Media Server (1.43, unclaimed, modern
// agents matched online): the plugin must read them as they are.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const plex = require("../lib/plex");

const real = (name) => fs.readFileSync(path.join(__dirname, "fixtures", `real-${name}.json`));
const empty = Buffer.from('{"MediaContainer":{"size":0,"totalSize":0,"offset":0}}');

function server() {
  return async (p) => {
    const u = new URL(p, "http://plex.invalid");
    const start = u.searchParams.get("X-Plex-Container-Start");
    const ok = (body) => ({ status: 200, truncated: false, body });
    if (start !== null && start !== "0") return ok(empty);
    if (u.pathname === "/accounts") return ok(real("accounts"));
    if (u.pathname === "/library/sections") {
      return ok(Buffer.from(JSON.stringify({ MediaContainer: { size: 2, Directory: [
        { key: "1", type: "movie", title: "Movies", Location: [{ id: 1, path: "/data/movies" }] },
        { key: "2", type: "show", title: "TV", Location: [{ id: 2, path: "/data/tv" }] },
      ] } })));
    }
    if (u.pathname === "/library/sections/1/all") return ok(real("movies"));
    if (u.pathname === "/library/sections/2/all") return ok(real(u.searchParams.get("type") === "2" ? "shows" : "episodes"));
    if (u.pathname === "/status/sessions/history/all") return ok(real("history"));
    if (u.pathname === "/playlists") return ok(real("playlists"));
    if (u.pathname === "/playlists/50/items") return ok(real("playlist-items"));
    return { status: 404, truncated: false, body: Buffer.from("") };
  };
}

test("real /accounts of an unclaimed server", async () => {
  assert.deepEqual(await plex.listUsers(server()), [{ id: "1", name: "Administrator (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "0", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }]);
});

test("real library pages: owner state", async () => {
  const records = [];
  const res = await plex.exportHistory({ fetchLan: server(), importBatch: async (b) => { records.push(...b); }, sourceUserId: "1" });
  assert.equal(res.error, undefined);
  const byKey = Object.fromEntries(records.map((r) => [r.source_item_id, r]));
  assert.deepEqual(byKey["28"].ids, { imdb: "tt0078748", tmdb: "348", tvdb: "264" });
  assert.equal(byKey["28"].play_count, 2);
  assert.equal(byKey["2"].played, false);
  assert.equal(byKey["2"].position_ms, 120000);
  assert.deepEqual(byKey["29"].show_ids, { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" });
  assert.deepEqual([byKey["29"].title, byKey["29"].year, byKey["29"].season, byKey["29"].episode], ["Breaking Bad", 2008, 1, 4]);
  // Media[].Part[].file and size, as the server sees them, under the
  // section's Location.
  assert.deepEqual(byKey["28"].files, [{ path: "/data/movies/Alien (1979)/Alien (1979).mkv", library_relative_path: "Alien (1979)/Alien (1979).mkv", size_bytes: 64300 }]);
  assert.deepEqual(byKey["29"].files, [{
    path: "/data/tv/Breaking Bad/Season 01/Breaking Bad - S01E04.mkv",
    library_relative_path: "Breaking Bad/Season 01/Breaking Bad - S01E04.mkv",
    size_bytes: 64300,
  }]);
});

test("real history page: rows folded, the deleted episode kept by its titles", async () => {
  const fetchLan = server();
  const records = [];
  const rewrite = async (p) => {
    const r = await fetchLan(p.replace("accountID=2", "accountID=1"));
    if (!p.startsWith("/status/")) return r;
    return { ...r, body: Buffer.from(r.body.toString().replace(/"accountID":1\b/g, '"accountID":2')) };
  };
  const res = await plex.exportHistory({ fetchLan: rewrite, importBatch: async (b) => { records.push(...b); }, sourceUserId: "2" });
  assert.equal(res.sent, 3);
  const alien = records.find((r) => r.source_item_id === "28");
  assert.equal(alien.play_count, 2);
  // History rows carry no Media: the file comes from the library listing.
  assert.equal(alien.files[0].library_relative_path, "Alien (1979)/Alien (1979).mkv");
  const gone = records.find((r) => r.source_item_id === "");
  assert.deepEqual([gone.title, gone.season, gone.episode, gone.ids, gone.files], ["Breaking Bad", 1, 6, {}, []]);
  assert.deepEqual(gone.show_ids, { imdb: "tt0903747", tmdb: "1396", tvdb: "81189" });
});

test("real playlist: the owner's video playlist, in order, items matched like records", async () => {
  const calls = [];
  const res = await plex.exportHistory({
    fetchLan: server(),
    importBatch: async (records, playlists = []) => { if (playlists.length) calls.push(playlists); },
    sourceUserId: "1",
  });
  assert.equal(res.error, undefined);
  assert.equal(res.playlists, 1);
  const [[pl]] = calls;
  assert.deepEqual([pl.source_user_id, pl.id, pl.name], ["1", "50", "Soirée test"]);
  assert.deepEqual(pl.items.map((r) => [r.kind, r.title, r.season || 0, r.episode || 0]),
    [["movie", "The Matrix", 0, 0], ["episode", "Breaking Bad", 1, 1], ["episode", "Breaking Bad", 1, 2], ["movie", "Heat", 0, 0]]);
  assert.equal(pl.items[0].files[0].library_relative_path, "The Matrix (1999)/The Matrix (1999).mkv");
  assert.equal(pl.items[1].show_ids.tmdb, "1396");
  assert.ok(pl.items.every((r) => r.source_user_id === "1"));
});
