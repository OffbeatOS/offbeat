# Architecture

How Offbeat is put together. For what is planned, see the [roadmap](../ROADMAP.md); for how it looks, see [design](design/README.md).

## Stack

| Layer | Choice | Notes |
| --- | --- | --- |
| Runtime | Node 22 LTS (or 24), TypeScript (strict) | Version pinned in `.nvmrc` |
| Server | Fastify | `@fastify/static` serves the built frontend |
| Database | SQLite via `better-sqlite3` | Prebuilt binaries for every platform ship in the package |
| ORM and migrations | Drizzle | Migrations run automatically on boot |
| Scheduling | `croner` | In-process jobs |
| Rate limiting | `bottleneck` | One limiter per upstream service |
| Validation | Zod | API input and upstream response parsing |
| Auth | argon2id password hashes, HTTP-only session cookies | Reverse-proxy header auth later |
| Frontend | Angular (standalone components, signals) | Builds to static files served by Fastify |
| Monorepo | npm workspaces | `shared`, `server`, `web` |

## One process, one port

A single Node process (default port `3001`) does three things:

1. Serves the REST API under `<BASE_URL>/api/v1`
2. Serves the compiled Angular app for every other route (SPA fallback to `index.html`, with `<base href>` rewritten for `BASE_URL`)
3. Runs background jobs in-process (library scans, metadata refresh, automatic searches, following downloads, and discovery refresh)

Keeping the footprint small is deliberate: no Redis, no external database, nothing that needs a second container.

## One config directory

All state lives in `CONFIG_DIR` (default `./config`, `/app/config` in Docker):

```
config/
  offbeat.db        SQLite database
  secret.key        generated on first boot, encrypts stored API keys
  cache/images/     proxied artwork, capped with least recently used eviction
  logs/
```

Backing up Offbeat means backing up this folder.

## Settings live in the UI

Environment variables cover deployment only. Everything else (music folders, library options, indexers, Prowlarr, download clients, discovery tuning) is configured through onboarding and Settings, and stored in SQLite. Out of the box, adding an artist monitors all their albums and future releases, adding one album monitors just that album, and Offbeat searches right away. Sections that hold credentials are encrypted as a whole with AES-256-GCM using `secret.key`.

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port, default `3001` |
| `CONFIG_DIR` | Config directory path |
| `BASE_URL` | Subpath for reverse proxies, for example `/music` |
| `PUID` / `PGID` | Container user and group (Docker only) |
| `TZ` | Timezone for schedules |
| `TRUST_PROXY` | Trust `X-Forwarded-*` headers from one proxy (`true`), or from this many in a row |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `SESSION_COOKIE` | Session cookie name (default `offbeat_session`); set a different one per instance when several share a host |

## Repo layout

```
offbeat/
  server/              Fastify app
    src/
      api/             route modules, one per resource
      auth/            sessions, password hashing, route guard, login throttling
      activity/        what is searching, downloading, and importing, pushed to every tab
      catalog/         search, artist and album pages, adds
      crypto/          secret box for stored credentials
      db/              Drizzle schema (migrations in server/drizzle/)
      discovery/       recommendations
      downloads/       download clients: sending releases to them and following them
      finder/          searching for an album and matching releases
      indexers/        where to search, backing off, and the check for new posts
      integrations/    one client per upstream service
      library/         library pages, artwork cache and image proxy, safe file paths
      lists/           import lists: reading them, matching names, adding a few at a time
      listening/       plays and ListenBrainz submission
      music/           Offbeat's own library: metadata, scanning, importing, naming, acquisition
      notifications/   Discord and webhook channels
      settings/        typed, encrypted settings store
    test/              Vitest suites and fakes for the upstream services
  web/                 Angular app
    src/app/
      core/            API client, session, guards
      shared/          shell, design tokens, shared components
      features/        one folder per screen
  shared/              TypeScript types shared by server and web (API contracts)
  docs/                architecture, design system, mockups
  Dockerfile, docker-compose.yml, .github/
```

## App shell

The shell has three regions: sidebar, main content, and a bottom bar (88px). The bottom bar shows download activity until something is queued, then becomes the player (Playing mockup); download activity then shows as a count on Activity in the sidebar and a dot on the phone's Activity tab. It lives outside the router outlet so playback survives navigation, and the queue drawer and Now Playing open over the page from the shell. Signed-in pages render inside the shell; onboarding and sign-in are full-page.

## Security model

