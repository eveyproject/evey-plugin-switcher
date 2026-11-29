# 🔀 Switcher

**Moving to Evey from Jellyfin or Plex? Bring your history along: the films and episodes each person has seen, where they stopped, how many times and when, and the rest each server knows (favorites, likes, playlists, pictures, language settings, parental limits, library access).**

One plugin for both servers, and for several of them at once: grant it "Jellyfin du salon" and "Plex maison" side by side, and import each one on its own.

## What it does

- ✅ **Seen stays seen.** Every film and episode the source counts as played is marked as watched in Evey, with its play count and the date it was last played.
- ⏯️ **Resume where you stopped.** A film or an episode left halfway picks up at the same minute (every Jellyfin user, the Plex server owner).
- ⭐ **Favorites, likes and playlists**, as far as each server keeps them (see the tables below).
- 👥 **One person at a time, to the right profile.** Evey lists the users of a server; you choose which Evey profile each one goes to. A user you leave out is not imported.
- 🖥️ **Several servers.** Each granted server is a *source* with its own address, key, label and server type. Its users, mapping, preview and report are its own: importing one source never touches another.
- 🎯 **Matched by file first.** Each record carries the item's files (path inside its library on the source, size): Evey looks for the same file in its own libraries, then for the TMDB, IMDb and TheTVDB ids, then for the title and year.
- 🔁 **Safe to run again.** A second import changes nothing that is already there: a date never goes back, a count never goes down, nothing watched becomes unwatched.
- 🔒 **Never sees your keys.** The plugin only knows *paths* on the servers you granted. Evey adds each address and key itself.

## Install

1. In Evey, open **Admin > Plugins** and click **Install Plugin**.
2. Choose **From URL** and paste `https://github.com/eveyproject/evey-plugin-switcher`.
3. The preview says it is **Signed by Evey project** and asks for two permissions: *servers on your network* and *import watch history*. Click **Install**.

