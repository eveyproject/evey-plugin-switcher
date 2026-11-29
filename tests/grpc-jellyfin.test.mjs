// End to end over real gRPC: main.js runs as the host runs it, against a fake
// HostService on a unix socket, and answers OnEvent the way the Go host reads
// it (payload_json in, typed results out). The payload names a source but no
// server type: the plugin asks the server what it is, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const proto = grpc.loadPackageDefinition(protoLoader.loadSync(path.join(root, "plugin_api.proto"), { keepCase: true })).plugin.v1;

const USER = "022bc6a92c794741b01203eb744138d1";
const FILE = "/media/movies/Heat (1995)/Heat (1995).mkv";
const heat = {
  Name: "Heat", Id: "e1", Type: "Movie", ProductionYear: 1995, RunTimeTicks: 102000000000,
  ProviderIds: { Tmdb: "949" }, Path: FILE,
  MediaSources: [{ Protocol: "File", Path: FILE, Size: 295965 }],
  UserData: { Played: true, PlayCount: 2, LastPlayedDate: "1999-11-20T21:15:42.1234567Z" },
};

// Unplayed, but a favorite the user liked.
const matrix = {
  Name: "The Matrix", Id: "e2", Type: "Movie", ProductionYear: 1999, ProviderIds: { Tmdb: "603" },
  UserData: { Played: false, PlayCount: 0, IsFavorite: true, Likes: true, Rating: 10 },
};

function fakeJellyfin(p) {
  const [pathname, q = ""] = p.split("?");
  const params = new URLSearchParams(q);
  const json = (v) => ({ status: 200, body: Buffer.from(JSON.stringify(v)), truncated: false });
  if (pathname === "/System/Info/Public") return json({ ProductName: "Jellyfin Server", Version: "10.11.0", Id: "abc" });
  if (pathname === "/Users") return json([{
    Name: "alice", Id: USER, PrimaryImageTag: "t",
    Policy: { MaxParentalRating: 13, BlockedTags: ["horror"], EnableAllFolders: false, EnabledFolders: ["f137"] },
    Configuration: { AudioLanguagePreference: "fre", SubtitleLanguagePreference: "", SubtitleMode: "Always" },
  }]);
  if (pathname === `/Users/${USER}/Images/Primary`) return { status: 200, body: Buffer.from("PIC"), truncated: false };
  if (pathname === "/Library/VirtualFolders") return json([{ Name: "Movies", ItemId: "f137", Locations: ["/media/movies"] }]);
  if (pathname === `/Users/${USER}/Items`) return json({ Items: [{ Id: "pl1", Name: "Soirée", Type: "Playlist", MediaType: "Video" }], TotalRecordCount: 1 });
  if (pathname === `/Users/${USER}/Items/pl1`) return json({ Id: "pl1", CanDelete: true });
  if (pathname === "/Playlists/pl1/Items") return json({ Items: [matrix, heat], TotalRecordCount: 2 });
  if (pathname === "/Items") {
    const list = params.get("isPlayed") === "true" ? [heat] : params.get("filters") === "IsFavorite" ? [matrix] : [];
    return json({ Items: list, TotalRecordCount: list.length, StartIndex: 0 });
  }
  return { status: 404, body: Buffer.from(""), truncated: false };
}

test("main.js answers with typed results through the host sockets", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switcher-jellyfin-"));
  const hostSock = path.join(dir, "host.sock");
  const pluginSock = path.join(dir, "plugin.sock");
  const imported = [];
  const playlists = [];
  const fetchSources = [];
  const fetchPaths = [];
  const importSources = [];
  const host = new grpc.Server();
  host.addService(proto.HostService.service, {
    FetchLan(call, cb) {
      fetchSources.push(call.request.source_id);
      fetchPaths.push(call.request.path.split("?")[0]);
      const r = fakeJellyfin(call.request.path);
      cb(null, { status_code: r.status, body: r.body, truncated: r.truncated, headers: {} });
    },
    ImportWatchHistory(call, cb) {
      importSources.push(call.request.source_id);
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
  const call = (method, req) => new Promise((res, rej) => client[method](req, (e, r) => (e ? rej(e) : res(r))));
  const ask = (event_type, payload) => call("OnEvent", { event_type, payload_json: JSON.stringify(payload) });

  assert.equal((await call("GetCapabilities", {})).api_version, "1.0.0");

  const users = await ask("history.users", { source_id: "src-salon" });
  assert.deepEqual(users.history_users, {
    users: [{
      id: USER, name: "alice", avatar_base64: Buffer.from("PIC").toString("base64"),
      audio_language: "fre", subtitle_language: "", subtitle_mode: "Always",
      has_parental_limit: true, parental_max_age: 13, blocked_tags: ["horror"],
      all_libraries: false, libraries: [{ name: "Movies", paths: ["/media/movies"] }],
    }],
    error: "",
  });
  assert.equal(users.result, undefined, "no deprecated Struct result in an answer");

  const exp = await ask("history.export", { source_id: "src-salon", source_user_id: USER });
  assert.deepEqual(exp.history_export, { sent: 2, error: "" });
  assert.equal(imported.length, 2);
  assert.deepEqual(imported.map((r) => [r.title, r.played, r.favorite, r.rating]), [["Heat", true, false, 0], ["The Matrix", false, true, 1]]);
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].name, "Soirée");
  assert.equal(playlists[0].source_user_id, USER);
  assert.deepEqual(playlists[0].items.map((r) => r.title), ["The Matrix", "Heat"]);
  assert.equal(imported[0].last_played_at, "1999-11-20T21:15:42.1234567Z");
  assert.equal(imported[0].duration_ms, 10200000);
  assert.deepEqual(imported[0].files, [{ path: FILE, library_relative_path: "Heat (1995)/Heat (1995).mkv", size_bytes: 295965 }]);

  // Detected once for the source, then every call names it.
  assert.equal(fetchPaths.filter((p) => p === "/System/Info/Public").length, 1);
  assert.equal(fetchPaths.filter((p) => p === "/identity").length, 0);
  assert.ok(fetchSources.length > 3);
  assert.ok(fetchSources.every((s) => s === "src-salon"), "every FetchLan names the source");
  assert.ok(importSources.length >= 2);
  assert.ok(importSources.every((s) => s === "src-salon"), "every ImportWatchHistory names the source");

  assert.equal((await ask("media.added", {})).handled, false);
  client.close();
});
