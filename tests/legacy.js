// The ported suites of the two former single-server plugins drive one
// strategy through lib/events.js the way they always did: fetchLan(path) and
// importBatch(records, playlists), with the payload naming the server type.
// The dispatch itself (server_kind, detection, source_id) has its own suite.

const events = require("../lib/events");

function adapt(ctx) {
  const out = { ...ctx };
  if (ctx && ctx.fetchLan) out.fetchLan = (req) => ctx.fetchLan(req.path);
  if (ctx && ctx.importBatch) out.importBatch = (req) => ctx.importBatch(req.records, req.playlists);
  return out;
}

// payload_json gets server_kind when it is a JSON object; anything else is
// passed as is, so the refusals of a bad payload stay what they were.
function withKind(request, kind) {
  if (!request || typeof request.payload_json !== "string") return request;
  let v;
  try {
    v = JSON.parse(request.payload_json.trim() || "{}");
  } catch {
    return request;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return request;
  return { ...request, payload_json: JSON.stringify({ server_kind: kind, ...v }) };
}

function forKind(kind) {
  return {
    handleEvent: (type, payload, ctx) => events.handleEvent(type, { server_kind: kind, ...(payload || {}) }, adapt(ctx || {})),
    answer: (request, ctx) => events.answer(withKind(request, kind), adapt(ctx || {})),
  };
}

module.exports = { forKind };
