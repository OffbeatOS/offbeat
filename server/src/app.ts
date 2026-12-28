import Fastify, { type FastifyServerOptions } from 'fastify';
import { Activity, type ActivityOptions } from './activity/activity.js';
import { type ApiRouteInfo, api } from './api/index.js';
import { findDockerStandIns } from './auth/sign-in.js';
import { Catalog, type CatalogOptions } from './catalog/catalog.js';
import { Downloads } from './downloads/downloads.js';
import { Importer, type ImporterOptions } from './downloads/importer.js';
import { AlbumSearches, type AcquisitionOptions } from './music/acquisition.js';
import type { Metadata, MusicFileStore } from './music/contracts.js';
import { loadDownloadPath } from './music/options.js';
import { Finder } from './finder/finder.js';
import { prowlarrClientFor } from './integrations/prowlarr/settings.js';
import { sabnzbdFor } from './integrations/sabnzbd/settings.js';
import { Discovery, type DiscoveryOptions } from './discovery/discovery.js';
import type { LoginLimiter } from './auth/login-limiter.js';
import type { Config } from './config.js';
import { SecretBox } from './crypto/secret-box.js';
import type { Db } from './db/index.js';
import { ArtworkCache } from './library/artwork.js';
import { ImageUrls } from './library/image-urls.js';
import type { LastfmClient } from './integrations/lastfm/client.js';
import { lastfmClientFor } from './integrations/lastfm/settings.js';
import { currentClient } from './integrations/lidarr/settings.js';
import { Notifier, type NotifierOptions } from './notifications/notifier.js';
import { MusicFiles } from './library/music-files.js';
import type { Metadata } from './music/contracts.js';
import { FileStore, type FileStoreOptions } from './music/files.js';
import { Transcoder } from './streaming/transcoder.js';
import { Plays, type PlaysOptions } from './listening/plays.js';
import { Previews } from './previews/previews.js';
import { DeezerClient } from './integrations/deezer/client.js';
import { ListenBrainzClient } from './integrations/listenbrainz/client.js';
import { MUSICBRAINZ_URL, MusicBrainzClient } from './integrations/musicbrainz/client.js';
import { Library } from './library/library.js';
import { SettingsStore } from './settings/store.js';
import { registerWeb } from './web.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    settings: SettingsStore;
    library: Library;
    artwork: ArtworkCache;
    imageUrls: ImageUrls;
    catalog: Catalog;
    activity: Activity;
    discovery: Discovery;
    notifier: Notifier;
    musicFiles: MusicFiles;
    /** Scanning, importing, and recycling (`music/files.ts`). */
    fileStore: FileStore;
    transcoder: Transcoder;
    plays: Plays;
    previews: Previews;
    finder: Finder;
    downloads: Downloads;
    importer: Importer;
    acquisition: AlbumSearches;
    /** Listening and similarity sources. Last.fm is null until an admin connects it. */
    sources: { lastfm: () => LastfmClient | null; listenbrainz: ListenBrainzClient };
  }
}

/** Stands in until the MusicBrainz side of the library is wired up: files are read, but not matched. */
const unavailable = () => Promise.reject(new Error('Library metadata is not available'));
const noMetadata: Metadata = {
  start() {},
  stop() {},
  ensureArtist: unavailable,
  ensureAlbum: unavailable,
  useRelease: unavailable,
  identify: unavailable,
  onNewAlbums: null,
};

export interface AppOptions {
  config: Pick<Config, 'baseUrl' | 'trustProxy' | 'logLevel'> & Partial<Pick<Config, 'sessionCookie' | 'ffmpegPath'>>;
  db: Db;
  /** Contents of `secret.key`; encrypts stored credentials. */
  secretKey: Buffer;
  /** Where proxied artwork is cached (config/cache/images). */
  imageCacheDir: string;
  /** Size cap for that cache; least recently used images are evicted past it. */
  imageCacheBytes?: number;
  /** Directory holding the built Angular app, or null to serve only the API. */
  webRoot: string | null;
  logger?: FastifyServerOptions['logger'];
  /** Override in tests to exercise throttling without real time passing. */
  loginLimiter?: LoginLimiter;
  /** Override in tests so unreachable upstreams fail fast. */
  upstreamTimeoutMs?: number;
  /** Override in tests to point at a fake MusicBrainz without the 1 request per second pacing. */
  musicbrainz?: { url: string; minTimeMs: number };
  catalog?: CatalogOptions;
  activity?: ActivityOptions;
  /** Override in tests to point at fake Last.fm and ListenBrainz servers. */
  sources?: { lastfmUrl?: string; listenbrainzUrl?: string; listenbrainzLabsUrl?: string; deezerUrl?: string };
  discovery?: DiscoveryOptions;
  notifications?: NotifierOptions;
  acquisition?: AcquisitionOptions;
  importer?: ImporterOptions;
  /** Override in tests to stand in for MusicBrainz lookups and the disk. */
  music?: { metadata?: Pick<Metadata, 'ensureAlbum'>; files?: Pick<MusicFileStore, 'importDownload'> };
  plays?: PlaysOptions;
  files?: FileStoreOptions;
  /** Override in tests. */
  metadata?: Metadata;
  /** Filled with every API route and its access config (for tests). */
  routeTable?: ApiRouteInfo[];
}