> Needs Evey **0.1.18** or later: the first Evey release with several sources per plugin and the per-source history import. That number is to be confirmed at release (see [Release notes](#release-notes)).

## Using it

1. **Get a key from each server.**
   - Jellyfin: Dashboard > API Keys > **+**, name it `Evey`.
   - Plex: the server owner's token, the `X-Plex-Token=` part of the address Plex shows in *Get Info > View XML*.
2. **Add the server** on the plugin's page (**Admin > Plugins**, then **Open the plugin page**, or its entry in the sidebar): **Add a server**, give it a label ("Jellyfin du salon"), its address (`http://192.168.1.20:8096`, `http://192.168.1.21:32400`, or a container name when it runs next to Evey in Docker), a server type, and the key.
   - **Jellyfin** picks the *Jellyfin (Authorization header)* preset: Evey sends the key as `Authorization: MediaBrowser Token="<key>"`, the form Jellyfin recommends.
   - **Plex** picks the *Plex (X-Plex-Token)* preset. Give the token even when the server is not linked to a Plex account: such a server answers without a token only to the networks it counts as local, and refuses the others with a *401*.
   - **Detect automatically** lets the plugin ask the server what it is (see [How the server type is found](#how-the-server-type-is-found)); you still pick the key preset that matches it.

   Evey shows the address it resolved (and, over https, the certificate's fingerprint) for you to confirm. Add as many servers as you like.
3. **Map the users** of a source, in its card: Evey asks the plugin for that server's users and you pick an Evey profile for each.
4. **Simulate, then apply.** **Simulate** asks the plugin for the history of every mapped user of that source and writes nothing: the preview shows what would be marked watched, the resume positions and the media Evey could not find. Leave out a user if you want, then **Apply**: Evey writes exactly what it showed. A preview expires after an hour, or as soon as a watch state it covers changes in Evey. One preview runs at a time for the plugin: finish or discard one source's before simulating another.

Removing a server from the plugin also forgets its user mapping and its last report.

## What comes over

### From Jellyfin

| Jellyfin | In Evey | Notes |
|---|---|---|
| Played, play count, last played, resume position | watch history | every user, nothing watched becomes unwatched |
| **Favorite** (the heart) | favorite | films and episodes, played or not |
| **Like / dislike** (thumbs) | like / dislike | Jellyfin derives *likes* from its rating out of 10 (6.5 and more is a like). The number itself is not read. A disliked item comes over when it is also played, started, a favorite or liked: Jellyfin's *Dislikes* filter also returns every unrated item, so it is not used |
| **Playlists** | playlists of the mapped profile | the user's own video playlists, in order, at most 2000 items each |
| **Picture**, **language settings** | profile picture, languages | small (96 px), only when the user has one |
| **Max parental rating**, **blocked tags** | age limit, blocked tags | Jellyfin's rating is a score that is an age: G 0, PG 10, PG-13 13, TV-14 14, R and NC-17 17 |
| **Library access** | library access of the Evey user | matched by library name, then by the last folder of its paths |

Never read: passwords and PIN codes, allowed tags, *block items with no rating*, sub-ratings, music, photos and books, the server's own settings.

**Whose playlist is it?** Jellyfin lists every public playlist to every user. A user owns a playlist when Jellyfin lets that user delete it. An administrator may delete any playlist, so for an administrator a playlist that a non-administrator user owns is left out; a public playlist made by another administrator cannot be told apart and goes to both administrators.

### From Plex

| Plex account | What is imported |
|---|---|
| **The server owner** | watched films and episodes with play count and last watch date, the position of anything stopped more than a minute in, the star ratings as likes (4 stars or more) and dislikes (one star or less), and the owner's manual video playlists in order (smart playlists are left out) |
| **Every other account** | **completed plays only**, from the server's play history: each film or episode played to the end, how many times, and when last |

What a Plex server never gives, so never comes over: favorites (a local server keeps none), other accounts' resume positions, ratings and playlists (behind per-user tokens only plex.tv hands out), parental limits and library sharing (set on plex.tv: every account is listed as unrestricted), and pictures hosted on plex.tv. A play history line whose item has left the library still comes over with its title and numbers, without a file.

## What it can see and do

| | |
|---|---|
| ✅ Reads | the users of each granted server, its library folders, films and episodes with their ids, titles, numbers, file paths and sizes, and the watch state, favorites, ratings and playlists listed above |
| ✅ Hands | those watch records and playlists to Evey, only while an import you started is running, tagged with the source they came from |
| ✅ Talks | to the servers you granted, with `GET` requests only |
| ❌ Never | sees an address or a key, writes anything to Jellyfin or Plex, connects to plex.tv or anywhere else, or retries a refused key |

## Questions

**"the server of this source answers neither as Jellyfin nor as Plex".** The address points at something else (a router page, a proxy login), or the server hides its public info. Check the address, or set the server type yourself in the source's settings.

**"the API key was refused" (Jellyfin) / "the Plex token was refused".** The key is wrong, was deleted, or is sent another way. The plugin reports the *401* after one request and never tries again with another form of the key. For Jellyfin, use the *Jellyfin (Authorization header)* preset: `X-Emby-Token` and `api_key` are refused by Jellyfin 12 by default (`EnableLegacyAuthorization` is off).

**The Jellyfin header preset fails but the key is right.** Something between Evey and Jellyfin, usually a reverse proxy with its own login, drops or replaces the `Authorization` header. Point the source at Jellyfin itself; if that is not possible, pick the *Jellyfin (ApiKey query parameter, fallback)* preset, which sends `?ApiKey=<key>`. It works on the same versions, but the key then sits in the URL, where proxy and access logs can record it. Neither Evey nor the plugin ever switches to it on its own: only you choose the fallback.

**"Jellyfin refused the request: its network settings ... do not allow Evey's address".** Jellyfin answers an empty *503* to an address it considers neither local nor allowed remotely. In Dashboard > Networking, add Evey's network to **LAN networks**, or leave remote access on.

**Plex with *Secure connections: Required*.** Use the https address (`https://<ip>:32400`): Evey pins the server's certificate, which Plex issues for a `*.plex.direct` name.

**"several sources: say which one".** An older Evey, or a call without a source, while the plugin has several servers. Update Evey.

**"address changed".** The host name you granted now resolves to another address. Confirm the new address on the plugin's page.

**Some episodes were "not sent".** An episode with neither its numbers nor ids of its own cannot be found in Evey; the import counts it and goes on.

<details>
<summary><b>For developers</b></summary>

### Permissions

- `network.lan`: `HostService.FetchLan`. The plugin gives a path and the `source_id`; the host joins the path to that source's address, adds the key it stores, follows no redirect, and never lets the plugin read the address or the key.
- `history.import`: `HostService.ImportWatchHistory` with the same `source_id`, at most 500 records and 50 playlists a call, accepted only while an import of that source started by an administrator is running.
- No frontend, no `external_fetch`, no configuration.

### Events

The plugin reads each request from `payload_json` (the `google.protobuf.Struct` payload only when `payload_json` is empty, for an older host) and answers in the typed fields of `EventResponse`, never in a Struct.

- `history.users` `{source_id, server_kind}` -> `history_users {users: [...], error}`.
- `history.export` `{source_id, server_kind, source_user_id}` -> `history_export {sent, error}`; skipped episodes are logged.

Every `FetchLan` and `ImportWatchHistory` call carries the payload's `source_id` (empty only when the payload has none, which the host accepts for a plugin with exactly one source).

### How the server type is found

`server_kind` from the payload wins (`jellyfin` or `plex`, any case; another value is a clear error). When it is empty, the plugin asks the source:

1. `GET /System/Info/Public`: a JSON answer whose `ProductName` contains "Jellyfin" is Jellyfin.
2. else `GET /identity` (with `Accept: application/json`): a `MediaContainer` with a `machineIdentifier` is Plex.
3. else the users or export answer carries the error above.

Both endpoints answer without a key. The result is cached per `source_id` while the plugin runs; an answer that ends in an error drops that source's cache, so a source pointed at another server is detected again. A `FetchLan` refusal (unknown source, address changed) is reported in the host's words, without a second probe.

### Design

- `lib/jellyfin.js` and `lib/plex.js` are the two strategies, with the same interface: `KIND`, `HEADERS`, `detect(fetchLan)`, `listUsers(fetchLan, log)`, `exportHistory({fetchLan, importBatch, sourceUserId, log})` -> `{sent, skipped, playlists, error?}`, `skippedWarning(n)`. They take `fetchLan(path)` and `importBatch(records, playlists)` already bound to one source, so they run without gRPC.
- `lib/events.js` reads the request, picks the strategy, binds the host calls to the source and builds the typed answer; `lib/files.js` builds the `SourceFile` entries; `main.js` only wires the host.
- Jellyfin: `GET /Users`, `/Library/VirtualFolders`, `/Items` (played, resumable, favorite, liked; 200 a page, series resolved 100 ids a call), `/Users/{id}/Items` and `/Playlists/{id}/Items` for playlists, `/Users/{id}/Images/Primary?maxWidth=96` for pictures (at most 32 KiB). Checked on 10.11 and 12.4.
- Plex: `GET /accounts`, `/library/sections`, `/library/sections/{id}/all` (types 1, 2, 4, `includeGuids=1`, 200 a page), `/status/sessions/history/all?accountID=` for other accounts, `/playlists?playlistType=video` and `/playlists/{id}/items` for the owner, `/photo/:/transcode` for server-hosted pictures. Every request carries `X-Plex-Client-Identifier: evey-plugin-switcher`. Checked on 1.43.
- A failed page (non-200, truncated, invalid) stops the export: it is never read as the end of the library. Requests go one at a time.

### Build and release

```sh
npm ci
npm test                    # node --test: both strategies, the dispatch, an end-to-end gRPC run of main.js per server type
./scripts/build-zip.sh      # -> out/switcher-<version>.zip
```

Before the first commit, give the build a date: `SOURCE_DATE_EPOCH=$(date +%s) ./scripts/build-zip.sh`. The same commit always gives the same zip, so a rebuild can be compared with a published release byte for byte. To release, bump `version` in `plugin.yaml` and push a tag `v<version>`: the workflow builds, signs with the project key and publishes the zip, its cosign signature and its sha256.

The Evey project key has the fingerprint `sha256:c29eb603b19d99a50f3fa6c94b7e92c41710779261e73e0fa31d53a78902e09a`. Compare it with the one the install preview shows before you trust it.

</details>

## Release notes

### 1.0.0

First release. Switcher takes over from *Import from Jellyfin* (1.2.1) and *Import from Plex* (1.2.0): the same import for each server type, unchanged, behind one plugin that holds several servers. Each source is imported on its own; its server type is the one you set, or the one the server answers to. `min_evey_version` is set to `0.1.18`, the release expected to ship several sources per plugin (unreleased when this plugin was written, 0.1.17 being the last tag): check it against the Evey release that actually ships them before tagging, and never tag this plugin before that Evey release is out.

## License

MIT, see [LICENSE](LICENSE).
