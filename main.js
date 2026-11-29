// Switcher - backend.
//
// Wires the host: OnEvent answers "history.users" and "history.export" with
// their typed results, for the source (one granted Jellyfin or Plex server)
// the payload names. Every request to that server goes through
// HostService.FetchLan with its source_id (the host knows the server's
// address and adds its key, the plugin never sees either) and the records and
// playlists go back through HostService.ImportWatchHistory with the same
// source_id. The logic itself lives in lib/, free of gRPC.

const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const path = require("path");
const { answer } = require("./lib/events");

const PROTO_PATH = path.join(__dirname, "plugin_api.proto");
const pkgDef = protoLoader.loadSync(PROTO_PATH, { keepCase: true });
const proto = grpc.loadPackageDefinition(pkgDef).plugin.v1;

const HOST_SOCK = process.env.EVEY_HOST_SOCK || "/tmp/evey/plugins/evey-host.sock";
// The host answers FetchLan with up to 8 MiB of body: grpc-js refuses any
// message over 4 MiB unless told otherwise.
const host = new proto.HostService(`unix://${HOST_SOCK}`, grpc.credentials.createInsecure(), {
  'grpc.max_receive_message_length': 10 * 1024 * 1024,
});

const PLUGIN_SOCK = process.env.EVEY_PLUGIN_SOCK;
if (!PLUGIN_SOCK) {
  console.error("EVEY_PLUGIN_SOCK not set");
  process.exit(1);
}

// A little over the host's own 20 s limit, so the host's answer wins.
const FETCH_DEADLINE_MS = 30_000;
const IMPORT_DEADLINE_MS = 120_000;

function deadline(ms) {
  return { deadline: new Date(Date.now() + ms) };
}

// A rejection keeps the gRPC error as is: its code tells a host refusal
// (FailedPrecondition) apart and its details are the host's own words.
function fetchLan({ path: p, source_id, headers }) {
  return new Promise((resolve, reject) => {
    host.FetchLan({ path: p, method: "GET", headers: headers || {}, source_id: source_id || "" },
      deadline(FETCH_DEADLINE_MS), (err, res) => {
        if (err) return reject(err);
        resolve({ status: Number(res.status_code), body: res.body, truncated: !!res.truncated });
      });
  });
}

function importBatch({ records, playlists, source_id }) {
  return new Promise((resolve, reject) => {
    host.ImportWatchHistory({ records: records || [], playlists: playlists || [], source_id: source_id || "" },
      deadline(IMPORT_DEADLINE_MS), (err, res) => {
        if (err) return reject(err);
        resolve(res);
      });
  });
}

function log(msg) {
  console.error(`switcher: ${msg}`);
}

// source_id -> strategy detected on that server, kept while the plugin runs.
const cache = new Map();

const server = new grpc.Server();
server.addService(proto.PluginService.service, {
  Initialize(_call, cb) { cb(null, { success: true }); },
  Shutdown(_call, cb) { cb(null, {}); setTimeout(() => process.exit(0), 200); },
  OnEvent(call, cb) {
    answer(call.request, { fetchLan, importBatch, log, cache }).then((res) => cb(null, res));
  },
  HealthCheck(_call, cb) { cb(null, { healthy: true, status: "ok" }); },
  GetCapabilities(_call, cb) {
    cb(null, {
      api_version: "1.0.0",
      capabilities: [{
        name: "history.import",
        description: "Watch history of a Jellyfin or Plex server",
        event_types: ["history.users", "history.export"],
      }],
    });
  },
});

server.bindAsync(`unix://${PLUGIN_SOCK}`, grpc.ServerCredentials.createInsecure(), (err) => {
  if (err) { console.error("bind failed:", err); process.exit(1); }
  console.error(`switcher listening on ${PLUGIN_SOCK}`);
});