- Every API route requires a session unless it is explicitly public (`status`, `setup/state`, `setup/admin` before an admin exists, `auth/*`). Admin-only routes are marked by role.
- **Roles and permissions.** Admins can do everything. Members can browse and use their own Discover, feedback, and blocklist, plus what an admin grants: stream (on by default, and turned on for existing Members by migration 0010), add artists, add albums (also Search Missing and Retry), change monitoring, delete (removing downloads), and use Flows (kept for later, not shown). A route declares its permission and the guard enforces it on the server; the web app only hides what would be refused. A test lists every API route and fails if one is not public, admin only, permission gated, or on an explicit list open to any signed-in user.
- **Accounts.** Admins add users and reset passwords, but never choose them: Offbeat makes a temporary password (shown once), and until the user replaces it every route except changing it answers 403. A temporary password works for 7 days. A reset signs the user out everywhere; removing a user does too, and their requests then read "requested by sam (removed)" (user ids are never reused, so a new account with the same name is never credited). The last admin can never be demoted or removed, and nobody removes themselves. Role and permission changes apply on the next request, without signing in again: the server rereads the user every time, and the web app refreshes who is signed in after any 403 and when the tab regains focus, leaving admin pages and hiding buttons as needed.
- **Sign-in methods** (`server/src/auth/sign-in.ts`, `network.ts`). Each request is identified by, in order: the proxy header, but only when the TCP connection comes from a configured trusted proxy (addresses or CIDR ranges, empty by default); then the session cookie; then local network auto-login. The real client address is the socket address, or through trusted proxies the nearest `X-Forwarded-For` entry that is not one of them; forwarding headers from anything else make a request unverifiable, so never local. Inside Docker, the bridge gateway and Docker Desktop's gateway (found at startup from the routing table and `gateway.docker.internal`) can stand for any visitor, so they never count as local and cannot be saved in a local network range. An optional shared secret (a header the proxy adds, compared in constant time) makes the username count only when the secret comes with it, so a proxy route that passes on a visitor's own header cannot sign anyone in; the secret is stored encrypted and never sent to the browser. A trusted proxy range that contains a Docker stand-in address (or is `/0`) cannot be saved without the shared secret, and the header from a stand-in is ignored at request time when no secret is set. Auto-login also requires the Host header to be a local name (an IP address, a single-label name, `.local`, `.lan`, `.home.arpa`, or the host of the link-back address), so a DNS rebinding page, which always sends its own domain, cannot use it. Auto-login and auto-created proxy users are always Members. Unknown proxy usernames get a "no Offbeat account" answer unless auto-create is on, and a sign-out URL sends Sign out to the proxy. Public routes skip all of this.
- **Admin CLI.** `offbeat reset-password`, `list-users`, and `make-admin` (`server/src/cli.ts`; `docker exec -it offbeat offbeat ...` in the container, which drops to PUID:PGID) recover access when no admin can sign in. They work while the server runs, since SQLite is in WAL mode with a busy timeout, and refuse to run when there is no database at `CONFIG_DIR` rather than creating an empty one.
- Sessions are random tokens in HTTP-only, `SameSite=Lax` cookies scoped to `BASE_URL`, stored server side only as SHA-256 hashes. `Secure` is set when the request arrived over HTTPS through a trusted proxy.
- State-changing requests must be `application/json`, which cross-site forms cannot send.
- Failed logins are throttled per client address, counted before the password is checked so that many at once do not slip through. With `TRUST_PROXY`, the address is the one the nearest proxy wrote, since a visitor can put any before it. Unknown usernames take as long as wrong passwords.
- API keys (Prowlarr, indexers, SABnzbd, Last.fm) and NZBGet's password never reach the browser; Settings shows only the last four characters of keys, and nothing of the password. Artwork is proxied: remote addresses are HMAC-signed and limited to an allowlist of hosts, re-checked on every redirect.
- Upstream failures are returned as readable 422 or 503 errors, never 401, so they cannot look like an expired session.

## Integrations

The MusicBrainz ID (MBID) is the join key across every service. Pages are routed by MBID, so the same page works before and after an artist is added.

**MusicBrainz (built in, no key).** Artists, release groups, track lists, and the links to an artist's Wikipedia page. Hard limit of 1 request per second, shared by everything that asks, with a descriptive `User-Agent` (`Offbeat/<version> ( https://github.com/OffbeatOS/offbeat )`). Responses are cached in SQLite and served stale if MusicBrainz is unavailable. A saved answer is shown at once even when it is older than a week, and a new one is fetched behind it, so a slow MusicBrainz only holds up what nobody opened before. Background work waits for the new answer. When MusicBrainz is too busy it says to come back after a second, so a question somebody waits for gets up to six turns; background work asks three times and leaves longer pauses.

**Cover Art Archive (built in, no key).** Album art by release group MBID, proxied and cached. It hands requests on to archive.org, which can take many seconds, so after 0.8 s Deezer is asked for an album of exactly this artist and title as well, and the archive's own cover is shown from then on if it still arrives. Only the archive's covers are cached. Only a clear "there is none" is remembered for an hour; trouble is forgotten after 30 seconds, and pages ask again for covers that were not there yet. When nobody has one, a flat placeholder shows.

**Deezer (built in, no key).** Artist photos, covers the Cover Art Archive does not have, and 30-second previews for artists not in the library (see Previews). Deezer's terms allow no copies and no database of its content, so nothing from it is saved: images pass through Offbeat to the browser (`Cache-Control: no-store`), and answers are remembered in memory while Offbeat runs (`integrations/deezer/memory.ts`). The library only stores the address of an artist's photo. Covers put into tags always come from the Cover Art Archive. Versions up to 0.5.0-beta.4 did save images and answers; those are removed once after updating.

**Wikipedia (built in, no key).** Artist biographies, found through the artist's Wikidata or Wikipedia link on MusicBrainz. The text is CC BY-SA, so the artist page links to the article and the licence (`overviewSource`).

**ListenBrainz (built in, no key).** The default source for discovery, so recommendations work with no API key. Similar artists come from the ListenBrainz Labs similarity data, keyed by MBID, so no name matching is needed. Users can add a ListenBrainz username in Settings, Account to weight seeds by their listening history (checked with `/1/user/<name>/listen-count` when saved).

**Last.fm (optional, preferred when present).** An admin adds an API key in onboarding or Settings, Integrations; it is checked with Last.fm, stored encrypted, and only its last four characters reach the browser. When connected, Last.fm is the preferred source for similar artists and tags, alongside ListenBrainz. Users can add a Last.fm username in Settings, Account (checked with `user.getInfo`). Methods: `artist.getSimilar`, `artist.getTopTags`, `artist.getInfo`, `tag.getTopArtists`, `user.getTopArtists`, and for lists `user.getTopAlbums`, `user.getLovedTracks`, `tag.getTopAlbums`, and `chart.getTopArtists`. Paced at five requests per second.

**Newznab indexers (optional).** Usenet indexers an admin adds in Settings, Integrations, each with a name, address, key, categories, and priority (`server/src/integrations/newznab`). Offbeat asks with `t=search`, and `t=caps` only to show an indexer's music categories. Newznab takes the key in the address, so no address, and no error that could hold one, is logged or shown, and an indexer's own words are shown with the key taken out. One request at a time per indexer, at most one a second. A download link to another server is refused when it leads to a link-local address. The list is stored encrypted as a whole.

**Torznab indexers (optional).** Torrent sites, through the Torznab address Jackett or Prowlarr has for each (`server/src/integrations/torznab`). It is Newznab with seeders, so the client extends that one, and the same rules hold for keys and addresses. A key can be left out for a service that needs none. A release comes as a .torrent file, or as a magnet link when that is all there is or when its download address leads to one; what comes back is checked to be one of the two (`indexers/torrent-file.ts`). A magnet link can hold a private site's key, so it is treated like an address.

