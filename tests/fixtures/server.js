// A fake Plex Media Server for the tests: answers the paths the plugin asks
// with MediaContainer documents shaped like the real server's JSON (field
// names from the official OpenAPI spec, shapes checked against a running
// server), paging like Plex does (X-Plex-Container-Start / -Size as query
// parameters, totalSize and offset in the container).

function page(items, query, extra = {}) {
  const startRaw = query.get("X-Plex-Container-Start");
  const sizeRaw = query.get("X-Plex-Container-Size");
  if (startRaw === null || sizeRaw === null) {
    return { MediaContainer: { size: items.length, ...extra, ...(items.length ? { Metadata: items } : {}) } };
  }
  const start = Number(startRaw);
  const size = Number(sizeRaw);
  const slice = items.slice(start, start + size);
  return {
    MediaContainer: {
      size: slice.length,
      totalSize: items.length,
      offset: start,
      ...extra,
      ...(slice.length ? { Metadata: slice } : {}),
    },
  };
}

// lib: { sections: [{key, type, title, locations?: [...], items: [...], shows: [...]}],
//        accounts: [...], history: [...], playlists?: [{ratingKey, title, smart?, playlistType?, items}], maxPage?: n }
function fakePlex(lib) {
  const calls = [];
  async function fetchLan(path) {
    calls.push(path);
    const u = new URL(path, "http://plex.invalid");
    const q = u.searchParams;
    if (lib.maxPage && q.has("X-Plex-Container-Size")) {
      q.set("X-Plex-Container-Size", String(Math.min(lib.maxPage, Number(q.get("X-Plex-Container-Size")))));
    }
    if (lib.override) {
      const o = lib.override(u, calls.length);
      if (o) return o;
    }
    let doc;
    if (u.pathname === "/accounts") {
      doc = { MediaContainer: { size: lib.accounts.length, identifier: "com.plexapp.system.accounts", Account: lib.accounts } };
    } else if (u.pathname === "/library/sections") {
      doc = {
        MediaContainer: {
          size: lib.sections.length,
          allowSync: false,
          title1: "Plex Library",
          Directory: lib.sections.map((s) => ({
            key: s.key, type: s.type, title: s.title, agent: s.agent || "tv.plex.agents.movie",
            Location: (s.locations || []).map((path, i) => ({ id: i + 1, path })),
          })),
        },
      };
    } else if (u.pathname === "/playlists") {
      const pls = (lib.playlists || []).filter((p) => q.get("playlistType") === null || (p.playlistType || "video") === q.get("playlistType"));
      doc = { MediaContainer: { size: pls.length, ...(pls.length ? { Metadata: pls.map(({ items, ...p }) => ({ type: "playlist", playlistType: "video", smart: false, ...p, leafCount: items.length })) } : {}) } };
    } else if (/^\/playlists\/[^/]+\/items$/.test(u.pathname)) {
      const id = u.pathname.split("/")[2];
      const pl = (lib.playlists || []).find((p) => String(p.ratingKey) === id);
      if (!pl) return { status: 404, body: Buffer.from("<html>404 Not Found</html>"), truncated: false };
      let items = pl.items;
      if (q.get("includeGuids") !== "1") items = items.map(({ Guid, ...rest }) => rest);
      doc = page(items, q, { ratingKey: Number(id), title: pl.title });
    } else if (u.pathname === "/status/sessions/history/all") {
      const acc = q.get("accountID");
      const rows = lib.history
        .filter((r) => acc === null || String(r.accountID) === acc)
        .sort((a, b) => b.viewedAt - a.viewedAt);
      doc = page(rows, q);
    } else {
      const m = /^\/library\/sections\/([^/]+)\/all$/.exec(u.pathname);
      const s = m && lib.sections.find((x) => x.key === m[1]);
      if (!s) return { status: 404, body: Buffer.from("<html>404 Not Found</html>"), truncated: false };
      const type = q.get("type");
      let items;
      if (s.type === "movie" && type === "1") items = s.items;
      else if (s.type === "show" && type === "2") items = s.shows;
      else if (s.type === "show" && type === "4") items = s.items;
      else items = [];
      if (q.get("includeGuids") !== "1") items = items.map(({ Guid, ...rest }) => rest);
      doc = page(items, q, { librarySectionID: Number(s.key), viewGroup: s.type });
    }
    return { status: 200, body: Buffer.from(JSON.stringify(doc)), truncated: false };
  }
  return { fetchLan, calls };
}

const guids = (...ids) => ids.map((id) => ({ id }));

function movie(ratingKey, title, year, extra = {}) {
  return {
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}`,
    guid: `plex://movie/${ratingKey}abc`,
    type: "movie",
    title,
    year,
    duration: 7020000,
    addedAt: 1700000000,
    ...extra,
  };
}

function show(ratingKey, title, year, extra = {}) {
  return {
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}/children`,
    guid: `plex://show/${ratingKey}abc`,
    type: "show",
    title,
    year,
    index: 1,
    leafCount: 10,
    ...extra,
  };
}

function episode(ratingKey, showKey, showTitle, season, number, extra = {}) {
  return {
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}`,
    parentRatingKey: String(Number(showKey) + 1),
    grandparentRatingKey: String(showKey),
    guid: `plex://episode/${ratingKey}abc`,
    type: "episode",
    title: `Episode ${number}`,
    grandparentTitle: showTitle,
    parentIndex: season,
    index: number,
    year: 2008,
    duration: 2880000,
    ...extra,
  };
}

function historyRow(id, item, accountID, viewedAt) {
  const row = {
    historyKey: `/status/sessions/history/${id}`,
    title: item.title,
    type: item.type,
    viewedAt,
    accountID,
    deviceID: 2,
    librarySectionID: "1",
  };
  if (item.ratingKey !== undefined) {
    row.key = `/library/metadata/${item.ratingKey}`;
    row.ratingKey = String(item.ratingKey);
  }
  if (item.originallyAvailableAt) row.originallyAvailableAt = item.originallyAvailableAt;
  if (item.type === "episode") {
    row.grandparentTitle = item.grandparentTitle;
    row.parentIndex = item.parentIndex;
    row.index = item.index;
  }
  return row;
}

module.exports = { fakePlex, guids, movie, show, episode, historyRow };
