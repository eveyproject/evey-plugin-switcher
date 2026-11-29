// One plugin, several sources: lib/events.js picks the Jellyfin or the Plex
// strategy per source (server_kind first, else what the server answers,
// cached per source_id) and names the source on every host call.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { answer, handleEvent, MSG_UNKNOWN_SERVER } = require("../lib/events");
const { fakePlex, movie, guids } = require("./fixtures/server");

const json = (v) => ({ status: 200, body: Buffer.from(JSON.stringify(v)), truncated: false });
const notFound = () => ({ status: 404, body: Buffer.from(""), truncated: false });

// A tiny Jellyfin: one user who played one film.
function jellyfinServer() {
  return async (p) => {
    const [pathname, q = ""] = p.split("?");
    const params = new URLSearchParams(q);
    if (pathname === "/System/Info/Public") return json({ ProductName: "Jellyfin Server", Version: "10.11.0" });
    if (pathname === "/Users") return json([{ Name: "alice", Id: "u1", Policy: {}, Configuration: {} }]);
    if (pathname === "/Library/VirtualFolders") return json([]);
    if (pathname === "/Users/u1/Items") return json({ Items: [], TotalRecordCount: 0 });
    if (pathname === "/Items") {
      const list = params.get("isPlayed") === "true"
        ? [{ Name: "Heat", Id: "e1", Type: "Movie", ProductionYear: 1995, ProviderIds: { Tmdb: "949" }, UserData: { Played: true, PlayCount: 1 } }]
        : [];
      return json({ Items: list, TotalRecordCount: list.length });
    }
    return notFound();
  };
}

// A tiny Plex: the owner played one film. /identity answers JSON like a
// real server asked with Accept: application/json.
function plexServer() {
  const { fetchLan } = fakePlex({
    accounts: [{ id: 1, name: "Administrator" }],
    history: [],
    sections: [{ key: "1", type: "movie", title: "M", items: [movie(1, "Heat", 1995, { viewCount: 1, Guid: guids("tmdb://949") })] }],
    override: (u) => (u.pathname === "/identity"
      ? json({ MediaContainer: { size: 0, claimed: false, machineIdentifier: "0123abcd", version: "1.43.0" } })
      : null),
  });
  return fetchLan;
}

// The host side: each source id is one server; every call is recorded with
// the source it named and the headers it sent.
function host(servers) {
  const fetches = [];
  const imports = [];
  return {
    fetches,
    imports,
    cache: new Map(),
    logs: [],
    ctx() {
      return {
        cache: this.cache,
        log: (m) => this.logs.push(m),
        fetchLan: async (req) => {
          fetches.push({ source: req.source_id, path: req.path.split("?")[0], headers: req.headers });
          const s = servers[req.source_id];
          if (!s) {
            const err = new Error("9 FAILED_PRECONDITION: no such source");
            err.code = 9;
            err.details = "no such source";
            throw err;
          }
          return s(req.path);
        },
        importBatch: async (req) => {
          imports.push({ source: req.source_id, records: req.records.length, playlists: req.playlists.length });
          return { imported: req.records.length };
        },
      };
    },
  };
}

const ask = (h, event_type, payload) => answer({ event_type, payload_json: JSON.stringify(payload) }, h.ctx());

test("server_kind wins: no probe, the named strategy even on a server that would detect as the other", async () => {
  const h = host({ "src-a": jellyfinServer() });
  const res = await ask(h, "history.users", { source_id: "src-a", server_kind: "plex" });
  // Plex's /accounts on a Jellyfin: the Plex strategy's own error, no detection.
  assert.equal(res.history_users.users.length, 0);
  assert.match(res.history_users.error, /Plex answered HTTP 404 for \/accounts/);
  assert.deepEqual(h.fetches.map((f) => f.path), ["/accounts"]);
  assert.equal(h.fetches[0].headers["X-Plex-Client-Identifier"], "evey-plugin-switcher");

  const h2 = host({ "src-a": jellyfinServer() });
  const ok = await ask(h2, "history.users", { source_id: "src-a", server_kind: "Jellyfin" });
  assert.deepEqual(ok.history_users.users.map((u) => u.name), ["alice"]);
  assert.ok(!h2.fetches.some((f) => f.path === "/System/Info/Public"));
  assert.equal(h2.fetches[0].headers["X-Plex-Client-Identifier"], undefined);
});

test("detection otherwise: Jellyfin by /System/Info/Public, Plex by /identity", async () => {
  const h = host({ "src-j": jellyfinServer(), "src-p": plexServer() });
  const j = await ask(h, "history.users", { source_id: "src-j" });
  assert.deepEqual(j.history_users, { users: [{
    id: "u1", name: "alice", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "",
    has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [],
  }], error: "" });
  const p = await ask(h, "history.users", { source_id: "src-p" });
  assert.deepEqual(p.history_users.users.map((u) => [u.id, u.name]), [["1", "Administrator (owner)"]]);
  // Jellyfin is asked first; a Plex server answers 404 there, then /identity.
  assert.deepEqual(h.fetches.filter((f) => f.source === "src-p").slice(0, 2).map((f) => f.path), ["/System/Info/Public", "/identity"]);
  assert.equal(h.cache.get("src-j").KIND, "jellyfin");
  assert.equal(h.cache.get("src-p").KIND, "plex");
});

