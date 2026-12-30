<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/offbeat-logo-dark.png">
    <img src="docs/screenshots/offbeat-logo-light.png" alt="Offbeat" width="240">
  </picture>
</h1>

[![CI](https://github.com/OffbeatOS/offbeat/actions/workflows/ci.yml/badge.svg)](https://github.com/OffbeatOS/offbeat/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/OffbeatOS/offbeat?sort=semver)](https://github.com/OffbeatOS/offbeat/releases/latest)
[![Downloads](https://img.shields.io/badge/dynamic/json?url=https://ghcr-badge.elias.eu.org/api/OffbeatOS/offbeat/offbeat&query=downloadCount&label=downloads&logo=docker&logoColor=white&color=2496ed)](https://github.com/OffbeatOS/offbeat/pkgs/container/offbeat)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Self-hosted music: your library, discovery, downloads, and streaming in one small app. Point Offbeat at your music folder, find new artists based on what you already have, add them in one click, follow downloads as they land, and play everything in the browser. For music you own or have the right to, see [Use it lawfully](#use-it-lawfully).

> **Status: early.** Library, requests, discovery, streaming, and multiple users work today (see below). Versions before 1.0 may include breaking changes between releases, so read the release notes before upgrading. See the [roadmap](ROADMAP.md) for what is done and what is coming.

![Discover: top picks, each with the reason it was picked, and an album to start with from each](docs/screenshots/discover.png)

## What works

- **Discover.** Recommendations from your library and listening history, each with the reason it was picked ("Because you like Paper Lanterns"), in Safer, Balanced, or Deeper mode. Albums to start with, tag pages to explore, one-click adds, thumbs up and down, and a blocklist. Works with no API key through ListenBrainz; connect Last.fm for sharper picks.
- **Library.** Offbeat scans your music folders and keeps its own library, with details from MusicBrainz, covers from the Cover Art Archive (or Deezer when that has none), artist photos from Deezer, and biographies from Wikipedia. No API keys and no other library manager needed.
- **Search, Artist, and Album pages.** Look up anything on MusicBrainz, see what you already have track by track, and add an artist or a single album in one click.
- **Sensible adds.** Adding an artist monitors all their albums and future releases; adding one album gets just that album. Offbeat searches right away, and keeps looking for what is missing. All of it can be changed in Settings, Library.
- **Downloads.** Add your Usenet and torrent indexers (Newznab and Torznab) or connect Prowlarr, connect a download client (SABnzbd, NZBGet, qBittorrent, Transmission, or Deluge), and Offbeat searches for what you want, watches the indexers for new posts, picks the best release you accept, downloads it, then names the files and puts them into your library. It can replace what you have with a better quality later; replaced files go to a recycle folder. Prefer to choose yourself? Find Releases on an album's page shows everything the indexers have, with the reason anything was rejected. In Settings, Releases you can give releases points for words in their name, their indexer, or their size, or rule them out.
- **Wanted.** Every monitored album that is missing or could be better, when it was last searched, and why nothing was downloaded ("Found only in Lossy, which you do not accept"). Search one, some, or all; Offbeat takes them one at a time so your indexers' daily limits last, and says how long that takes.
- **Calendar.** What your monitored artists release next, and what just came out, with an address you can follow in Google Calendar, Apple Calendar, and others.
- **Lists.** Let Offbeat add music from somewhere else: your top artists, albums, or loved tracks on Last.fm, your ListenBrainz listening or a playlist, a MusicBrainz collection or series, or a plain list of names. Each list adds a few at a time, or only suggests and lets you decide, and never brings back what you removed. See what a list would add before you save it (Settings, Lists).
- **Quality profiles.** Lossless for some artists, small files for others: make profiles in Settings, Library and choose one on an artist's page. Edit in Library changes monitoring and profile for many artists at once.
- **Activity.** Searches, downloads, and imports update live, with plain-English reasons when an import is blocked. History keeps what happened: imports, failed and cancelled downloads, and searches that found nothing, with the reason. Retry looks for another release, Import Anyway takes the files as they are, and Cancel stops a download. The bottom bar shows the current download on every page.
- **Listening.** Play your library in the browser: FLAC and MP3 play as they are, and anything else is converted on the fly. The player stays put as you browse, with a queue you can reorder, a Now Playing view, lock screen and media key controls, and space and the arrow keys to play, pause, and seek. What you play shapes your recommendations, and can be sent to ListenBrainz with your token (Settings, Account). Artists you do not have yet play 30-second previews from Deezer.
- **Multiple users.** Admins and Members, with permissions for what each Member can do: stream, add artists, add albums, change monitoring, delete. Sign in with a password, through a reverse proxy such as Authelia or Authentik, or automatically on your local network. See [Sign-in options](#sign-in-options).
- **Notifications.** Discord or any webhook when an album is imported, a download fails, an import is blocked, or a monitored artist has a new release. See [Notifications](#notifications).
- **One small container.** One process, one port, SQLite. No external database or cache.

Coming next: streaming to Subsonic apps (Feishin, Symfonium, and others), and more download clients. Flows and playlists come later.

## Use it lawfully

Offbeat comes with no music and no indexers, and hosts nothing. What it searches and downloads from is what you connect, and what you do with it is up to you and your responsibility.

- **Only download and share music you have the right to**, such as your own recordings, music in the public domain, music under a Creative Commons licence, or music whose owner allows it. In most countries, downloading or sharing copyrighted music without permission is against the law. A torrent client usually shares what it downloads.
- **Downloading is optional.** Offbeat scans, organizes, and plays the music you already have without an indexer or a download client.
- **There is no help here with getting music without permission.** Issues and discussions that ask for it are closed.
- **Support the artists you find.** Buy their music, for example on Bandcamp, and Offbeat plays that too.

## Screenshots

The artists and albums in these are made up.

| Artist | Activity |
| --- | --- |
| ![An artist page: the discography with each album's status](docs/screenshots/artist.png) | ![Activity: downloads and imports as they happen](docs/screenshots/activity.png) |
| **Library** | **Discover on a phone** |
| ![The library as a grid of artists](docs/screenshots/library.png) | <img src="docs/screenshots/discover-mobile.png" alt="Discover on a phone" width="220"> |

## What you need

- A folder for your music that Offbeat can read and write. It can be empty.
- To download music you have the right to (optional): a Usenet indexer with a Newznab API, a torrent indexer with a Torznab address (from [Jackett](https://github.com/Jackett/Jackett), for example), or [Prowlarr](https://prowlarr.com) with your indexers, a download client, and access to the folder it puts finished downloads in. For Usenet that is [SABnzbd](https://sabnzbd.org) or [NZBGet](https://nzbget.com) with a Usenet provider; for torrents [qBittorrent](https://www.qbittorrent.org), [Transmission](https://transmissionbt.com), or [Deluge](https://deluge-torrent.org). You can connect several of each.
- Internet access to MusicBrainz and the other sources of details and artwork.

## Quick start (Docker)

Images are published for `linux/amd64` and `linux/arm64` as `ghcr.io/offbeatos/offbeat`. This page describes `0.5.0-beta.4`, a test version; `latest` is still 0.4.1, which needs Lidarr. Pin a version rather than `latest` while Offbeat is pre-1.0.

With `docker run`:

```sh
docker run -d --name offbeat --restart unless-stopped \
  -p 3001:3001 \
  -e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC \
  -v "$(pwd)/config:/app/config" \
  -v /path/to/music:/music \
  -v /path/to/downloads:/downloads \
  ghcr.io/offbeatos/offbeat:0.5.0-beta.4
```

Or with Compose (the same file is in [docker-compose.yml](docker-compose.yml)):

```yaml
services:
  offbeat:
    image: ghcr.io/offbeatos/offbeat:0.5.0-beta.4
    restart: unless-stopped
    ports:
      - "3001:3001"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/app/config
      # Your music. Offbeat reads it, and imports new downloads into it.
      - /path/to/music:/music
      # Where your download client puts finished downloads. Leave out if you have none.
      # For torrents, mount one folder that holds both instead, see "Your downloads folder".
      - /path/to/downloads:/downloads
```

On Unraid, use the template instead. In the Unraid terminal, run:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-offbeat.xml \
  https://raw.githubusercontent.com/OffbeatOS/offbeat/main/unraid/offbeat.xml
```

Then go to Docker, Add Container, and pick offbeat under Template. Fill in your music share, and your downloads folder if you have a download client. The template uses `0.5.0-beta.4`, the current test version; change it in Repository to update. Containers on Unraid's default bridge network cannot find each other by name, so connect Prowlarr and SABnzbd by your server's IP address.

Then open `http://<host>:3001` and follow the setup:

1. **Account.** Create the admin account.
2. **Your music.** Enter the folder as Offbeat sees it: `/music` with the examples above. Scanning starts in the background.
3. **Downloads** (optional). Connect Prowlarr or add indexers, and connect a download client, with addresses Offbeat can reach from its container (often `http://prowlarr:9696` and `http://sabnzbd:8080` on a shared Docker network), not necessarily the ones in your browser.
4. **Last.fm** (optional). A free API key for sharper recommendations.

The first scan of a large library is slow, possibly hours, because MusicBrainz allows one request a second. You can use Offbeat meanwhile; artists appear as they are found. Later scans only look at what changed.

Everything Offbeat stores (database, encryption key, image cache, logs) lives in the config volume, so backing up Offbeat means backing up that folder.

### Your music folder

- Offbeat runs as `PUID`:`PGID`, so that user needs to read and write the music folder. Settings, Library shows each folder's state, and says what is wrong in plain words.
- **Files you already have are only renamed or moved when you ask.** Offbeat names files when it imports them, using the template in Settings, Library. Rename Files on an artist or album page gives the ones you have those names too, after showing you each new name. When a better release replaces a file, the old one goes to the recycle folder (`.offbeat-recycle` in the music folder, unless you choose another).
- **Tags are only written when you ask.** Write Tags on an artist or album page puts what your library knows (titles, artists, numbers, date, MusicBrainz ids, and a cover if you like) into FLAC and MP3 files, after showing you every change. The sound stays the same byte for byte, tags Offbeat does not know stay, and the old files go to the recycle folder. Settings, Library can do the same for files as they are imported; that is off until you turn it on.
- Artists found on disk are added with nothing monitored, so scanning never starts downloads by itself.
- Files are matched by their tags. Settings, Library lists the ones that belong to no album; choose their album yourself, or correct their tags and scan again.
- Removing an artist, an album, or single files moves files to the recycle folder, and only if you say so. Offbeat deletes music for good in one place: the Empty button of the recycle folder in Settings, Library.
- You can add more than one folder. Music Folder on an artist's page chooses where their new albums go, and can move the ones you have there too, also to another disk. Removing one in Settings makes Offbeat forget it; nothing on disk is touched.
- On Unraid, set Music in the template to your music share (for example `/mnt/user/data/media/music`), access mode Read/Write.
- Browsers play FLAC, MP3, AAC, and more directly. Anything else (ALAC in Chrome, WMA, APE) is converted to MP3 with ffmpeg as it plays.
- Playing needs the Stream permission, which Members have unless an admin turns it off.

### Your downloads folder

Your download client tells Offbeat where it put a finished download, and Offbeat moves the files into your music folder, so it needs that folder too, with write access. Torrents are not moved, see below.

- Easiest: mount the folder at the same path in both containers, and there is nothing to set.
- If the paths differ, enter both in Settings, Integrations, Download clients, for each client. For example, SABnzbd's `/config/Downloads/complete` may be Offbeat's `/downloads`.
- Give Offbeat a category of its own there (usually `music`), and do not let another app import from the same category.

**Torrents** (qBittorrent 4.3.2 or newer, Transmission, or Deluge with its Web UI) stay where they are, so they can go on being shared. Offbeat never moves, renames, or changes those files.

- When downloads and music are on the same disk, the library gets a hard link: a second name for the same file, which takes no extra room. In Docker that only works when both are inside one mounted folder (for example `/data` with `/data/torrents` and `/data/music`). Otherwise the files are copied. Files that get tags on import are always separate ones, so the shared files stay as they are, and both take up room.
- Torrents are left alone unless you choose otherwise. Per client, Offbeat can remove the ones it added once they reach a share ratio or a time, with the files they downloaded. The library keeps its own.
- A torrent Offbeat picked itself that nobody shares for 24 hours is removed, and another release is tried. You can change the time or turn this off.

## Upgrading from 0.4

Offbeat 0.4 worked through Lidarr. Offbeat now manages the library itself and does not connect to Lidarr at all. Back up the config folder first, then:

1. **Make the music mount writable** (remove `:ro`), and mount the finished downloads folder of your download client if you want Offbeat to download.
2. **Choose your music folder.** An admin is asked for it at the next sign-in. Offbeat scans it from the start, and the first scan is slow because MusicBrainz allows one request a second.
3. **Set monitoring again.** Nothing is brought over from Lidarr: artists found on disk start unmonitored, so turn on monitoring for the artists and albums you want Offbeat to keep looking for.
4. **Check Settings, Library**: what to monitor when adding, accepted qualities, upgrades, and file names. Lidarr's profiles and tags are not used.
5. **Connect Prowlarr (or add your indexers) and your download client** if you have not, and stop Lidarr from watching the same category there, or both will try to import the same downloads. You can also remove Offbeat's webhook in Lidarr.

Your files keep their names and places; only downloads Offbeat imports are named by its template. Accounts, permissions, and Discover settings stay.

## Configuration

Integrations and add behavior are configured in the web UI. Environment variables cover deployment only:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | Listen port |
| `CONFIG_DIR` | `./config` (`/app/config` in Docker) | Where state is stored |
| `BASE_URL` | none | Subpath when behind a reverse proxy, for example `/music` |
| `PUID` / `PGID` | `1000` | User and group the container runs as |
| `TZ` | `UTC` | Timezone for schedules |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` headers. Set it to `true` behind a reverse proxy, or to how many there are when several are chained (for example `2`) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. Admins read the logs in Settings, Logs; they are also in `logs/` in the config folder (at most 10 MB) and in the container's log |
| `SESSION_COOKIE` | `offbeat_session` | Session cookie name. Give each instance its own when several share a host, since browsers share cookies across ports |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg, for formats a browser cannot play. Included in the Docker image; on bare metal, install ffmpeg (4.0 or later, with libmp3lame) or point this at it |

## Sign-in options

Settings, Users, Sign-in has three ways in. Local accounts (username and password) are on by default and always work for admins.

**Reverse proxy header.** Behind Authelia, Authentik, or a similar proxy, Offbeat can trust the username the proxy sends (`Remote-User` by default).

- List your proxy's address under Trusted proxies. The header is ignored from every other address. In Docker, if the address Offbeat sees for your proxy is one that stands for every visitor (the bridge gateway, or Docker Desktop's 192.168.65.x), Offbeat trusts it only together with the shared secret below.
- Your proxy must set that header itself on every route to Offbeat, and remove it wherever it does not sign people in. A route that passes on a header the visitor made up would let anyone sign in as anyone.
- Recommended: generate a shared secret in the same settings and have your proxy send it on every request (in `X-Offbeat-Proxy-Secret` by default). Offbeat then ignores the username unless the secret comes with it, so even a misconfigured route cannot be used to sign in.
- Usernames Offbeat does not know are refused with a page asking them to see an admin. Turn on "Create accounts for new users" to add them automatically as Members who can stream and add albums. They are never made admins.
- Set Sign-out page to your proxy's sign-out address; otherwise signing out of Offbeat signs you straight back in.

**Local network auto-login** signs everyone on the addresses you list in as one chosen Member, with no password. It is off by default and never signs in as an admin. Offbeat only trusts the address of the connection itself, or the forwarded address from a trusted proxy; a request with forwarding headers from anywhere else never counts as local. In Docker, the addresses that published ports hand out for every visitor (the bridge gateway, and Docker Desktop's 192.168.65.x) never count as local either, so list your devices' own addresses, or run Offbeat with host networking.

Auto-login only answers requests addressed to Offbeat by a local name: an IP address, a name like `hoth`, a `.local`, `.lan`, or `.home.arpa` name, or the host of "Link back to Offbeat" in Settings, Notifications. That keeps a malicious web page from borrowing it through DNS rebinding.

Auto-login does not work on Docker Desktop (Windows and macOS): it hands every visitor to the container from the same address, so Offbeat cannot tell your devices apart and never treats them as local. Use it with Docker on Linux (including Unraid), where each device's own address comes through, or on bare metal.

## Notifications

Settings, Notifications sends alerts to Discord or to any URL (a generic webhook) when an album is imported, a download fails, an import is blocked, or a monitored artist has a new release. Each channel chooses its events and has a Send Test button. Set "Link back to Offbeat" to the address you open Offbeat at, and messages link to the album or artist. Failed sends are retried a few times and logged under Recent deliveries; they never hold anything else up.

A new release is reported once, when it appears on MusicBrainz for a monitored artist. The albums an artist already has when you add them do not count, so adding an artist does not flood your channel.

The generic webhook POSTs this JSON (`version` changes only when a field is removed or changes meaning; new fields may appear without it):

```json
{
  "version": 1,
  "event": "album-imported",
  "title": "Album imported",
  "message": "Low Tide by Paper Lanterns",
  "url": "https://offbeat.example.com/album/<release group MBID>",
  "artist": { "mbid": "<artist MBID>", "name": "Paper Lanterns" },
  "album": { "mbid": "<release group MBID>", "title": "Low Tide" },
  "reason": null,
  "occurredAt": "2026-09-28T18:27:03.000Z"
}
```

- `event` is `album-imported`, `download-failed`, `import-blocked`, `new-release`, or `test` (Send Test).
- `url` is null until "Link back to Offbeat" is set; `artist`, `album`, and `reason` can be null, and `reason` says why for failures and blocked imports.
- With a signing secret, each request has an `X-Offbeat-Signature: sha256=<hex>` header: the HMAC-SHA256 of the raw request body, keyed with the secret. Compare it in constant time before trusting the body.
- Answer with any 2xx. A 4xx (other than 408 or 429) is not retried; anything else is, a few times.

## Locked out?

Offbeat has a small admin command for when nobody can sign in. It works while Offbeat is running.

In Docker (`offbeat` is the container name from the examples above):

```sh
docker exec -it offbeat offbeat reset-password <username>
docker exec -it offbeat offbeat list-users
docker exec -it offbeat offbeat make-admin <username>
```

On bare metal, from the Offbeat folder, as the user that runs Offbeat and with the same `CONFIG_DIR`:

```sh
CONFIG_DIR=/path/to/config npm run --silent offbeat -- reset-password <username>
```

- `reset-password` prints a temporary password once. It works for 7 days, signs that user out everywhere, and they choose their own at next sign-in. Admins can do the same for other users in Settings, Users.
- `list-users` shows everyone who can sign in, with their role.
- `make-admin` makes a user an admin, for when the only admin account is lost.

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md): it covers setup, the checks CI runs, and the project's working agreements. Questions and ideas go to [Discussions](https://github.com/OffbeatOS/offbeat/discussions); security problems go through [SECURITY.md](SECURITY.md).

- [Roadmap](ROADMAP.md)
- [Architecture](docs/architecture.md)
- [Design system and mockups](docs/design/README.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)

## License

[MIT](LICENSE)
