# Roadmap

Offbeat is an open-source, self-hosted music app: it manages your library, finds new music, downloads it, and plays it. It began as a discovery companion for Lidarr (phases 0 to 4), and since phase 5 it stands on its own.

- **Distribution:** Docker (primary) or a bare-metal Node install.
- **No website.** The README is the landing page.

How it is built is in [docs/architecture.md](docs/architecture.md); how it looks is in [docs/design](docs/design/README.md). Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).

## Phase 0: Scaffold (done)

- [x] npm workspaces monorepo with `server`, `web`, `shared`
- [x] Fastify serving `/api/v1/status` and the built Angular app
- [x] SQLite with Drizzle, auto-migrate on boot, `CONFIG_DIR` handling
- [x] App shell with tokens, sidebar, empty bottom bar
- [x] Dockerfile (multi-stage, Alpine, PUID/PGID) and a docker-compose example
- [x] GitHub Actions: lint, typecheck, test, and a multi-arch (amd64 and arm64) image pushed to GHCR on version tags

## Phase 1: Library and requests (done)

- [x] Onboarding wizard: admin account, Lidarr connection with test, profile and folder dropdowns
- [x] Local accounts and sessions
- [x] Lidarr client with caching
- [x] Library screen
- [x] Search, Artist page, Album page, one-click add with saved defaults
- [x] Activity screen: queue, history, failures, retry
- [x] Bottom bar shows live download activity

## Phase 2: Discovery (done)

