import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** Settings edited in the UI. `value` is JSON, or ciphertext when `encrypted` is set. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  encrypted: integer('encrypted', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .default(sql`(unixepoch())`),
});

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /** Unique regardless of case; see the migration's `COLLATE NOCASE`. */
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['admin', 'user'] }).notNull().default('user'),
  /** JSON array of permission names; admins implicitly have all of them. */
  permissions: text('permissions').notNull().default('[]'),
  lastfmUsername: text('lastfm_username'),
  listenbrainzUsername: text('listenbrainz_username'),
  /** Last request with a valid session (updated at most every few minutes); null until they first sign in. */
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
  /** Set by an admin adding the user or resetting their password: they choose their own at next sign-in. */
  mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull().default(false),
  /** A temporary password stops working after this (an unused invite should not stay valid forever). */
  temporaryPasswordExpiresAt: integer('temporary_password_expires_at', { mode: 'timestamp' }),
  /** JSON DiscoverPreferences (default mode, section order); `{}` means the defaults. */
  discoverPrefs: text('discover_prefs').notNull().default('{}'),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .default(sql`(unixepoch())`),
});

/**
 * Cached copy of Lidarr's artist list, so the Library renders instantly and
 * survives Lidarr being down. Replaced wholesale on each sync.
 */
export const libraryArtists = sqliteTable(
  'library_artists',
  {
    lidarrId: integer('lidarr_id').primaryKey(),
    mbid: text('mbid').notNull(),
    name: text('name').notNull(),
    /** Lidarr's sort name, so "The Cure" sorts under C. */
    sortName: text('sort_name').notNull(),
    monitored: integer('monitored', { mode: 'boolean' }).notNull(),
    addedAt: integer('added_at', { mode: 'timestamp' }).notNull(),
    albumCount: integer('album_count').notNull().default(0),
    trackCount: integer('track_count').notNull().default(0),
    trackFileCount: integer('track_file_count').notNull().default(0),
    sizeOnDisk: integer('size_on_disk').notNull().default(0),
    /** Monitored albums with no files, from Lidarr's wanted/missing list. */
    missingAlbums: integer('missing_albums').notNull().default(0),
    genres: text('genres').notNull().default('[]'),
    /** Lidarr MediaCover path, including its lastWrite stamp. Needs the API key to fetch. */
    imagePath: text('image_path'),
    /** Public fallback (fanart.tv and similar) when Lidarr has no local copy. */
    imageRemoteUrl: text('image_remote_url'),
  },
  (table) => [index('library_artists_mbid_idx').on(table.mbid)],
);

/** Last run of each background job, for status display and staleness checks. */
export const jobs = sqliteTable('jobs', {
  name: text('name').primaryKey(),
  lastRunAt: integer('last_run_at', { mode: 'timestamp' }),
  lastSuccessAt: integer('last_success_at', { mode: 'timestamp' }),
  error: text('error'),
});

/**
 * MusicBrainz responses, keyed by request path. MusicBrainz allows one
 * request per second, so everything is cached and served stale on failure.
 */
export const musicbrainzCache = sqliteTable('musicbrainz_cache', {
  path: text('path').primaryKey(),
  body: text('body').notNull(),
  fetchedAt: integer('fetched_at', { mode: 'timestamp' }).notNull(),
});

/** Who asked Offbeat to add what, so Lidarr adds can be attributed to users. */
export const requests = sqliteTable(
  'requests',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Who asked, as their username then, so the request stays attributed after the user is removed. */
    requestedBy: text('requested_by'),
    artistMbid: text('artist_mbid').notNull(),
    albumMbid: text('album_mbid'),
    lidarrArtistId: integer('lidarr_artist_id'),
    lidarrAlbumId: integer('lidarr_album_id'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [index('requests_user_id_idx').on(table.userId)],
);

/** Login sessions. `id` is the SHA-256 of the cookie token, so a leaked database cannot be replayed. */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [index('sessions_user_id_idx').on(table.userId)],
);

/**
 * Upstream data for discovery (similar artists, popularity, tags, listening
 * stats, Lidarr lookups), keyed by source and request. Served stale when a
 * source is down, and refreshed after a per-kind age.
 */
export const sourceCache = sqliteTable('source_cache', {
  key: text('key').primaryKey(),
  body: text('body').notNull(),
  fetchedAt: integer('fetched_at', { mode: 'timestamp' }).notNull(),
});