**Prowlarr (optional).** One search across the user's indexers (`GET /api/v1/search`, Audio category), with the key in the `X-Api-Key` header. An admin connects it in Settings, Integrations; the key is stored encrypted, and is only reused for the address it was saved with. Release addresses can hold indexer keys, so the browser gets only names, sizes, and a hash as the id.

**Download clients (optional).** They download the releases Offbeat or an admin picks, filed under one category. Several can be connected, each with a name, a priority, and its own path mapping; see Downloading. Logins are stored encrypted, and only reused for the address they were saved with.

- *SABnzbd.* Every call is a POST to `/api` with the key in the body, so it stays out of access logs. Its queue calls every job in a running queue "Downloading", so a job at zero is shown as queued.
- *NZBGet* (18 and newer). JSON-RPC, with the login in a header. Its job numbers start again when its queue is reset, so each job carries an id of Offbeat's own in a post-processing parameter, and is found by that.
- *qBittorrent* (4.3.2 and newer). Its Web API, with a login cookie that all calls share. Each torrent is asked to get a folder of its own; when its files still end up loose among others, there is no path to import from, and it is blocked. After a refused login Offbeat waits five minutes before the next, since qBittorrent shuts out an address that keeps trying.
- *Transmission.* Its RPC, with the session id it hands out in a 409. It has no categories, so Offbeat's is put on as a label.
- *Deluge.* The JSON-RPC of its Web UI, which Offbeat connects to the daemon when it is not. Labels stand in for categories when the Label plugin is on.

A torrent is followed by its info hash, which Offbeat works out before sending it (`downloads/torrent-file.ts`). Magnet links and torrent files can hold a tracker's key, so neither is stored or logged, and a client's own error text is not passed on.

**Navidrome (later).** Subsonic API for publishing flow libraries and smart playlists.

**slskd (later, if there is demand).** External Soulseek client, used through its REST API. Offbeat does not embed a Soulseek client.

**Ticketmaster (later, optional).** Nearby shows.

## Library

Offbeat is its own library manager. Database rows are the truth; the parts read them directly and call each other only through the interfaces in `server/src/music/contracts.ts`: Metadata, MusicFileStore, and Acquisition. There is no metadata server of our own.

- **Metadata.** Brings artists, albums, and track lists in from MusicBrainz and keeps them current. A refresh that finds a new album by a monitored artist hands it to acquisition. An album has one edition's track list at a time; when a file or a download turns out to be another edition, that edition's list is used instead.
- **Monitoring** is Offbeat's own: a monitored album is one it should have. Adding an artist monitors all albums, the latest, or only future ones (Settings, Library). Adding one album monitors just that album. When adding it would also resume other albums of an artist whose monitoring was paused, `POST /albums/:mbid` answers 409 naming them, and goes ahead only with `resumeMonitoring: true` (the UI asks first: Add anyway or Cancel).

### Root folders and scanning

- A root folder is a path as Offbeat sees it. It is checked before it is saved, then scanned. Removing one forgets it and its files in Offbeat; nothing on disk is touched. Setup is finished once one exists (`libraryConfigured` in `GET /setup/state`).
- A scan walks the root folders. A file whose size and modification time are unchanged is not read again; new and changed ones have their tags read, are matched to an album, and are linked to its tracks. Artists found this way are added with nothing monitored.
- Files that match no album stay in the library without one, and are listed in Settings, Library with what their tags say.
- The first scan is slow because of MusicBrainz's one request per second. It runs in the background, and progress is at `GET /library/scan`.
- Scanning never renames, moves, or changes a file.

### Importing

