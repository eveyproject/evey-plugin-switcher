// End to end over real gRPC: main.js runs as the host runs it, against a fake
// HostService on a unix socket, and answers OnEvent the way the Go host reads
// it. The payload names the source and its server type: no detection.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const { fakePlex, movie, guids } = require("./fixtures/server");

const root = path.join(__dirname, "..");
const pkgDef = protoLoader.loadSync(path.join(root, "plugin_api.proto"), { keepCase: true });
const proto = grpc.loadPackageDefinition(pkgDef).plugin.v1;

test("main.js answers history.users and history.export through the host sockets", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switcher-plex-"));
  const hostSock = path.join(dir, "host.sock");
  const pluginSock = path.join(dir, "plugin.sock");
  const plexFake = fakePlex({
    accounts: [{ id: 0, name: "" }, { id: 1, name: "Administrator" }],
    history: [],
    sections: [{ key: "1", type: "movie", title: "M", items: [
      movie(1, "Heat", 1995, { viewCount: 2, lastViewedAt: 1700000500, Guid: guids("tmdb://949") }),
      movie(2, "The Matrix", 1999, { userRating: 10, Guid: guids("tmdb://603") }),
    ] }],
    playlists: [{ ratingKey: "50", title: "Soirée", items: [
      movie(2, "The Matrix", 1999, { librarySectionID: 1, Guid: guids("tmdb://603") }),
      movie(1, "Heat", 1995, { librarySectionID: 1, Guid: guids("tmdb://949") }),
    ] }],
  });
  const seenHeaders = [];
  const fetchSources = [];
  const fetchPaths = [];
  const importSources = [];
  const imported = [];
  const playlists = [];
  const host = new grpc.Server();
  host.addService(proto.HostService.service, {
    FetchLan(call, cb) {
      seenHeaders.push(call.request.headers);
      fetchSources.push(call.request.source_id);
      fetchPaths.push(call.request.path.split("?")[0]);
      plexFake.fetchLan(call.request.path).then((r) => cb(null, { status_code: r.status, body: r.body, truncated: r.truncated, headers: {} }));
    },
    ImportWatchHistory(call, cb) {
      importSources.push(call.request.source_id);
      // Empty repeated fields are left out of the decoded message.
      imported.push(...(call.request.records || []));
      playlists.push(...(call.request.playlists || []));
      cb(null, { imported: (call.request.records || []).length });
    },
  });
  await new Promise((res, rej) => host.bindAsync(`unix://${hostSock}`, grpc.ServerCredentials.createInsecure(), (e) => (e ? rej(e) : res())));
  const child = spawn(process.execPath, [path.join(root, "main.js")], {
    env: { ...process.env, EVEY_PLUGIN_SOCK: pluginSock, EVEY_HOST_SOCK: hostSock },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => { child.kill(); host.forceShutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !fs.existsSync(pluginSock); i++) await new Promise((r) => setTimeout(r, 50));
  const client = new proto.PluginService(`unix://${pluginSock}`, grpc.credentials.createInsecure());
  const ask = (event_type, payload) => new Promise((res, rej) =>
    client.OnEvent({ event_type, payload_json: JSON.stringify(payload), occurred_at: "1999-11-20T21:15:42Z" }, (e, r) => (e ? rej(e) : res(r))));

  const users = await ask("history.users", { source_id: "src-maison", server_kind: "plex" });
  assert.equal(users.handled, true);
  assert.deepEqual(users.history_users, { users: [{ id: "1", name: "Administrator (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, all_libraries: true }], error: "" });
  assert.equal(users.result, undefined, "no deprecated Struct result in an answer");

  const exp = await ask("history.export", { source_id: "src-maison", server_kind: "plex", source_user_id: "1", source_user_name: "Administrator" });
  assert.deepEqual(exp.history_export, { sent: 2, error: "" });
  assert.equal(exp.result, undefined);
  assert.equal(imported.length, 2);
  assert.deepEqual(imported.map((r) => [r.title, r.played, r.rating]), [["Heat", true, 0], ["The Matrix", false, 1]]);
  assert.equal(playlists.length, 1);
  assert.deepEqual([playlists[0].source_user_id, playlists[0].id, playlists[0].name], ["1", "50", "Soirée"]);
  assert.deepEqual(playlists[0].items.map((r) => r.title), ["The Matrix", "Heat"]);
  assert.equal(imported[0].source_user_id, "1");
  assert.deepEqual(imported[0].ids, { tmdb: "949" });
  assert.equal(imported[0].last_played_at, new Date(1700000500 * 1000).toISOString().replace(".000Z", "Z"));
  assert.equal(seenHeaders[0].Accept, "application/json");
  assert.equal(seenHeaders[0]["X-Plex-Client-Identifier"], "evey-plugin-switcher");
  assert.ok(fetchPaths.every((p) => p !== "/identity" && p !== "/System/Info/Public"), "server_kind set: no detection");
  assert.ok(fetchSources.every((s) => s === "src-maison"), "every FetchLan names the source");
  assert.ok(importSources.length >= 2 && importSources.every((s) => s === "src-maison"), "every ImportWatchHistory names the source");

  const other = await ask("media.added", {});
  assert.equal(other.handled, false);

  const caps = await new Promise((res, rej) => client.GetCapabilities({}, (e, r) => (e ? rej(e) : res(r))));
  assert.equal(caps.api_version, "1.0.0");
  client.close();
});