export async function buildApp({
  config,
  db,
  secretKey,
  imageCacheDir,
  imageCacheBytes,
  webRoot,
  logger,
  loginLimiter,
  upstreamTimeoutMs,
  musicbrainz = { url: MUSICBRAINZ_URL, minTimeMs: 1100 },
  catalog = {},
  activity = {},
  sources = {},
  discovery = {},
  notifications = {},
  acquisition = {},
  importer = {},
  music = {},
  plays = {},
  files = {},
  metadata = noMetadata,
  routeTable,
}: AppOptions) {
  const app = Fastify({
    logger: logger ?? { level: config.logLevel },
    trustProxy: config.trustProxy,
  });

  app.decorate('db', db);
  const settings = new SettingsStore(db, new SecretBox(secretKey));
  app.decorate('settings', settings);
  app.decorate('sources', {
    lastfm: () => lastfmClientFor(settings, sources.lastfmUrl, upstreamTimeoutMs),
    listenbrainz: new ListenBrainzClient({
      url: sources.listenbrainzUrl,
      labsUrl: sources.listenbrainzLabsUrl,
      timeoutMs: upstreamTimeoutMs,
    }),
  });
  const artwork = new ArtworkCache(imageCacheDir, app.log, imageCacheBytes);
  app.decorate('artwork', artwork);
  const imageUrls = new ImageUrls(secretKey);
  app.decorate('imageUrls', imageUrls);
  app.decorate(
    'library',
    new Library(db, settings, app.log, upstreamTimeoutMs, (ids) => {
      for (const id of ids) void artwork.removeArtist(id);
    }),
  );

  // One client, so MusicBrainz's one request per second holds across every caller.
  const musicbrainzClient = new MusicBrainzClient(db, app.log, musicbrainz.url, musicbrainz.minTimeMs);
  app.decorate(
    'catalog',
    new Catalog(
      db,
      settings,
      app.library,
      musicbrainzClient,
      imageUrls,
      app.log,
      { timeoutMs: upstreamTimeoutMs, ...catalog },
    ),
  );

  // Downloads for an album, from the indexers set up in Prowlarr.
  const sabnzbd = () => sabnzbdFor(settings, upstreamTimeoutMs);
  app.decorate(
    'finder',
    new Finder(() => prowlarrClientFor(settings, upstreamTimeoutMs), () => sabnzbd() !== null, musicbrainzClient, app.log),
  );
  app.decorate('downloads', new Downloads(db, sabnzbd, app.finder, imageUrls, app.log));

  // Audio comes from the root folders, by the ids the library gives its files.
  app.decorate('musicFiles', new MusicFiles(db));
  app.decorate('fileStore', new FileStore(db, settings, metadata, app.log, files));
  app.addHook('onReady', async () => app.fileStore.start());
  app.addHook('onClose', async () => app.fileStore.stop());

  app.decorate('importer', new Importer(db, app.downloads, music.files ?? app.fileStore, music.metadata ?? metadata, () => loadDownloadPath(settings), app.log, importer));
  app.decorate(
    'acquisition',
    new AlbumSearches(
      db,
      settings,
      app.finder,
      app.downloads,
      () => sabnzbd() !== null && prowlarrClientFor(settings) !== null,
      app.log,
      acquisition,
    ),
  );
  app.addHook('onReady', async () => app.acquisition.start());
  app.addHook('onClose', async () => {
    app.acquisition.stop();
    app.importer.stop();
  });

  app.decorate(
    'activity',
    new Activity(
      db,
      app.catalog,
      app.downloads,
      app.importer,
      app.acquisition,
      music.metadata ?? metadata,
      musicbrainzClient,
      imageUrls,
      app.log,
      activity,
    ),
  );
  // Polling runs for the life of the app, so no caller can forget to start it.
  app.addHook('onReady', async () => {
    if (activity.autoStart !== false) app.activity.start();
  });
  app.addHook('onClose', async () => app.activity.stop());

  // Plays in Offbeat: History, Discover seeds, and ListenBrainz for users who add their token.
  // Previews of artists not in the library, from Deezer, matched against MusicBrainz.
  app.decorate('previews', new Previews(db, new DeezerClient(sources.deezerUrl), musicbrainzClient, imageUrls, app.log));

  app.decorate('plays', new Plays(db, settings, imageUrls, app.sources.listenbrainz, app.log, plays));
  app.addHook('onReady', async () => app.plays.start());
  app.addHook('onClose', async () => app.plays.stop());

  app.decorate(
    'discovery',
    new Discovery(
      db,
      app.library,
      {
        lastfm: app.sources.lastfm,
        listenbrainz: app.sources.listenbrainz,
        lidarr: currentClient(settings),
        musicbrainz: musicbrainzClient,
        plays: app.plays,
      },
      imageUrls,
      app.log,
      discovery,
    ),
  );
  // The daily refresh runs for the life of the app.
  app.addHook('onReady', async () => app.discovery.start());

  app.decorate('transcoder', new Transcoder(config.ffmpegPath ?? 'ffmpeg', app.log));

  // Discord and generic webhooks: fed by downloads, and by albums that newly appear.
  app.decorate('notifier', new Notifier(db, settings, app.log, notifications));
  app.downloads.subscribe((event) => app.notifier.noticeDownload(event));
  app.addHook('onReady', async () => app.notifier.start());
  app.addHook('onClose', async () => app.notifier.stop());
  app.addHook('onClose', async () => app.discovery.stop());

  // Docker addresses that stand for anyone never count as the local network (auth/network.ts).
  await findDockerStandIns();

  await app.register(api, {
    prefix: `${config.baseUrl}/api/v1`,
    baseUrl: config.baseUrl,
    sessionCookie: config.sessionCookie,
    loginLimiter,
    upstreamTimeoutMs,
    lastfmUrl: sources.lastfmUrl,
    routeTable,
  });

  if (webRoot) {
    await registerWeb(app, webRoot, config.baseUrl);
  }

  return app;
}