- When a download client finishes a download, Offbeat finds its folder (through that client's path mapping when it sees it at another path), matches the files to the album's tracks, names them by the template, and moves them into the artist's folder.
- When the match is not good enough, nothing is changed: the download is blocked, with reasons in plain words. An admin can import it anyway from Activity.
- Files are named on import, and when an admin asks for it (see Managing files). The template takes `{artist}`, `{album}`, `{year}`, `{disc}`, `{track}`, `{track:00}`, `{title}`, and `{quality}`, with `/` between folders.
- A file is never overwritten or deleted without the old one moving to the recycle folder first (`.offbeat-recycle` in the root folder, or in the folder chosen in Settings).

### Managing files
Removing, renaming, importing by hand, and recycling all go through `music/changes.ts`, like imports do.

- **All or nothing.** One change runs at a time. Its steps are saved in the database before the first file moves, and removed in the same transaction that saves the result. When a step fails, the steps are undone at once. When Offbeat is killed, they are undone at the next start, before any scan or other change. If a disk is away then, nothing else changes files until it is back.
- **Removing** (`removing.ts`, delete permission). An artist leaves the library with their albums. An album keeps its row and is no longer monitored, since a refresh would add it again. Files either go to the recycle folder, with the covers beside them, or stay and belong to no album. Scans leave files that stayed alone until someone adds the artist or album again (`removed.ts`). Active downloads are stopped first. It is refused while one is being imported or the album is being searched.
- **Renaming** (`renaming.ts`, admins). The preview lists old and new names and conflicts, and has a token. Renaming with that token is refused when anything changed since. File ids stay, so plays and queues do too. Two files can trade names.
- **Importing by hand** (`manual-import.ts`, admins). For a blocked download, or a folder in the root folders or finished downloads folders. Nothing outside those can be listed or read, also not through links (`places.ts`). Files in a root folder stay where they are and only change album. Others are moved in like any import.
- **Recycle folder** (admins). Emptying it is the only thing that deletes music. It is refused when the folder holds more or less than the person was shown.
- **Edition and root folder** (`editing.ts`, admins). Another edition changes the track list and matches the files to it again. Another root folder is for new albums only; files that are there stay, until someone moves them.
- **Moving an artist** (`moving.ts`, admins) to another root folder, with the names files have. The preview says how many files and bytes, whether they go to another disk, and what cannot move. Free space is checked before the start and before each album. Every album is one change, so a failure or a stop halfway leaves whole albums in both places, and moving again does the rest. On another disk, a copy is compared with the original byte for byte before the original goes.
- **Long changes** (`file-job.ts`). Moving an artist and writing tags go on after the request that started them, one at a time. `GET /manage/job` says how far it is, and which files were left alone and why. It is not kept over a restart, and need not be: the files and the database agree at every point.
- **Tags** (`music/tagging/`) are written to FLAC and MP3 files when an admin asks for it for an album or artist, with a preview of every change, or on import when Settings, Library says so (off by default). A file is never changed in place, since it can be a hard link to one a torrent client still shares. `writeTagged` writes a new file beside it, waits for the disk, reads it back, and checks that the sound is the same byte for byte, that every tag that was not to change is still there, and that scans read the new ones. Only then does it take the old one's place through `FileChanges`; the old one goes to the recycle folder, and the row keeps its id.
- Only values that differ are written. Tags Offbeat does not manage stay, unless the person asks to clear them, and pictures always stay. The track's own artist is kept when there is one, because the library knows only the artist of the album. MP3 files keep the ID3 version they have; new tags are ID3v2.4.
- A file that is out of the ordinary is left alone, and the page says why: other formats, damaged or read-only files, ID3v2.2 or several ID3 tags, an ID3 tag in front of FLAC, or an APE tag that would contradict the new ones. On import such a file is imported as it is, so tags never hold up an import.

### Acquisition

- Searches the indexers for wanted albums: when something is added (unless turned off), on Search Missing, and on a schedule for monitored albums that are missing and for new releases.
- It picks the best release that matches the album and has an accepted quality, in the order set in Settings, Library, and sends it to a download client.
- **Pace.** The schedule searches one album every 15 minutes, 60 a day at most. Albums somebody asked for in bulk (Wanted) wait in a list kept in the settings and take turns two minutes apart, under the same daily limit, since one search can cost several requests at every indexer. New releases go first. Wanted says how long the list takes.
- **Quality profiles.** An artist can have a profile with its own accepted qualities and limit; without one, the qualities in Settings, Library hold. `music/profiles.ts` gives the options for an artist, and everything that judges a release or a file asks it: searching, picking, upgrades, Wanted, importing, and linking files.
- **Never silent.** A search that downloads nothing leaves the reason on the album (`music_albums.search_note`, written by `music/search-note.ts`), judged by the releases that came closest: "Found only in MP3 320, which you do not accept." The album page and Wanted show it. Asking for a search that would do nothing (not out yet, already downloading, nothing connected) answers 409 with the reason.
- **Upgrades.** An album below the upgrade limit is searched for something better, and an import then replaces its files.
- **Failures.** A failed release goes on a blocklist so it is never picked again, and an automatic download is followed by another search.
- Every grab, import, upgrade, failure, and cancelled download, and every search that downloads nothing, is a row in `music_history`, which Activity reads. The schedule can look for one album for months, so a search that finds nothing replaces the row of the one before it, unless something else happened to that album in between.

## Activity

One server-side poller follows downloads and pushes a snapshot to every open tab over Server-Sent Events (`GET /api/v1/events`). Browsers never poll the download clients, and ten open tabs cost the same as one.

- **States.** Adding, searching, queued, downloading, unpacking, importing, paused, import blocked, failed. Import blocked and failed go under Needs Attention with a plain-English reason, and the details behind a toggle.
- **Actions.** Retry looks for another release. Import Anyway (admins) imports a blocked download despite a poor match. Cancel and Dismiss need the delete permission. Dismissing a blocked download leaves its files alone, unless the box to delete them is ticked: then they go from the downloads folder to the recycle folder, and the job leaves its client's history (`downloads/discard.ts`). That is refused when the folder may hold more than this download.
- **History.** What happened stays listed, newest first, with the reason when nothing was downloaded. A failed download moves there once it no longer needs attention. The snapshot carries the latest 30; `GET /activity/history?limit=` goes further back. Admins get Find Releases on a search that found nothing.
- **Adds are non-blocking.** `POST /albums/:mbid` answers 202 at once; the add runs in the background and reports back as an `add-result` event. A failed add shows under Needs Attention with Retry.
- **Attribution.** Items added through Offbeat say who asked for them (from `requests`).
- When an item leaves Activity, pages showing that album ask for its status again.
- **Notifications** (`server/src/notifications`). Discord and generic webhook channels, configured by admins, each with its own events: album imported, download failed, import blocked, and new release from a monitored artist. Sending runs in the background, one message at a time per channel: a 429 from Discord waits as long as Discord says, other failures retry after 30 seconds, 2 minutes, and 10 minutes, and every attempt is logged in `deliveries` (the latest 200). Discord messages disable all mentions. URLs are checked when saved and again before each send: http or https only, never a link-local address (cloud metadata), and redirects are not followed. The Discord token and the webhook secret are stored encrypted and never sent to the browser.

## Finding releases

`GET /albums/:mbid/releases` (`server/src/finder`) looks for an album across Prowlarr and the indexers added in Offbeat, all at once. Automatic searches use the same search and matching; looking from the album page (Find Releases, admins) opens a window (`shared/modal`) with every release, and downloads nothing until one is chosen.

- **Searches.** Up to five spellings, plain ones first: without accents and punctuation, without parentheses or a subtitle, as written, then under the artist's other names (MusicBrainz aliases). It stops at the first sure match, since every search spends indexer quota. A self-titled album is searched by year.
- **Matching** (`match.ts`, pure functions). The release name must hold the artist and the title as whole phrases, and every word left over must be explained by a year, an edition, or a format, so "Blue Motel Room" is not "Blue". Live, remix, karaoke, and single releases are rejected unless the title says so. Size is checked against the album's length only when MusicBrainz knows it: missing details never reject anything.
- **Several sources.** Prowlarr and each indexer are an `IndexerSource` (`server/src/indexers/source.ts`), which hands over a `ReleaseFile`: an NZB, a .torrent file, or a magnet link. One that fails is left out, and the answer says so in `problems`; only when none can be searched is it an error. The same post on several indexers is shown once: the same details address, or the same name on two indexers with about the same size and date. The copy from the lowest priority number is used (Prowlarr counts as 25), and the others stand by for when it does not hand over the file. A torrent is the same one on two sites when its hash is.
- **Backing off** (`backoff.ts`). A limit (HTTP 429, or Newznab errors 500 and 501) pauses that indexer for as long as it asks, or else from 10 minutes (429) or an hour (a used up limit), doubling up to 6 hours. Searching and downloading are paused apart. Other failures pause searches from the second in a row, and are ignored when there is nothing else to search. Pauses are in `settings`, so a restart does not forget them.
- **Order.** Accepted first, then sure matches, then what the rules do not refuse, then lossless before lossy, then the score. Every rejection carries its reason in plain words.

### Choosing by itself

`music/pick.ts` picks among the releases a search or the check for new posts found. Settings, Releases (`GET` and `PUT /settings/release-rules`) adds to the qualities. Without rules and without a torrent client, it picks what it would with neither.

- **What can be taken.** Sure matches in an accepted quality, of a kind there is a download client for. A torrent needs enough seeders (1 at least), and one whose indexer does not say how many is left for a person to choose.
- **Order.** Quality first, always. Then names that did not fail before, the score, the preferred kind (Usenet or torrents), how sure the match is, seeders, and age.
- **Waiting.** The kind that is not preferred can be made to wait some hours after it was posted. That is only for what Offbeat does by itself, not when somebody asks for a search or after a failed download. The album is then searched again when the wait is over (`search-again` in `settings`).
- **Rules** (`finder/scoring.ts`). Each has words, an indexer, Usenet or torrents, or a size range, and gives points or says never. Points add up; an optional lowest score leaves out the rest. Words are plain words with `*` and not regular expressions, and are matched by a loop with a fixed limit, so no pattern can hang the server. Scores do not make Offbeat replace music it already has in the same quality. Find Releases shows the rules behind each score, and anything can still be chosen there.

### New posts

Every 15 minutes (`server/src/indexers/new-posts.ts`), while Offbeat searches automatically, it reads the newest music posts of each source in one request and matches them to the monitored albums that are missing or could be better.

- Matching uses the database alone: albums are looked up by the rarest word of their title, then judged like any search result. The one exception is an album that matched but whose track list was never loaded: that is fetched from MusicBrainz once, since its length tells an album from one song.
- A good post goes through the same picking rules as a search, but leaves the album's own search schedule alone.
- The posts of the last answer are remembered per source, so none is looked at twice. When the download client is down, its posts are looked at again next time, and so are torrents with too few seeders and releases that wait.
- When more was posted than an indexer lists in one answer, the rest is not seen. The searches album by album still find it.

## Lists

Import lists (`server/src/lists/`) add artists and albums from Last.fm, ListenBrainz, MusicBrainz, an address, or typed text. Everything is in `settings`: the lists (encrypted, since an address can hold a token), the state of each one, the last 200 things added, and what is never added.

- **Checks** (`lists.ts`). Every 5 minutes Offbeat sees which lists are due: daily or weekly, or an hour after a failure. One is checked at a time, at MusicBrainz's background priority. A check adds up to the list's own limit (5 unless changed) and looks up at most 40 new names; the rest waits for the next one. When a check started is saved first, so a restart never doubles it. Albums to search go into the same slow line as Wanted.
- **Matching** (`matcher.ts`). Ids are used as they are. An artist's name has to match exactly, and when several share it, one needs 20 times the ListenBrainz listeners of the next, or to be both Last.fm's choice and the better known. Albums need the same certainty as files on disk. The rest is listed as not found, for a person to point out or leave out. Answers are kept for 14 days; a failed request is never taken for "not found".
- **What is left alone.** Artists already in the library, anything on the Never added page, artists any user blocked in Discover, and an album a list added before that somebody stopped monitoring. Removing an artist or album puts it on the Never added page; adding it again by hand takes it off. When an album would make Offbeat look for more by an artist somebody stopped monitoring, the list suggests it instead of adding it.
- **Addresses** (`address.ts`). Only http and https, 1 MB, 10 seconds, and three redirects, each checked like the first, and never from https to http. Link-local and cloud metadata addresses are refused; the local network is allowed, since that is where many lists live. Errors never repeat what was answered, and the browser only ever gets the host.

## Downloading

`POST /albums/:mbid/download` (`server/src/downloads`) sends one of those releases to a download client. Automatic searches send theirs the same way.

- **Picking.** The browser sends only the release's id. The addresses from a search stay in memory for an hour; after that, search again. Offbeat fetches the NZB or torrent from the indexer or through Prowlarr and uploads it, so the download client never needs to reach either. An indexer's refusal (a daily limit, for example) is passed on in its own words.
- **Clients.** `DownloadClient` (`downloads/client.ts`) is what each kind implements; the list of them is one encrypted setting. The enabled ones are tried by priority: when one is down or refuses a release, the next gets it. One that stops answering halfway may have taken the release, so no other client gets it. Before anything is sent, a note of it is written down (`downloads/sent-notes.ts`), with what to look for: the info hash, NZBGet's own parameter, or the name in SABnzbd. After a call that broke off, or a restart, Offbeat looks for it there, and sends nothing more for that album until it is found or two minutes have passed without it. A client that is off gets nothing new, but is still followed. A SABnzbd saved by an older version keeps the id `sabnzbd`, and its paths.
- **Following.** Each download is a row in `downloads` that says which client has it, so following survives a restart. The Activity poller asks each client about its active ones. A job missing three polls in a row was removed there. One download per album at a time.
- **Life of a download.** Active, then completed when its client is done, then imported, or blocked with reasons. Imported and failed ones are cleared from the client's history; NZBGet then also deletes what is left of a failed one. A failed one is handled as described under Acquisition.
- **Torrents.** Their files are still shared after the import, so the importer leaves them exactly as they are: each gets a hard link in the library, or a copy when the disk does not allow one. That is one kind of step in the record of file changes, undone like a copy. Because a hard link is the same file, **nothing may write into a file of the library**: write a new one beside it and swap the names (`music/moves.ts`). The same holds for files a person imports by hand from a folder a torrent client uses.
- **Removing torrents.** `downloads/seeding.ts` looks every ten minutes, only for clients with a limit set. It removes a torrent with its files only when Offbeat added it, its import is done, no other download needs it, it is where it was at the import, and that place is visible and apart from the music folders. `downloads.cleared_at` records it. Offbeat refuses a torrent that somebody else put in the client, so it never ends up owning one.
- **Stalled torrents.** One without progress for five minutes shows as stalled. One Offbeat picked itself is given up on after the time set for its client (24 hours at first): removed with what it had so far, blocklisted, and searched again. Being paused or queued does not count, nor does time in which the client could not be asked.

## Music files

Offbeat plays audio straight from the root folders (`server/src/library/music-files.ts`).

- A file is only ever chosen by its id (`music_files.id`), never a path from a request. Its real path, after following links, must be inside a root folder.
- The same id is what `plays` records, so history points at the file that was played.

## Streaming and the player

- **Stream** (`GET /api/v1/stream/:trackFileId`, `server/src/api/stream.ts`): needs a signed-in user with the Stream permission, like every API route through the guard (the audio element sends the session cookie). The file is chosen only by its id (see Music files). Directly, it answers HTTP ranges (206, one range at a time; 416 past the end), so the browser seeks by asking for bytes. With `?transcode=mp3&t=<seconds>` it runs ffmpeg (`FFMPEG_PATH`, bundled in the image) from that second, writing 256 kbps MP3 to the response; the process is killed when the listener goes away, so each seek of a transcoded track is a new stream from there.
- **Direct or transcoded.** Album tracks carry their track file id and a media type from the file's extension and codec (`audio/flac`, `audio/mp4; codecs="alac"`). The player asks the browser (`canPlayType`) and streams directly when it says it can, otherwise transcoded; if a direct stream then fails as unsupported, it switches to transcoding once.
- **Player** (`web/src/app/core/player.ts`): one audio element for the app. The queue is the track playing, "Added by you" (Play Next puts tracks first, Add to Queue last), and the rest of the album it was started from ("Next from"); history is kept for the session. Shuffle, repeat all or one, previous (restarts after 3 seconds in), reorder by dragging or with the arrow keys on a row's handle. A track that ends more than 3 seconds short of its length was cut off by the network, so the player picks it up again from there (twice at most) instead of skipping ahead. Sign-out stops it.
- **Plays** (`server/src/listening/plays.ts`): the player counts time actually listened to (seeking forward does not count) and reports a play at half the track or 4 minutes, whichever comes first, never for tracks under 30 seconds (`POST /plays`, Stream permission). The request carries only the track file id and when it started; title, artist, album, and MusicBrainz ids come from the library. A repeat within 30 seconds is the same play, and plays from the future or over a week ago are refused. Plays feed Now Playing's History (`GET /plays`) and Discover: the last year's plays per artist join the library and Last.fm or ListenBrainz history as seed weight, leaving out plays already sent to ListenBrainz when its history is used, so nothing counts twice.
- **ListenBrainz submission**: a user adds their ListenBrainz user token in Settings, Account; it is checked with `/1/validate-token`, stored encrypted per user, and never sent back. Plays recorded after that are sent with `/1/submit-listens` (single, or import batches of up to 100) with recording, release group, and artist MBIDs, straight away and every 5 minutes for anything that failed. A rejected token stops sending until it is added again; other failures keep the plays waiting and show why.
- **Previews** (`server/src/previews/previews.ts`) for artists not in the library: 30-second clips of the artist's top 5 tracks on Deezer (public API, no key; the project is and stays non-commercial, as Deezer's terms require). Deezer was chosen over the iTunes Search API after comparing both on 67 recommended and 19 lesser-known artists: Deezer found 66 and 18, iTunes 64 and 16, and iTunes' terms only allow previews that promote sales on Apple's store. An artist is matched by exact name (Deezer's search puts "Penny Wise" above Pennywise), and only when one of the Deezer artist's albums is one of the artist's MusicBrainz release groups; otherwise there is no preview rather than a wrong one. The match (or its absence) is remembered for 30 days at most and the top tracks for a day, only while Offbeat runs. Clip addresses expire in minutes, so `GET /previews/:deezerTrackId/audio` asks Deezer for a fresh one each time (reused for 5 minutes), accepts only https on `*.dzcdn.net`, and passes the audio through with the browser's Range, never storing it. Covers go through the image proxy (`cdn-images.dzcdn.net` is allowlisted). Previews need the Stream permission, play in the player marked as previews with a credit linking to Deezer, and never count as plays.
- **Media Session**: title, artist, album, and cover for lock screens, play and pause state, position, and play, pause, previous, next, and seek actions. Space plays and pauses and the left and right arrows seek 10 seconds, except while typing or on a control.
- **Now Playing** uses a flat tint from the cover (`web/src/app/shared/art-tint.ts`): the main color of a 24 by 24 sample, weighted toward colorful, mid-bright pixels, as a dark background and a muted light text color.

## Discovery engine

Works with no API key: ListenBrainz is always a source, and a Last.fm key adds a second, preferred one. Scoring is pure functions in `server/src/discovery/engine.ts`; fetching, caching, and storage are in `discovery.ts`. Each user is refreshed daily at 4:00 and on demand (`POST /discover/refresh`); results for all three modes are stored, so Discover renders instantly.

1. **Seeds.** Library artists (weight 1) plus artists the user plays (ListenBrainz or Last.fm username, three plays or more), with plays adding weight on a log scale. At most 60 seeds.
2. **Similar artists.** Per seed, ListenBrainz session-based similarity (keyed by MBID) and, when connected, Last.fm `artist.getSimilar`. ListenBrainz counts sessions, so popular artists score high next to anything: its scores are divided by listeners to the power 0.3 (ListenBrainz popularity data), with a floor of 20,000 and counts below a quarter of the list's typical one not trusted (the data has gaps for some big artists). With both sources, a match is 0.6 Last.fm plus 0.4 ListenBrainz, so artists both agree on rank highest; when one source knows nothing about a seed, the other counts in full.
3. **Names.** Everything is keyed by MBID. A Last.fm suggestion ListenBrainz does not corroborate is checked by name through an artist search, and the first exact match wins: Last.fm gives no MBID for some artists, and a wrong one for some shared names (several bands are called Face to Face).
4. **Score.** Each candidate sums `match x seed_weight` over its seeds, so artists several seeds agree on rise.
5. **Filter.** Remove library artists, seeds, Various Artists, blocklisted artists and tags, and artists the user gave a thumbs down.
6. **Mode.**
   - *Safer:* squared matches (strong ones count most) and a bigger boost for several seeds.
   - *Balanced:* the plain sum with a small boost for several seeds.
   - *Deeper:* adds a second hop (the similar artists of its own top 12 picks, at half weight) and divides by the log of listeners, squared.
7. **Variety.** Each score is multiplied by a random factor within 10 percent, seeded per refresh.
8. **Explanations.** The seed behind the strongest match: "Because you like X", or for Deeper's second hop, "Y, which is like X". No seed explains more than 3 of the top 10: a pick whose strongest seed is full is explained by another contributing seed with room, if that seed contributed at least half as much, and otherwise moves below the top 10. So every part of a library gets a voice.
9. **Enrichment.** Names and disambiguation from MusicBrainz, and artist photos from Deezer (Last.fm has no real artist images). Genres from Last.fm's top tags when connected (filtered to real genres), otherwise from MusicBrainz's curated genres (for the top 30 per mode in a refresh, at one request per second), never free-form tags.
10. **Feedback.** Thumbs up or down adjusts tag weights: each rating counts +1 or -1 for the artist's genres, and a pick's score is multiplied by 1 + 0.15 times the sum of tanh(weight / 2) over its genres, clamped to 0.4 to 1.6 (`taste.ts`). The per-seed cap is applied again after re-weighting. "Never show this" adds to the blocklist. Settings, Discovery lists blocked artists and tags, and the artists hidden by a thumbs down, each with a way to undo it. A thumbs down or block hides the pick at once, since stored recommendations are filtered when read rather than rewritten, so undoing it brings the pick back in place; a refresh follows a minute after the last change.

Every upstream answer is cached in `source_cache` (similar artists and popularity 7 days, lookups 30 days, listening stats 1 day) and served stale if a source is down. `server/scripts/discover-sample.ts` prints a sample per mode and source mix for reviewing quality.

Discover sections: Top Picks for You (with quick add), Albums to Start With (each top pick's most played studio album: the artist's most listened albums on ListenBrainz, then one MusicBrainz search for all their types so live albums and compilations are skipped; an artist ListenBrainz has nothing for is browsed on MusicBrainz instead), Explore by Tag (genres across the recommendations, weighted by score), and later Local Shows. In Settings, Discovery each user can reorder sections (by dragging, or with Move up and Move down for keyboard and touch) and hide them, and choose the default mode: Discover opens with it when the URL names no mode, and a mode in the URL always wins. Refresh Now there shows the running refresh step by step (library and listening, similar artists, artist details, albums). A tag page lists the best-known artists MusicBrainz tags with that genre (ranked by ListenBrainz listeners), and the genres that go with it in the user's recommendations. Their starting albums come from a second request, since a first visit to a tag can take several seconds to find them.

## Data model

Current tables (see `server/src/db/schema.ts`):

- `users` (id, username unique regardless of case, password_hash, role, permissions, lastfm_username, listenbrainz_username, discover_prefs (JSON: default mode and section layout), last_seen_at (updated at most every five minutes), must_change_password, temporary_password_expires_at, created_at)
- `sessions` (sha256 of token, user_id, expires_at)
- `settings` (key, value json or ciphertext, encrypted flag)
- `root_folders` (path): the folders the library lives in
- `music_artists` (MBID, names, genres, biography, artwork addresses, folder, monitoring, last refresh)
- `music_albums` (artist, release group MBID, title, types, release date, the edition in use, monitoring, last automatic search)
- `music_tracks` (album, recording MBID, title, medium, position, duration, file)
- `music_files` (path, size, modification time, artist, album, quality, codec and format details, tags): `album_id` is null when a file matched no album
- `music_history` (event, album and artist, download, detail, time): grabs, imports, upgrades, failures, cancelled downloads, and searches that found nothing
- `downloads`: every download sent to a download client, which client, and where it stands
- `release_blocklist`: releases that failed, never picked automatically again
- `musicbrainz_cache` (request path, body, fetched_at)
- `deliveries` (channel, event, title, message, status, attempts, error, created_at, updated_at): recent notification sends
- `plays` (user_id, track_file_id, title, artist and album names and MBIDs, recording MBID, duration, media type, played_at, listenbrainz_at): what each user played in Offbeat; removed with the user
- `requests` (user_id, requested_by, artist and album MBIDs) to attribute adds to users; `requested_by` keeps the username after the user is removed
- `source_cache` (key, body, fetched_at): discovery's upstream answers
- `recommendations` (user_id, mode, payload, generated_at): each user's latest recommendations per mode
- `feedback` (user_id, artist_mbid, name, value, genres, created_at): thumbs up (+1) or down (-1), with the artist's genres at the time
- `blocklist` (id, user_id, kind, key, name, source, created_at): blocked artists (keyed by MBID) and tags (keyed lowercase)
- `jobs` (name, last run, last success, error)

Planned later: `flows`, `flow_runs`, `flow_tracks`, `playlists`, `playlist_tracks`.

## API

All routes live under `/api/v1`. Implemented:

- `GET /status` health check (used by the Docker healthcheck)
- `GET /setup/state`, `POST /setup/admin`
- `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`
- `GET` and `PUT /settings/library`, `POST /settings/library/folders`, `DELETE /settings/library/folders/:id` (admins only; all answer with the library settings)
- `GET /manage/{artists,albums}/:mbid/removal` (what would happen), `POST /manage/{artists,albums}/:mbid/remove`, `GET /manage/albums/:mbid/files`, `POST /manage/files/remove` (delete permission)
- `GET` (preview) and `POST /manage/{artists,albums}/:mbid/rename`, `GET /manage/albums/:mbid/editions`, `PUT /manage/albums/:mbid/edition`, `GET` and `PUT /manage/artists/:mbid/folder`, `GET` (preview) and `POST /manage/artists/:mbid/move`, `GET` (preview) and `POST /manage/{artists,albums}/:mbid/tags`, `GET /manage/job`, `POST /manage/job/stop` (admins only)
- `GET /manage/import/folders`, `POST /manage/import/look`, `POST /manage/import/match`, `POST /manage/import`, `GET /manage/recycle`, `POST /manage/recycle/empty` (admins only)
- `POST /library/scan` and `GET /library/unmatched` (admins only), `GET /library/scan` (progress, any signed-in user)
- `GET /settings/lastfm`, `PUT /settings/lastfm` (checked with Last.fm), `DELETE /settings/lastfm` (admin)
- `GET /discover?mode=safer|balanced|deeper` (Top Picks, Albums to Start With, Explore by Tag; no mode means the user's default), `POST /discover/refresh`, `GET /discover/status`, `GET` and `PUT /discover/preferences`, `POST /discover/feedback`
- `GET /blocklist` (blocked artists and tags, and hidden artists), `POST /blocklist`, `DELETE /blocklist/:id`
- `GET /tags/:tag` (a tag page), `GET /tags/:tag/albums` (its Top Albums)
- `GET /account`, `PUT /account/listening` (each user's Last.fm and ListenBrainz usernames, checked with each service), `PUT /account/password`
- `GET`, `PUT`, and `DELETE /settings/prowlarr`, `GET` and `POST /settings/download-clients`, `PUT` and `DELETE /settings/download-clients/:id`, `GET /albums/:mbid/releases`, `POST /albums/:mbid/download` (admins only)
- `GET` and `POST /settings/indexers`, `PUT` and `DELETE /settings/indexers/:id`, `POST /settings/indexers/test` (admins only)
- `GET` and `PUT /settings/release-rules` (admins only)
- `GET` and `POST /settings/lists`, `PUT` and `DELETE /settings/lists/:id`, `POST /settings/lists/preview`, `POST /settings/lists/:id/check`, `POST /settings/lists/:id/suggestions`, `POST` and `DELETE /settings/lists/:id/not-found`, `GET` and `POST /settings/lists/exclusions`, `DELETE /settings/lists/exclusions/:mbid` (admins only)
- `GET /artists/:mbid/preview?name=` and `GET /previews/:deezerTrackId/audio` (Stream permission)
- `POST /plays` (Stream permission), `GET /plays` (the signed-in user's own)
- `PUT` and `DELETE /account/listenbrainz-token`
- `GET /stream/:trackFileId` (Stream permission; ranges, or `?transcode=mp3&t=`)
- `GET` and `PUT /settings/notifications` (the link address), `PUT` and `DELETE /settings/notifications/:channel`, `POST /settings/notifications/:channel/test` (admins only)
- `GET /users`, `POST /users` (answers with a temporary password), `PATCH /users/:id` (role and permissions), `POST /users/:id/password` (a new temporary password), `DELETE /users/:id`: admins only
- `GET /library`, `POST /library/refresh`
- `GET /search?q=` and `GET /artists/:mbid`. With `quick=true` they answer with what is known first, marked `partial`; a page asks for both at once, which costs MusicBrainz no extra question. A search nobody waits for any more is dropped, and the top artist of a finished one is loaded ahead
- `GET /artists/:mbid`, `POST /artists/:mbid` (add), `PATCH /artists/:mbid` (monitoring), `PATCH /artists` (monitoring for several; nothing is searched at once, the schedule gets to it)
- `GET /albums/:mbid`, `POST /albums/:mbid` (add), `PATCH /albums/:mbid` (monitoring), `POST /albums/:mbid/search`
- `GET /wanted?kind=missing|upgrade&q=&sort=&offset=&limit=`, `POST /wanted/search` (some albums, or all that match) and `DELETE /wanted/search` (add albums permission), `POST /wanted/unmonitor` (change monitoring permission)
- `GET /profiles` (change monitoring permission), `POST /profiles`, `PUT` and `DELETE /profiles/:id` (admins); `PATCH /artists/:mbid` and `PATCH /artists` (several) take `profileId`
- `GET /logs?level=&q=` and `GET /logs/file` (admins). `server/src/logs.ts` is where the logger writes: standard output, `logs/offbeat.log` in the config folder (5 MB, and the one before), and the last 2000 entries in memory. Successful requests only go to standard output, and what looks like a key or password is taken out of the rest.
- `GET /about` (the version for everyone; database, disks, ffmpeg, and scheduled jobs for admins). Jobs note their last run and result in the `jobs` table through `library/jobs.ts`, without addresses
- `GET /calendar`; `GET`, `POST`, and `DELETE /calendar/feed` (each user's own feed address); `GET /calendar/feed/:token.ics` (public: the secret in the address is the key. It is stored encrypted, compared in constant time, never logged by Offbeat, and stops working when the user's password changes. A reverse proxy that asks for a sign-in keeps calendar apps out unless this path is let through, and may write the address to its own log)
- `GET /activity`, `GET /activity/history?limit=`, `POST /activity/:id/retry`, `DELETE /activity/:id` (cancel or dismiss a download, with `deleteFiles` to take a blocked one's files along), `POST /activity/:id/import` (import a blocked download anyway, admins only)
- `GET /events` (Server-Sent Events: `activity` snapshots and `add-result`)
- `GET /images/artist/:id`, `GET /images/album/:mbid`, `GET /images/remote` (signed)

Planned later: `/flows` and `/playlists`. An OpenAPI spec generated from the Zod schemas is planned.

## Details that save pain later

- Every route is under `/api/v1` from day one.
- `BASE_URL` works from day one; retrofitting a subpath into an SPA is painful.
- The Prowlarr and download client addresses Offbeat uses are the ones reachable from its container (often `http://prowlarr:9696`), not the browser URLs. The forms say so.
- Every upstream request has one deadline that covers the whole exchange, body included (`server/src/integrations/http.ts`). `AbortSignal.timeout()` alone can be garbage collected mid-body and never fire.
- Background loops start themselves (Activity polling starts in the app's `onReady` hook) and a stuck iteration is abandoned, never left to stop the loop.
- Render from cache first, refresh in the background. Pages should never wait on upstream APIs they do not need.
- Offbeat writes to the music folders only when it imports, or when someone removes, renames, moves, or sorts files or writes tags, and never overwrites or deletes a file without moving the old one to the recycle folder. Generated flow files will go in Offbeat's own folder.
