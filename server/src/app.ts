import type { LogLevel } from '@offbeat/shared';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { Activity, type ActivityOptions } from './activity/activity.js';
import { type ApiRouteInfo, api } from './api/index.js';
import { findDockerStandIns } from './auth/sign-in.js';
import { Catalog } from './catalog/catalog.js';
import { DownloadClients } from './downloads/clients.js';
import { discardFiles, isApart } from './downloads/discard.js';
import { Downloads, type DownloadsOptions } from './downloads/downloads.js';
import { Seeding } from './downloads/seeding.js';
import { Importer, type ImporterOptions } from './downloads/importer.js';
import { AlbumSearches, type AcquisitionOptions } from './music/acquisition.js';
import type { Metadata, MusicFileStore } from './music/contracts.js';
import { Finder } from './finder/finder.js';
import { loadReleaseOptions } from './finder/options.js';
import { Indexers, type IndexersOptions } from './indexers/indexers.js';
import { NewPosts, type NewPostsOptions } from './indexers/new-posts.js';
import { Discovery, type DiscoveryOptions } from './discovery/discovery.js';
import type { LoginLimiter } from './auth/login-limiter.js';
import type { Config } from './config.js';
import { SecretBox } from './crypto/secret-box.js';
import type { Db } from './db/index.js';
import { ArtworkCache } from './library/artwork.js';
import { ReleaseCalendar } from './library/calendar.js';
import { OtherCovers } from './library/other-covers.js';
import { LogStore } from './logs.js';
import { ImageUrls } from './library/image-urls.js';
import type { LastfmClient } from './integrations/lastfm/client.js';
import { lastfmClientFor } from './integrations/lastfm/settings.js';
import { Notifier, type NotifierOptions } from './notifications/notifier.js';
import { MusicFiles } from './library/music-files.js';
import { FileStore, type FileStoreOptions } from './music/files.js';
import { Transcoder } from './streaming/transcoder.js';
import { Plays, type PlaysOptions } from './listening/plays.js';
import { Previews } from './previews/previews.js';
import { DeezerClient } from './integrations/deezer/client.js';
import { ListenBrainzClient } from './integrations/listenbrainz/client.js';
import { MUSICBRAINZ_URL, MusicBrainzClient } from './integrations/musicbrainz/client.js';
import { Library } from './library/library.js';
import { Lists, type ListsOptions } from './lists/lists.js';
import { WantedAlbums } from './library/wanted.js';
import { ArtistInfo } from './library/artist-info.js';
import { WikipediaClient } from './integrations/wikipedia/client.js';
import { MusicMetadata, type MusicMetadataOptions } from './music/metadata.js';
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
    metadata: MusicMetadata;
    activity: Activity;
    discovery: Discovery;
    notifier: Notifier;
    musicFiles: MusicFiles;
    /** Scanning, importing, and recycling (`music/files.ts`). */
    fileStore: FileStore;
    musicbrainz: MusicBrainzClient;
    transcoder: Transcoder;
    plays: Plays;
    previews: Previews;
    /** Prowlarr and the indexers added in Offbeat. */
    indexers: Indexers;
    newPosts: NewPosts;
    finder: Finder;
    downloadClients: DownloadClients;
    downloads: Downloads;
    /** Takes torrents out of their client once they were shared enough. */
    seeding: Seeding;
    importer: Importer;
    acquisition: AlbumSearches;
    wanted: WantedAlbums;
    lists: Lists;
    calendar: ReleaseCalendar;
    logs: LogStore;
    logLevelName: LogLevel;
    otherCovers: OtherCovers;
    /** Listening and similarity sources. Last.fm is null until an admin connects it. */
    sources: { lastfm: () => LastfmClient | null; listenbrainz: ListenBrainzClient };
  }
}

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
  /** Keeps what the logger writes for Settings, Logs. */
  logs?: LogStore;
  /** Override in tests to exercise throttling without real time passing. */
  loginLimiter?: LoginLimiter;
  /** Override in tests so unreachable upstreams fail fast. */
  upstreamTimeoutMs?: number;
  /** Override in tests to point at a fake MusicBrainz without the 1 request per second pacing. */
  musicbrainz?: { url: string; minTimeMs: number };
  metadata?: MusicMetadataOptions;
  /** Override in tests to record searches of the indexers instead of making them. */
  searchAlbums?: (albumIds: number[]) => void;
  activity?: ActivityOptions;
  /** Override in tests to point at fake servers. */
  sources?: {
    lastfmUrl?: string;
    listenbrainzUrl?: string;
    listenbrainzLabsUrl?: string;
    deezerUrl?: string;
    wikipediaUrl?: string;
    wikidataUrl?: string;
  };
  discovery?: DiscoveryOptions;
  notifications?: NotifierOptions;
  acquisition?: AcquisitionOptions;
  importer?: ImporterOptions;
  downloads?: DownloadsOptions;
  indexers?: IndexersOptions & NewPostsOptions;
  lists?: ListsOptions;
  /** Override in tests to stand in for MusicBrainz lookups and the disk. */
  music?: { metadata?: Pick<Metadata, 'ensureAlbum'>; library?: Metadata; files?: Pick<MusicFileStore, 'importDownload'> };
  plays?: PlaysOptions;
  files?: FileStoreOptions;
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
  logs = new LogStore(),
  loginLimiter,
  upstreamTimeoutMs,
  musicbrainz = { url: MUSICBRAINZ_URL, minTimeMs: 1100 },
  metadata = {},
  searchAlbums,
  activity = {},
  sources = {},
  discovery = {},
  notifications = {},
  acquisition = {},
  importer = {},
  downloads = {},
  indexers = {},
  lists = {},
  music = {},
  plays = {},
  files = {},
  routeTable,
}: AppOptions) {
  const proxies = config.trustProxy;
  const app = Fastify({
    logger: logger ?? { level: config.logLevel, stream: logs },
    trustProxy: proxies !== false && ((_address: string, hop: number) => hop < proxies),
  });

  app.decorate('db', db);
  app.decorate('logs', logs);
  app.decorate('logLevelName', config.logLevel);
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
  const deezer = new DeezerClient(sources.deezerUrl);
  app.decorate('otherCovers', new OtherCovers(db, deezer, app.log));
  const artwork = new ArtworkCache(imageCacheDir, app.log, imageCacheBytes, (mbid) => app.otherCovers.find(mbid));
  app.decorate('artwork', artwork);
  const imageUrls = new ImageUrls(secretKey);
  app.decorate('imageUrls', imageUrls);
  app.decorate('library', new Library(db, () => app.fileStore.scanStatus()));

  // One client, so MusicBrainz's one request per second holds across every caller.
  const musicbrainzClient = new MusicBrainzClient(db, app.log, musicbrainz.url, musicbrainz.minTimeMs);
  const artistInfo = new ArtistInfo(db, deezer, new WikipediaClient(sources.wikipediaUrl, sources.wikidataUrl), app.log);
  app.decorate('metadata', new MusicMetadata(db, musicbrainzClient, artistInfo, app.log, metadata));
  app.addHook('onReady', async () => app.metadata.start());
  app.addHook('onClose', async () => app.metadata.stop());
  app.decorate(
    'catalog',
    new Catalog(db, settings, app.library, app.metadata, musicbrainzClient, artistInfo, imageUrls, (ids) => (searchAlbums ? searchAlbums(ids) : app.acquisition.search(ids)), app.log),
  );

  // Downloads for an album, from Prowlarr and the indexers added in Offbeat.
  const clients = new DownloadClients(settings, upstreamTimeoutMs);
  app.decorate('downloadClients', clients);
  app.decorate('indexers', new Indexers(settings, app.log, { timeoutMs: upstreamTimeoutMs, ...indexers }));
  const downloadable = () => (['usenet', 'torrent'] as const).filter((protocol) => clients.ready(protocol).length > 0);
  app.decorate('finder', new Finder(app.indexers, downloadable, musicbrainzClient, () => loadReleaseOptions(settings)));
  app.decorate(
    'downloads',
    new Downloads(db, clients, app.finder, imageUrls, (what) => discardFiles(what, app.fileStore), settings, app.log, downloads),
  );
  app.decorate('seeding', new Seeding(db, clients, app.downloads, (remote, map) => isApart(remote, map, app.fileStore.folders), app.log));
  app.addHook('onReady', async () => app.seeding.start());
  app.addHook('onClose', async () => app.seeding.stop());

  // Audio comes from the root folders, by the ids the library gives its files.
  app.decorate('musicFiles', new MusicFiles(db));
  app.decorate('musicbrainz', musicbrainzClient);
  app.decorate('fileStore', new FileStore(db, settings, music.library ?? app.metadata, app.log, {
      ...(music.library ? {} : { editions: (mbid: string) => app.metadata.editions(mbid) }),
      fetchCover: (mbid) => artwork.remote(`https://coverartarchive.org/release-group/${mbid}/front-500`),
      ...files,
    }));
  app.addHook('onReady', async () => app.fileStore.start());
  app.addHook('onClose', async () => app.fileStore.stop());

  app.decorate('importer', new Importer(app.downloads, music.files ?? app.fileStore, music.metadata ?? music.library ?? app.metadata, (clientId) => clients.pathMap(clientId), app.log, importer));
  app.decorate(
    'acquisition',
    new AlbumSearches(
      db,
      settings,
      app.finder,
      app.downloads,
      () => downloadable().length > 0 && app.indexers.connected(),
      app.log,
      acquisition,
    ),
  );
  if (!searchAlbums) app.catalog.whyNotSearch = (id) => app.acquisition.refusal(id);
  app.decorate('wanted', new WantedAlbums(db, settings, app.acquisition, imageUrls));
  app.decorate('calendar', new ReleaseCalendar(db, settings, app.library, imageUrls));
  app.decorate(
    'lists',
    new Lists(
      db,
      settings,
      {
        library: app.library,
        catalog: app.catalog,
        metadata: app.metadata,
        clients: { ...app.sources, musicbrainz: musicbrainzClient },
        editor: app.fileStore.editor,
        rootFolders: () => app.fileStore.folders.list(),
        searchInTurn: (ids) => (searchAlbums ? searchAlbums(ids) : app.acquisition.searchInTurn(ids)),
      },
      app.log,
      { timeoutMs: upstreamTimeoutMs, ...lists },
    ),
  );
  app.addHook('onReady', async () => app.lists.start());
  app.addHook('onClose', async () => app.lists.stop());
  app.metadata.onNewAlbums = (ids) => {
    app.lists.noteNewAlbums(ids);
    app.acquisition.newAlbums(ids);
  };
  app.addHook('onReady', async () => app.acquisition.start());
  app.addHook('onClose', async () => {
    app.acquisition.stop();
    app.importer.stop();
  });
  app.decorate(
    'newPosts',
    new NewPosts(db, settings, app.indexers, app.finder, app.acquisition, music.metadata ?? music.library ?? app.metadata, musicbrainzClient, app.log, indexers),
  );
  app.addHook('onReady', async () => app.newPosts.start());
  app.addHook('onClose', async () => app.newPosts.stop());

  app.decorate(
    'activity',
    new Activity(
      db,
      app.catalog,
      app.downloads,
      app.importer,
      app.acquisition,
      music.metadata ?? music.library ?? app.metadata,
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
  app.decorate('previews', new Previews(db, deezer, musicbrainzClient, imageUrls, app.log));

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
        musicbrainz: musicbrainzClient,
        info: artistInfo,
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