/** Each user's latest recommendations per mode, so Discover renders instantly. */
export const recommendations = sqliteTable(
  'recommendations',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mode: text('mode', { enum: ['safer', 'balanced', 'deeper'] }).notNull(),
    /** JSON: the recommendation list and how it was made. */
    payload: text('payload').notNull(),
    generatedAt: integer('generated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.mode] })],
);

/**
 * Thumbs up or down on a recommended artist. Its genres at the time feed the
 * user's tag weights; a thumbs down also keeps the artist out of future picks.
 */
export const feedback = sqliteTable(
  'feedback',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    artistMbid: text('artist_mbid').notNull(),
    /** The artist's name when rated, for the Hidden list in Settings, Discovery. */
    name: text('name').notNull().default(''),
    /** 1 for thumbs up, -1 for thumbs down. */
    value: integer('value').notNull(),
    /** JSON array of the artist's genres when rated. */
    genres: text('genres').notNull().default('[]'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [primaryKey({ columns: [table.userId, table.artistMbid] })],
);

/** Artists and tags a user never wants recommended. */
export const blocklist = sqliteTable(
  'blocklist',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['artist', 'tag'] }).notNull(),
    /** The artist's MBID, or the tag in lower case. */
    key: text('key').notNull(),
    /** What to show: the artist's name, or the tag as written. */
    name: text('name').notNull(),
    /** Where it was blocked from: discover, search, or settings. */
    source: text('source', { enum: ['discover', 'search', 'settings', 'tag'] }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [uniqueIndex('blocklist_user_kind_key').on(table.userId, table.kind, table.key)],
);

/** Recent notification deliveries (Settings, Notifications). Only the latest few hundred are kept. */
export const deliveries = sqliteTable(
  'deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    channel: text('channel', { enum: ['discord', 'webhook'] }).notNull(),
    event: text('event').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    status: text('status', { enum: ['delivered', 'retrying', 'failed'] }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [index('deliveries_created_idx').on(table.createdAt)],
);

/**
 * What each user played in Offbeat, for Discover seeds, Now Playing's
 * History, and ListenBrainz. Recorded once a track has been listened to for
 * half its length or 4 minutes; details come from Lidarr, not the browser.
 */
export const plays = sqliteTable(
  'plays',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    trackFileId: integer('track_file_id').notNull(),
    title: text('title').notNull(),
    artistName: text('artist_name').notNull(),
    artistMbid: text('artist_mbid'),
    albumTitle: text('album_title').notNull(),
    /** Release group MBID. */
    albumMbid: text('album_mbid'),
    recordingMbid: text('recording_mbid'),
    durationMs: integer('duration_ms'),
    mimeType: text('mime_type').notNull(),
    playedAt: integer('played_at', { mode: 'timestamp' }).notNull(),
    /** When ListenBrainz accepted it; null when not submitted (or not yet). */
    listenbrainzAt: integer('listenbrainz_at', { mode: 'timestamp' }),
  },
  (table) => [index('plays_user_played_idx').on(table.userId, table.playedAt)],
);

/** Releases Offbeat sent to a download client itself, followed until they are done. */
export const downloads = sqliteTable(
  'downloads',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** The download client's own id for the job. */
    jobId: text('job_id').notNull(),
    /** Release group MBID. */
    albumMbid: text('album_mbid').notNull(),
    albumTitle: text('album_title').notNull(),
    artistMbid: text('artist_mbid').notNull(),
    artistName: text('artist_name').notNull(),
    releaseTitle: text('release_title').notNull(),
    indexer: text('indexer').notNull(),
    quality: text('quality').notNull(),
    /**
     * `completed`: downloaded, waiting to be imported. `blocked`: downloaded, but it could not be
     * imported by itself (see `error`). `removed`: taken out of the download client. `imported`: in the library.
     * `dismissed`: failed, and someone has seen it or tried another release.
     */
    status: text('status', { enum: ['active', 'completed', 'blocked', 'failed', 'removed', 'imported', 'dismissed'] })
      .notNull()
      .default('active'),
    /** FoundRelease id, for the blocklist. */
    releaseId: text('release_id').notNull().default(''),
    /** Picked by Offbeat itself, not by a person. */
    automatic: integer('automatic', { mode: 'boolean' }).notNull().default(false),
    /** Why it failed or could not be imported. */
    error: text('error'),
    /** Where the finished files are, as the download client sees the path. */
    path: text('path'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Their username then, so it stays attributed after the user is removed. */
    requestedBy: text('requested_by'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
  },
  (table) => [index('downloads_status_idx').on(table.status), index('downloads_job_idx').on(table.jobId)],
);

// Offbeat's own library -------------------------------------------------------

/** Folders the library lives in, as Offbeat sees them. */
export const rootFolders = sqliteTable('root_folders', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  path: text('path').notNull().unique(),
});

/** Artists in the library, whether or not they have files yet. */
export const musicArtists = sqliteTable('music_artists', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mbid: text('mbid').notNull().unique(),
  name: text('name').notNull(),
  sortName: text('sort_name').notNull(),
  disambiguation: text('disambiguation'),
  overview: text('overview'),
  /** JSON array. */
  genres: text('genres').notNull().default('[]'),
  /** Public artwork addresses, fetched through the image proxy. */
  imageUrl: text('image_url'),
  bannerUrl: text('banner_url'),
  /** Where new files go; null until the first import picks a folder. */
  path: text('path'),
  monitored: integer('monitored', { mode: 'boolean' }).notNull(),
  /** Whether releases that appear later are monitored too. */
  monitorNew: integer('monitor_new', { mode: 'boolean' }).notNull().default(true),
  addedAt: integer('added_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  /** Last successful metadata refresh; null until the first. */
  refreshedAt: integer('refreshed_at', { mode: 'timestamp' }),
});

export const musicAlbums = sqliteTable(
  'music_albums',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    artistId: integer('artist_id').notNull().references(() => musicArtists.id, { onDelete: 'cascade' }),
    /** Release group MBID. */
    mbid: text('mbid').notNull().unique(),
    title: text('title').notNull(),
    /** MusicBrainz primary type, and a JSON array of secondary ones. */
    type: text('type'),
    secondaryTypes: text('secondary_types').notNull().default('[]'),
    /** YYYY, YYYY-MM, or YYYY-MM-DD, as MusicBrainz has it. */
    releaseDate: text('release_date'),
    /** The edition whose track list is in `music_tracks`; null until tracks are loaded. */
    releaseMbid: text('release_mbid'),
    monitored: integer('monitored', { mode: 'boolean' }).notNull(),
    addedAt: integer('added_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    /** Last automatic search of the indexers. */
    searchedAt: integer('searched_at', { mode: 'timestamp' }),
  },
  (table) => [index('music_albums_artist_idx').on(table.artistId)],
);

/** One audio file in a root folder. Its id is what `/stream/:trackFileId` and `plays` use. */
export const musicFiles = sqliteTable(
  'music_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    artistId: integer('artist_id').references(() => musicArtists.id, { onDelete: 'set null' }),
    /** Null when the file could not be matched to an album. */
    albumId: integer('album_id').references(() => musicAlbums.id, { onDelete: 'set null' }),
    path: text('path').notNull().unique(),
    size: integer('size').notNull(),
    /** Milliseconds, to notice changes without reading tags again. */
    modifiedAt: integer('modified_at').notNull(),
    /** A ReleaseQuality. */
    quality: text('quality').notNull().default('unknown'),
    codec: text('codec'),
    bitrate: integer('bitrate'),
    sampleRate: integer('sample_rate'),
    bitDepth: integer('bit_depth'),
    channels: integer('channels'),
    /** What its tags say (JSON), for matching and for showing files that did not match. */
    tags: text('tags').notNull().default('{}'),
    addedAt: integer('added_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => [index('music_files_album_idx').on(table.albumId)],
);

export const musicTracks = sqliteTable(
  'music_tracks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    albumId: integer('album_id').notNull().references(() => musicAlbums.id, { onDelete: 'cascade' }),
    recordingMbid: text('recording_mbid'),
    title: text('title').notNull(),
    medium: integer('medium').notNull().default(1),
    /** Order on the medium, from 1. */
    position: integer('position').notNull(),
    /** As printed, for example A1. */
    number: text('number').notNull(),
    durationMs: integer('duration_ms'),
    fileId: integer('file_id').references(() => musicFiles.id, { onDelete: 'set null' }),
  },
  (table) => [index('music_tracks_album_idx').on(table.albumId), index('music_tracks_file_idx').on(table.fileId)],
);

/** What happened to albums, for Activity and notifications. */
export const musicHistory = sqliteTable(
  'music_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    event: text('event', { enum: ['grabbed', 'imported', 'upgraded', 'failed'] }).notNull(),
    albumMbid: text('album_mbid').notNull(),
    albumTitle: text('album_title').notNull(),
    artistMbid: text('artist_mbid').notNull(),
    artistName: text('artist_name').notNull(),
    downloadId: integer('download_id').references(() => downloads.id, { onDelete: 'set null' }),
    detail: text('detail'),
    at: integer('at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => [index('music_history_at_idx').on(table.at)],
);

/** Releases that failed, so automatic searches never pick them again. */
export const releaseBlocklist = sqliteTable(
  'release_blocklist',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    albumMbid: text('album_mbid').notNull(),
    /** FoundRelease id. */
    releaseId: text('release_id').notNull(),
    releaseTitle: text('release_title').notNull(),
    reason: text('reason').notNull(),
    at: integer('at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => [uniqueIndex('release_blocklist_key').on(table.albumMbid, table.releaseId)],
);
