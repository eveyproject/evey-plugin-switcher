const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const protoLoader = require("@grpc/proto-loader");
const { readPayload, toResponse, fromStruct } = require("../lib/events");
const { handleEvent, answer } = require("./legacy").forKind("plex");
const { fakePlex, movie, episode } = require("./fixtures/server");

const pkgDef = protoLoader.loadSync(path.join(__dirname, "..", "plugin_api.proto"), { keepCase: true });

test("the request is read from payload_json, the Struct only when it is empty", () => {
  const old = { fields: { source_user_id: { stringValue: "old" } } };
  assert.deepEqual(readPayload({ payload_json: '{"source_user_id":"23"}', payload: old }), { source_user_id: "23" });
  assert.deepEqual(readPayload({ payload_json: "", payload: old }), { source_user_id: "old" });
  assert.deepEqual(readPayload({ payload: { fields: { source_user_id: { string_value: "23" }, n: { numberValue: 2 } } } }), { source_user_id: "23", n: 2 });
  assert.deepEqual(readPayload({}), {});
  for (const bad of ["[]", "null", "\"x\"", "{"]) assert.throws(() => readPayload({ payload_json: bad }), /payload_json is not a JSON object/);
  assert.deepEqual(fromStruct(null), {});
});

test("typed answers survive the real proto encoding, with no Struct", () => {
  const onEvent = pkgDef["plugin.v1.PluginService"].OnEvent;
  const users = onEvent.responseDeserialize(onEvent.responseSerialize(toResponse("history.users", { users: [{ id: "1", name: "Alice (owner)" }] })));
  assert.deepEqual(users.history_users, { users: [{ id: "1", name: "Alice (owner)" }], error: "" });
  assert.equal(users.result, undefined);
  const exp = onEvent.responseDeserialize(onEvent.responseSerialize(toResponse("history.export", { sent: 1201, error: "x" })));
  assert.deepEqual(exp.history_export, { sent: 1201, error: "x" });
  const req = onEvent.requestDeserialize(onEvent.requestSerialize({ event_type: "history.export", payload_json: '{"source_user_id":"23"}' }));
  assert.deepEqual(readPayload(req), { source_user_id: "23" });
});

test("a watch record serializes as ImportWatchHistory expects", () => {
  const imp = pkgDef["plugin.v1.HostService"].ImportWatchHistory;
  const rec = {
    source_user_id: "1", kind: "episode", ids: { tvdb: "349232" }, show_ids: { tvdb: "81189" }, season: 1, episode: 1,
    title: "Breaking Bad", original_title: "", year: 2008, duration_ms: 2880000, source_item_id: "11",
    played: true, play_count: 2, position_ms: 0, last_played_at: "1999-11-20T21:15:42Z",
    files: [{ path: "/data/tv/Breaking Bad/Season 01/Breaking Bad - S01E01.mkv", library_relative_path: "Breaking Bad/Season 01/Breaking Bad - S01E01.mkv", size_bytes: 70664 }],
  };
  const back = imp.requestDeserialize(imp.requestSerialize({ records: [rec] })).records[0];
  assert.equal(back.kind, "episode");
  assert.deepEqual(back.show_ids, { tvdb: "81189" });
  assert.equal(back.last_played_at, "1999-11-20T21:15:42Z");
  assert.equal(back.play_count, 2);
  assert.equal(back.duration_ms, 2880000);
  assert.deepEqual(back.files, rec.files);
});

test("handleEvent: users, export answer shapes, unknown events", async () => {
  const lib = {
    accounts: [{ id: 0, name: "" }, { id: 1, name: "Alice" }],
    history: [],
    sections: [
      { key: "1", type: "movie", title: "M", items: [movie(1, "Heat", 1995, { viewCount: 1 })] },
      { key: "2", type: "show", title: "TV", shows: [], items: [
        episode(5, 3, "Daily Show", 2020, 0, { viewCount: 1 }),
        episode(6, 3, "Daily Show", 1, 2, { viewCount: 1 }),
      ] },
    ],
  };
  const { fetchLan } = fakePlex(lib);
  const got = [];
  const ctx = { fetchLan, importBatch: async (r) => { got.push(...r); } };
  assert.deepEqual(await handleEvent("history.users", {}, ctx), { users: [{ id: "1", name: "Alice (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }] });
  assert.deepEqual(await handleEvent("history.export", { source_user_id: "1" }, ctx), {
    sent: 2, skipped: 1, warning: "1 episodes had no episode number and no ids and were not sent",
  });
  assert.equal(got.length, 2);
  assert.deepEqual(await handleEvent("history.export", {}, ctx), { sent: 0, error: "no source_user_id in the request" });
  assert.equal(await handleEvent("media.added", {}, ctx), null);
  const failing = { fetchLan: async () => ({ status: 401, body: Buffer.from(""), truncated: false }), importBatch: async () => {} };
  assert.match((await handleEvent("history.users", {}, failing)).error, /token was refused/);
  const exp = await handleEvent("history.export", { source_user_id: "1" }, failing);
  assert.equal(exp.sent, 0);
  assert.match(exp.error, /token was refused/);
});

test("answer: typed results, the error kept, the skipped episodes logged", async () => {
  const lib = {
    accounts: [{ id: 1, name: "Alice" }],
    history: [],
    sections: [{ key: "2", type: "show", title: "TV", shows: [], items: [episode(6, 3, "Daily Show", 1, 0, { viewCount: 1 })] }],
  };
  const { fetchLan } = fakePlex(lib);
  const logs = [];
  const ctx = { fetchLan, importBatch: async () => {}, log: (m) => logs.push(m) };
  assert.deepEqual(await answer({ event_type: "history.users", payload_json: "{}" }, ctx),
    { handled: true, history_users: { users: [{ id: "1", name: "Alice (owner)", avatar_base64: "", audio_language: "", subtitle_language: "", subtitle_mode: "", has_parental_limit: false, parental_max_age: 0, blocked_tags: [], all_libraries: true, libraries: [] }], error: "" } });
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: '{"source_user_id":"1"}' }, ctx),
    { handled: true, history_export: { sent: 0, error: "" } });
  assert.match(logs.join("\n"), /1 episodes had no episode number/);
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: "{}" }, ctx),
    { handled: true, history_export: { sent: 0, error: "no source_user_id in the request" } });
  assert.deepEqual(await answer({ event_type: "history.export", payload_json: "[1]" }, ctx),
    { handled: true, history_export: { sent: 0, error: "payload_json is not a JSON object" } });
  assert.deepEqual(await answer({ event_type: "media.added", payload_json: "{}" }, ctx), { handled: false });
  let n = 0;
  const refused = { fetchLan: async () => { n++; return { status: 401, body: Buffer.from(""), truncated: false }; }, importBatch: async () => {} };
  const users = await answer({ event_type: "history.users", payload_json: "{}" }, refused);
  assert.equal(users.history_users.users.length, 0);
  assert.match(users.history_users.error, /token was refused/);
  assert.equal(n, 1);
});