- [x] Recommendation engine (see [architecture](docs/architecture.md#discovery-engine)); works without any key through ListenBrainz
- [x] Discover page: Top Picks, Albums to Start With, Explore by Tag, mode switch, quick add
- [x] Tag pages
- [x] Feedback: thumbs up and down, and "never show this", with Undo
- [x] Blocklist (artists and tags) and hidden artists, managed in Settings, Discovery
- [x] Section controls: reorder and hide Discover sections per user
- [x] Settings, Discovery: default mode
- [x] Last.fm connection (optional step in onboarding, and in Settings), moved from phase 1 since discovery is its first use
- [x] Per-user Last.fm and ListenBrainz usernames
- [x] Scheduled daily refresh
- [x] Refresh Now in Settings, with progress
- [x] Activity flags imports stuck for over an hour, with Lidarr's reason and a link to Manual Import

## Phase 3: Multi-user and extras (done)

- [x] Users and permissions (add artists, add albums, change monitoring, delete, and flows, kept for when Flows arrive), with temporary passwords for new users and resets
- [x] Reverse-proxy header auth (trusted proxies, an optional shared secret, a sign-out page) and optional local-network auto-login
- [x] Notifications
  - Channels: Discord and generic webhooks (ntfy and Gotify later)
  - Events: album imported, download failed, import blocked, and new release from a monitored artist
  - Each channel chooses which events it receives, with a Send Test button
  - Channels are configured by admins (per-user preferences later)
  - Messages link back to the album or artist in Offbeat when "Link back to Offbeat" is set
  - Failed deliveries are retried and logged, and never block the rest of Offbeat
- [x] Lidarr webhook receiver (Settings, Integrations, Lidarr, Instant updates) for instant Activity updates on grab and import; polling stays as the fallback. Set Up Automatically creates or updates it after a test
- [x] Admin password reset CLI (`offbeat reset-password`, `list-users`, `make-admin`)
- [x] Since 0.3.0: adding an artist monitors all their albums by default (0.3.1), and tag pages show their artists in about two seconds, with starting albums found much faster (0.3.2)

## Phase 4: Streaming (done)

- [x] Library access: read audio through a read-only music folder mount, indexed by Lidarr's track files (paths, durations, quality), with a path mapping setting and a health check
- [x] Streaming: direct play with HTTP range requests, and ffmpeg transcoding for formats the browser cannot play
- [x] Player in the bottom bar, full Now Playing view, queue drawer, play actions on every card and track row, lock screen and media keys, keyboard shortcuts, and a Stream permission
- [x] Listening history: plays recorded locally and used as Discover seeds, with optional ListenBrainz submission
- [x] Short previews for artists not yet in the library (from Deezer)

## Phase 5: Standing alone

Offbeat does the whole job itself: add, search, download, import, rename, and upgrade. Lidarr is no longer used.

- [x] Prowlarr connection, and Find Releases on the album page: what the indexers have, matched and ranked, with the reason for each rejection
- [x] SABnzbd, connected in Settings: download a release from Find Releases and follow it in Activity
- [x] Offbeat's own library: artists, albums, tracks, and files, built and kept up to date by scanning the music folders
- [x] Artist and album details, images, and biographies from MusicBrainz, the Cover Art Archive, Deezer, and Wikipedia, with no key
- [x] Settings, Library: music folders, scanning, files without an album, what to monitor, quality order, upgrades, and file names
- [x] Importing: match what was downloaded, name it, and move it into the library. Nothing is overwritten or deleted without going to a recycle folder
- [x] Automatic searches for new releases and missing albums, another try after a failure, and quality upgrades
- [x] Setup without Lidarr: choose a music folder, and optionally connect Prowlarr and SABnzbd
- [x] Indexers added directly in Offbeat (Newznab), with Prowlarr optional, and a check for new posts every 15 minutes
- [x] Several download clients at once, with fallback, and NZBGet beside SABnzbd
- [x] Wanted page with paced searches, and the reason when a search downloads nothing
- [x] Calendar of releases, with an iCal address for calendar apps
- [x] Quality profiles per artist, and editing several artists at once
- [x] Managing files: remove, rename with a preview, import by hand, choose an edition, and a recycle folder. Every change can be undone if it is cut short
- [x] About page: version, disk space, ffmpeg, and scheduled work
- [x] Writing tags to FLAC and MP3 files, and moving an artist to another music folder
- [x] Torrent clients (qBittorrent, Transmission, Deluge) and Torznab indexers
- [x] Custom scoring of releases
- [x] Import lists (Last.fm, ListenBrainz, MusicBrainz, an address, or typed names)

## Phase 6: Subsonic

- [ ] Subsonic API (OpenSubsonic), so existing third-party clients (mobile and desktop) can stream from Offbeat too
- [ ] Per-user app passwords in Settings, Account, stored encrypted and revocable; a user's main password is never accepted over Subsonic
- [ ] Credentials redacted from every log (Subsonic clients send them in query strings)
- [ ] Stable ids, so clients keep favorites and playlists across restarts
- [ ] Verified with Feishin on desktop and a mobile client

## Distribution (ongoing)

- Listing in Unraid's Community Applications (the template is in `unraid/`)
- Bare-metal release tarball and a sample systemd unit
- README with quick start, screenshots, and configuration reference

## Open decisions

- **Preview source (decided in phase 4).** Deezer: it matched more artists than iTunes (66 of 67 recommended and 18 of 19 lesser-known, against 64 and 16), and its terms allow non-commercial use, but no copies, so nothing from it is saved; iTunes only allows previews that promote sales on Apple's store.

## Later

Ideas for after Phase 6, roughly grouped. Not scheduled or committed.

- **Inbox:** a per-user feed of new and upcoming releases from library artists, nearby shows, and personalized discoveries, with read, saved and dismissed states
- **Artist news:** optional RSS feeds matched against library and recommended artists, shown in the Inbox
- **Synced playlists:** playlists that stay in sync with Spotify, Last.fm or ListenBrainz, beyond one-time imports
- **Profile:** favorites and listening history
- **Theming:** light mode and alternate color palettes
- **Admin tools:** a server-wide date format
- **More playback destinations:** Plex and Jellyfin, including per-user Plex accounts
- **More listening history sources:** Koito, plus scrobbling from Offbeat's own player
- **Authentication:** native OpenID Connect login, and group-based roles for proxy auth
- **Public API:** API keys and published endpoint documentation
- **Shows:** nearby concerts for library and recommended artists via Ticketmaster, with location and radius, and a Local Shows section on Discover
- **More notifications:** ntfy and Gotify channels, and per-user notification preferences
- **Docs site:** GitHub Pages documentation once the README outgrows itself
- **Soulseek downloads:** slskd as an optional source for single tracks, if there's demand
- **Flows:** self-refreshing playlists built from the library and discovery data, with a schedule, source mix and focus tags
- **Playlists:** importing JSON track lists and Spotify-style exports, and publishing to Navidrome

## Non-goals

- **Being a download client.** Downloading stays in programs such as SABnzbd and NZBGet.
- **Downloading from streaming services.** No integrations that pull audio from streaming platforms against their terms.

Have an opinion? Start a thread in [Discussions](https://github.com/OffbeatOS/offbeat/discussions).