test("detection is cached per source for the plugin's lifetime, two sources side by side", async () => {
  const h = host({ "src-j": jellyfinServer(), "src-p": plexServer() });
  for (let i = 0; i < 3; i++) {
    assert.equal((await ask(h, "history.users", { source_id: "src-j" })).history_users.error, "");
    assert.equal((await ask(h, "history.users", { source_id: "src-p" })).history_users.error, "");
  }
  const probes = (src, path) => h.fetches.filter((f) => f.source === src && f.path === path).length;
  assert.equal(probes("src-j", "/System/Info/Public"), 1);
  assert.equal(probes("src-j", "/identity"), 0);
  assert.equal(probes("src-p", "/System/Info/Public"), 1);
  assert.equal(probes("src-p", "/identity"), 1);

  // The export of each source goes to its own strategy and names its source.
  const ej = await ask(h, "history.export", { source_id: "src-j", source_user_id: "u1" });
  const ep = await ask(h, "history.export", { source_id: "src-p", source_user_id: "1" });
  assert.deepEqual(ej.history_export, { sent: 1, error: "" });
  assert.deepEqual(ep.history_export, { sent: 1, error: "" });
  assert.deepEqual(h.imports, [{ source: "src-j", records: 1, playlists: 0 }, { source: "src-p", records: 1, playlists: 0 }]);
  assert.equal(probes("src-j", "/System/Info/Public"), 1);
  assert.equal(probes("src-p", "/identity"), 1);
});

test("an unknown server is a clear error in the users and the export answer", async () => {
  const other = async () => ({ status: 200, body: Buffer.from("<html>router</html>"), truncated: false });
  const h = host({ "src-x": other });
  const users = await ask(h, "history.users", { source_id: "src-x" });
  assert.deepEqual(users, { handled: true, history_users: { users: [], error: MSG_UNKNOWN_SERVER } });
  const exp = await ask(h, "history.export", { source_id: "src-x", source_user_id: "1" });
  assert.deepEqual(exp, { handled: true, history_export: { sent: 0, error: MSG_UNKNOWN_SERVER } });
  assert.equal(h.imports.length, 0);
  // Never cached: the next event asks again.
  assert.equal(h.cache.has("src-x"), false);
  assert.equal(h.fetches.filter((f) => f.path === "/identity").length, 2);

  // A Plex-looking answer without its machineIdentifier is not Plex either.
  const h2 = host({ "src-y": async (p) => (p === "/identity" ? json({ MediaContainer: { size: 0 } }) : notFound()) });
  assert.equal((await ask(h2, "history.users", { source_id: "src-y" })).history_users.error, MSG_UNKNOWN_SERVER);
});

test("a server type this plugin does not read is refused before any request", async () => {
  const h = host({ "src-a": jellyfinServer() });
  const res = await ask(h, "history.users", { source_id: "src-a", server_kind: "emby" });
  assert.equal(res.history_users.error, 'server type "emby" is not one this plugin reads (jellyfin or plex)');
  assert.equal(h.fetches.length, 0);
});

test("a FetchLan refusal during detection keeps the host's words", async () => {
  const h = host({});
  const res = await ask(h, "history.users", { source_id: "src-gone" });
  assert.equal(res.history_users.error, "no such source");
  assert.equal(h.fetches.length, 1, "no second probe after a host refusal");
});

test("a failed answer drops the source's detection: the next event detects again", async () => {
  let jellyfinUp = true;
  const j = jellyfinServer();
  const flaky = async (p) => (p.startsWith("/Users") && !jellyfinUp ? { status: 500, body: Buffer.from(""), truncated: false } : j(p));
  const h = host({ "src-j": flaky });
  assert.equal((await ask(h, "history.users", { source_id: "src-j" })).history_users.error, "");
  jellyfinUp = false;
  assert.match((await ask(h, "history.users", { source_id: "src-j" })).history_users.error, /HTTP 500/);
  assert.equal(h.cache.has("src-j"), false);
  jellyfinUp = true;
  assert.equal((await ask(h, "history.users", { source_id: "src-j" })).history_users.error, "");
  assert.equal(h.fetches.filter((f) => f.path === "/System/Info/Public").length, 2);
});

test("every FetchLan and ImportWatchHistory call carries the payload's source_id, probes included", async () => {
  const h = host({ "src-j": jellyfinServer(), "src-p": plexServer() });
  await ask(h, "history.users", { source_id: "src-j" });
  await ask(h, "history.export", { source_id: "src-j", source_user_id: "u1" });
  await ask(h, "history.users", { source_id: "src-p" });
  await ask(h, "history.export", { source_id: "src-p", source_user_id: "1" });
  assert.ok(h.fetches.length > 6);
  for (const f of h.fetches) assert.ok(f.source === "src-j" || f.source === "src-p");
  assert.ok(h.fetches.filter((f) => f.source === "src-j").every((f) => !f.path.startsWith("/library")));
  assert.ok(h.fetches.filter((f) => f.source === "src-p").every((f) => !f.path.startsWith("/Users")));
  assert.deepEqual(h.imports.map((i) => i.source), ["src-j", "src-p"]);
});

test("a payload without source_id is passed on empty, for a plugin with one source", async () => {
  const seen = [];
  const s = jellyfinServer();
  const ctx = {
    cache: new Map(),
    fetchLan: async (req) => { seen.push(req.source_id); return s(req.path); },
    importBatch: async (req) => { seen.push(req.source_id); return {}; },
  };
  const out = await handleEvent("history.export", { source_user_id: "u1" }, ctx);
  assert.deepEqual(out, { sent: 1 });
  assert.ok(seen.length > 0 && seen.every((x) => x === ""));
});

test("an export without a user is refused before any request, detection included", async () => {
  const h = host({ "src-j": jellyfinServer() });
  assert.deepEqual(await ask(h, "history.export", { source_id: "src-j" }),
    { handled: true, history_export: { sent: 0, error: "no source_user_id in the request" } });
  assert.equal(h.fetches.length, 0);
});
