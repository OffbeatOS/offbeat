import type {
  AlbumDetail,
  ArtistDetail,
  ArtistSummary,
  ReleaseStatus,
  ReleaseSummary,
  SearchResponse,
  SearchTop,
  TextSource,
  Track,
  UpdateArtistRequest,
  UpdateArtistsRequest,
} from '@offbeat/shared';
import { and, eq, ne } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles, requests, users } from '../db/schema.js';
import { pickGenres } from '../discovery/genres.js';
import {
  type MbArtistMatch,
  type MbReleaseGroup,
  type MusicBrainzClient,
  trackLabel,
} from '../integrations/musicbrainz/client.js';
import { type ArtistInfo, within } from '../library/artist-info.js';
import type { ImageUrls } from '../library/image-urls.js';
import { type Library, type LibraryAlbum, albumType, artistImageUrl } from '../library/library.js';
import { mimeTypeFor } from '../library/music-files.js';
import type { MusicAlbum, MusicArtist, MusicTrack } from '../music/contracts.js';
import type { MonitorAlbums, MusicMetadata } from '../music/metadata.js';
import { loadLibraryOptions } from '../music/options.js';
import { hasProfile } from '../music/profiles.js';
import type { SettingsStore } from '../settings/store.js';
import { SHOWN_TYPES, albumStatus, normalize, releaseType, yearOf } from './releases.js';

/** What came of adding something for an import list. */
export interface ListedAdd {
  artist: MusicArtist;
  /** The artist was not in the library before. */
  isNew: boolean;
  /** False when there was nothing to add. */
  added: boolean;
  wanted: number[];
}

/** Longest a page waits for photos and biographies. Late ones are cached, so the next visit has them. */
const SEARCH_EXTRAS_MS = 1500;
const ARTIST_EXTRAS_MS = 3000;
/** The same for a first answer, which is there to be quick. */
const QUICK_EXTRAS_MS = 400;
/** Artists from searches that are remembered, for when their page is opened. */
const MAX_SEEN = 1000;
/** Artist matches MusicBrainz is less sure of than this share only a word with the search. */
const MIN_ARTIST_SCORE = 50;
/** An album with this many editions is well known enough to beat an obscure artist of the same name. */
const WELL_KNOWN_EDITIONS = 10;

/**
 * Artists and albums whether or not they are in the library, keyed by
 * MusicBrainz id so the same page works before and after adding. The library
 * comes from the database (with file status), everything else from MusicBrainz.
 */
export class Catalog {
  /** Set by Activity: whether a background add is running for a release group. */
  isAdding: (releaseGroupMbid: string) => boolean = () => false;

  /** Set by the app: why searching for an album now would do nothing, or null. */
  whyNotSearch: (albumId: number) => string | null = () => null;

  /** Artists that searches found, so their page has something to show at once. */
  private readonly seen = new Map<string, MbArtistMatch>();

  /** One add at a time per MBID, so double clicks never add or search twice. */
  private readonly adding = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly library: Library,
    private readonly metadata: MusicMetadata,
    private readonly musicbrainz: MusicBrainzClient,
    private readonly info: ArtistInfo,
    private readonly images: ImageUrls,
    /** Searches the indexers for albums, by music_albums id. Returns at once. */
    private readonly startSearch: (albumIds: number[]) => void,
    private readonly log: FastifyBaseLogger,
  ) {}

  // Search -------------------------------------------------------------------

  /**
   * The artists of a search, which is the first of the three things `search`
   * asks MusicBrainz, a second apart. Asked at the same time as `search`, it
   * costs no request of its own.
   */
  async quickSearch(query: string, signal?: AbortSignal): Promise<SearchResponse> {
    const { artists, isExact } = this.rankArtists(await this.musicbrainz.until(signal).searchArtists(query), query);
    const summaries = await Promise.all(artists.slice(0, 13).map((a) => this.artistSummary(a, QUICK_EXTRAS_MS)));
    const top: SearchTop | null = artists[0] && isExact(artists[0]) ? { kind: 'artist', artist: summaries[0]!, albumCount: null, albumsInLibrary: null } : null;
    return { query, top, albums: [], artists: summaries.slice(top ? 1 : 0).slice(0, 12), partial: true };
  }

  private rankArtists(found: MbArtistMatch[], query: string) {
    const wanted = normalize(query);
    const isExact = (artist: MbArtistMatch) => normalize(artist.name) === wanted;
    const artists = found
      .filter((a) => isExact(a) || a.score >= MIN_ARTIST_SCORE)
      // Exact name matches first, otherwise MusicBrainz's relevance order.
      .sort((a, b) => Number(isExact(b)) - Number(isExact(a)));
    for (const artist of artists) {
      this.seen.delete(artist.mbid);
      this.seen.set(artist.mbid, artist);
    }
    for (const mbid of [...this.seen.keys()].slice(0, Math.max(0, this.seen.size - MAX_SEEN))) this.seen.delete(mbid);
    return { artists, isExact };
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResponse> {
    const musicbrainz = this.musicbrainz.until(signal);
    // Show what did come back, and fail only when neither search worked.
    const [artistSearch, albumSearch] = await Promise.allSettled([musicbrainz.searchArtists(query), musicbrainz.searchReleaseGroups(query)]);
    signal?.throwIfAborted();
    if (artistSearch.status === 'rejected' && albumSearch.status === 'rejected') throw artistSearch.reason;
    for (const failed of [artistSearch, albumSearch]) {
      if (failed.status === 'rejected') this.log.warn({ err: failed.reason, query }, 'Search lookup failed; showing partial results');
    }
    const wanted = normalize(query);
    const { artists, isExact } = this.rankArtists(artistSearch.status === 'fulfilled' ? artistSearch.value : [], query);
    const groups = rankGroups(albumSearch.status === 'fulfilled' ? albumSearch.value : [], wanted);

    const best = artists[0];
    const exactArtist = best && isExact(best) ? best : undefined;
    const exactAlbum = groups.find((g) => g.exact);
    const albumFirst = exactAlbum && (!exactArtist || (exactAlbum.editions >= WELL_KNOWN_EDITIONS && exactAlbum.artistMbid !== exactArtist.mbid));

    let topMbid: string | null = null;
    let topAlbums: { shown: ReleaseSummary[] } | null = null;
    if (best && !albumFirst) {
      topMbid = best.mbid;
      const discography = await this.discography(best.mbid, best.name, musicbrainz).catch((error: unknown) => {
        this.log.warn({ err: error }, 'Discography unavailable for search');
        return [] as ReleaseSummary[];
      });
      topAlbums = { shown: discography.filter((r) => SHOWN_TYPES.has(r.type)) };
    }

    const summaries = await Promise.all(artists.slice(0, 13).map((a) => this.artistSummary(a)));
    // Most likely the next page to be opened.
    if (topMbid && !this.library.byMbid(topMbid)) {
      void this.artistFrom(this.musicbrainz.background, topMbid).catch((error: unknown) => this.log.debug({ err: error }, 'Could not load an artist ahead'));
    }
    let top: SearchTop | null = null;
    let albums: ReleaseSummary[] = [];
    if (topAlbums) {
      const { shown } = topAlbums;
      const artist = summaries[0]!;
      const albumsInLibrary = artist.inLibrary ? shown.filter((r) => r.status.kind === 'in-library').length : null;
      top = { kind: 'artist', artist, albumCount: shown.length || null, albumsInLibrary };
      albums = shown.filter((r) => r.type === 'Album').slice(0, 6);
    } else if (groups.length) {
      albums = this.fromGroups(groups.slice(0, 8).map((g) => g.group));
      top = { kind: 'album', album: albums[0]! };
    }
    return { query, top, albums, artists: summaries.filter((a) => a.mbid !== topMbid).slice(0, 12) };
  }

  // Artist and album pages ---------------------------------------------------

  async artist(mbid: string): Promise<ArtistDetail> {
    const row = this.library.byMbid(mbid);
    if (row) {
      return {
        ...this.librarySummary(row),
        overview: row.overview,
        overviewSource: row.overview ? creditFor(this.info.biographyUrl(mbid)) : null,
        bannerUrl: this.images.remote(row.bannerUrl),
        monitored: row.monitored,
        profileId: row.profileId,
        releases: shownReleases(this.libraryDiscography(row)),
      };
    }
    return this.artistFrom(this.musicbrainz, mbid);
  }

  /** What is known of an artist without their releases: from the search that found them, or else MusicBrainz's first answer. */
  async quickArtist(mbid: string): Promise<ArtistDetail> {
    if (this.library.byMbid(mbid)) return this.artist(mbid);
    const known = async () => {
      const { name, disambiguation, genres } = await this.musicbrainz.artist(mbid);
      return { mbid, name, disambiguation, tags: genres };
    };
    const artist = this.seen.get(mbid) ?? (await known());
    return {
      ...(await this.artistSummary(artist, QUICK_EXTRAS_MS)),
      overview: null,
      overviewSource: null,
      bannerUrl: null,
      monitored: null,
      profileId: null,
      releases: [],
      partial: true,
    };
  }

  private async artistFrom(musicbrainz: MusicBrainzClient, mbid: string): Promise<ArtistDetail> {
    const artist = musicbrainz.artist(mbid);
    // Asked for while the releases are on their way.
    const reading = artist.then((a) => this.info.biography(a.mbid, a.links)).catch(() => null);
    const [details, groups] = await Promise.all([artist, musicbrainz.releaseGroups(mbid)]);
    const [photo, biography] = await Promise.all([
      within(ARTIST_EXTRAS_MS, this.info.photo(details.mbid, details.name, groups.map((g) => g.title))),
      within(ARTIST_EXTRAS_MS, reading),
    ]);
    return {
      mbid: details.mbid,
      name: details.name,
      disambiguation: details.disambiguation,
      genres: pickGenres(details.genres, { artistName: details.name, source: 'musicbrainz' }),
      imageUrl: this.images.remote(photo?.imageUrl),
      inLibrary: false,
      overview: biography?.text ?? null,
      overviewSource: biography && creditFor(biography.url),
      bannerUrl: this.images.remote(photo?.bannerUrl),
      monitored: null,
      profileId: null,
      releases: shownReleases(newestFirst(this.fromGroups(groups, details))),
    };
  }

  async album(releaseGroupMbid: string): Promise<AlbumDetail> {
    if (this.library.album(releaseGroupMbid)) return this.libraryAlbum(releaseGroupMbid);

    const group = await this.musicbrainz.releaseGroup(releaseGroupMbid);
    // A merged album answers with the one it became, which may be in the library.
    if (group.id !== releaseGroupMbid && this.library.album(group.id)) return this.libraryAlbum(group.id);
    const credit = group['artist-credit']?.[0]?.artist;
    if (!credit) throw new HttpError(404, 'That release has no artist on MusicBrainz');
    const [tracks, more] = await Promise.all([
      this.musicbrainz.tracks(group.id).catch(() => []),
      this.discography(credit.id, credit.name).catch(() => [] as ReleaseSummary[]),
    ]);
    const votes = [...(group.genres ?? [])].sort((a, b) => b.count - a.count);
    return {
      ...this.fromGroups([group])[0]!,
      artistInLibrary: !!this.library.byMbid(credit.id),
      monitored: null,
      trackFileCount: null,
      trackCount: null,
      searchedAt: null,
      searchNote: null,
      genres: pickGenres(votes, { artistName: credit.name, source: 'musicbrainz', limit: 2 }),
      tracks: tracks.map((t) => ({ ...t, hasFile: null, trackFileId: null, mimeType: null })),
      more: moreBy(more, group.id),
    };
  }

  private async libraryAlbum(releaseGroupMbid: string): Promise<AlbumDetail> {
    // Track lists load the first time an album is looked at. The page works without one while MusicBrainz is down.
    const { tracks } = await this.metadata.ensureAlbum(releaseGroupMbid, { interactive: true }).catch((error: unknown) => {
      this.log.warn({ err: error, releaseGroupMbid }, 'Track list unavailable');
      return { tracks: [] as MusicTrack[] };
    });
    const album = this.library.album(releaseGroupMbid)!;
    const artist = this.library.artist(album.artistId)!;
    const files = new Map(this.db.select().from(musicFiles).where(eq(musicFiles.albumId, album.id)).all().map((f) => [f.id, f]));
    const severalDiscs = new Set(tracks.map((t) => t.medium)).size > 1;
    return {
      ...this.fromRow(album, artist),
      artistInLibrary: true,
      monitored: album.monitored,
      trackFileCount: album.files,
      trackCount: album.total,
      searchedAt: album.searchedAt?.toISOString() ?? null,
      searchNote: album.searchNote,
      genres: (JSON.parse(artist.genres) as string[]).slice(0, 2),
      tracks: tracks.map((t): Track => {
        const file = t.fileId === null ? undefined : files.get(t.fileId);
        // Both what mimeTypeFor takes now and the plain music_files row it will take.
        const source = file && { ...file, mediaInfo: { audioCodec: file.codec } };
        return {
          position: trackLabel(t, severalDiscs),
          title: t.title,
          durationMs: t.durationMs,
          hasFile: !!file,
          trackFileId: file?.id ?? null,
          mimeType: source ? mimeTypeFor(source) : null,
        };
      }),
      more: moreBy(this.libraryDiscography(artist), releaseGroupMbid),
    };
  }

  /** Current statuses of albums shown outside an artist page (Discover, tag pages). */
  withStatuses(albums: ReleaseSummary[]): ReleaseSummary[] {
    const statuses = this.library.statuses(albums.map((a) => a.mbid));
    return albums.map((album) => ({ ...album, status: this.statusOf(album.mbid, statuses) }));
  }

  // Adding -------------------------------------------------------------------

  /** Adds an artist as Settings, Library says. Adding one that exists changes nothing. */
  addArtist(mbid: string, userId: number | null): Promise<ArtistDetail> {
    return this.once(`artist:${mbid}`, async () => {
      if (this.library.byMbid(mbid)) return this.artist(mbid);
      const options = loadLibraryOptions(this.settings);
      const choice = options.monitorArtists ? options.monitorAlbums : 'none';
      const row = await this.metadata.ensureArtist(mbid, choice, { interactive: true });
      // A scan can add the same artist at this moment, monitoring nothing.
      if (options.monitorArtists && !row.monitored) this.metadata.monitor(row.id, choice);
      this.record(userId, row.mbid, null);
      if (options.searchOnAdd) this.searchFor(this.library.albums(row.id).filter((a) => a.monitored));
      return this.artist(row.mbid);
    });
  }

  /**
   * Adds one album and monitors it. Only albums of monitored artists are
   * looked for, so its artist is monitored too, but nothing else of theirs:
   * one that was not (or is new) does not take on future releases.
   */
  addAlbum(releaseGroupMbid: string, _artistMbid: string, userId: number | null): Promise<AlbumDetail> {
    return this.once(`album:${releaseGroupMbid}`, async () => {
      const { album } = await this.metadata.ensureAlbum(releaseGroupMbid, { interactive: true });
      const artist = this.library.artist(album.artistId)!;
      this.wantAlbum(album);
      this.record(userId, artist.mbid, album.mbid);
      const added = this.library.album(album.mbid)!;
      const alreadyWanted = album.monitored && artist.monitored;
      if (!alreadyWanted && loadLibraryOptions(this.settings).searchOnAdd) this.searchFor([added]);
      return this.album(album.mbid);
    });
  }

  /**
   * Adds an artist for an import list, with the list's own choices. Unless
   * somebody is waiting for it, everyone else's requests go first. The caller
   * decides about searching for what is `wanted` now (music_albums ids).
   */
  async addListedArtist(mbid: string, { monitor, profileId, interactive }: { monitor: MonitorAlbums; profileId: number | null; interactive: boolean }): Promise<ListedAdd> {
    const before = new Set(this.library.names().map((a) => a.mbid));
    const row = await this.metadata.ensureArtist(mbid, monitor, { interactive });
    // It can go by another id now, or be there because of somebody else's add or a scan.
    if (before.has(row.mbid)) return { artist: row, isNew: false, added: false, wanted: [] };
    if (monitor !== 'none' && !row.monitored) this.metadata.monitor(row.id, monitor);
    this.useProfile(row, profileId);
    return { artist: row, isNew: true, added: true, wanted: this.wantedOf(this.library.albums(row.id).filter((a) => a.monitored)) };
  }

  /** The same for one album. The profile is only for an artist that is new here. */
  async addListedAlbum(releaseGroupMbid: string, { monitor, profileId, interactive }: { monitor: boolean; profileId: number | null; interactive: boolean }): Promise<ListedAdd> {
    const before = new Set(this.library.names().map((a) => a.mbid));
    const known = this.library.album(releaseGroupMbid);
    const { album } = await this.metadata.ensureAlbum(releaseGroupMbid, { interactive });
    const artist = this.library.artist(album.artistId)!;
    const isNew = !before.has(artist.mbid);
    if (isNew) this.useProfile(artist, profileId);
    if (monitor && !album.monitored) this.wantAlbum(album);
    const added = monitor ? !album.monitored : !known;
    return { artist, isNew, added, wanted: monitor && added ? this.wantedOf([this.library.album(album.mbid)!]) : [] };
  }

  /**
   * Other albums a single-album add would start looking for again: when the
   * artist is in the library but not monitored, monitoring it (see addAlbum)
   * also resumes every album still marked monitored. Empty when the artist is
   * new or already monitored.
   */
  albumsResumedBy(releaseGroupMbid: string, artistMbid: string): string[] {
    // The add monitors whoever the album belongs to here, which can differ from the page it was added from.
    const owner = this.library.album(releaseGroupMbid)?.artistId;
    const artist = owner === undefined ? this.library.byMbid(artistMbid) : this.library.artist(owner);
    if (!artist || artist.monitored) return [];
    return this.db
      .select({ title: musicAlbums.title })
      .from(musicAlbums)
      .where(and(eq(musicAlbums.artistId, artist.id), eq(musicAlbums.monitored, true), ne(musicAlbums.mbid, releaseGroupMbid)))
      .all()
      .map((a) => a.title);
  }

  // Monitoring and searching --------------------------------------------------

  /** Monitoring an artist includes what they release from now on. Their albums keep their own setting. */
  updateArtist(mbid: string, { monitored, profileId }: UpdateArtistRequest): Promise<ArtistDetail> {
    const row = this.library.byMbid(mbid);
    if (!row) throw new HttpError(404, 'That artist is not in your library');
    this.checkProfile(profileId);
    this.set(row.id, {
      ...(monitored === undefined ? {} : monitored ? { monitored, monitorNew: true } : { monitored }),
      ...(profileId === undefined ? {} : { profileId }),
    });
    return this.artist(mbid);
  }

  /** The same change to several artists, all or none. Nothing is searched at once: the schedule gets to what is now wanted. */
  updateArtists(mbids: string[], { monitor, profileId }: Omit<UpdateArtistsRequest, 'mbids'>): number {
    this.checkProfile(profileId);
    return this.db.transaction(() => {
      let updated = 0;
      for (const mbid of new Set(mbids)) {
        const row = this.library.byMbid(mbid);
        if (!row) continue;
        if (monitor === 'none') this.set(row.id, { monitored: false });
        else if (monitor) this.metadata.monitor(row.id, monitor);
        if (profileId !== undefined) this.set(row.id, { profileId });
        updated++;
      }
      return updated;
    });
  }

  setAlbumMonitored(releaseGroupMbid: string, monitored: boolean): Promise<AlbumDetail> {
    const album = this.requireAlbum(releaseGroupMbid);
    // Without its artist monitored it would never be looked for. When other albums
    // would come along, the artist stays as it is: turning that on is its own choice.
    const alone = this.albumsResumedBy(releaseGroupMbid, '').length === 0;
    this.db.transaction((tx) => {
      tx.update(musicAlbums).set({ monitored }).where(eq(musicAlbums.id, album.id)).run();
      if (monitored && alone) {
        tx.update(musicArtists)
          .set({ monitored: true, monitorNew: false })
          .where(and(eq(musicArtists.id, album.artistId), eq(musicArtists.monitored, false)))
          .run();
      }
    });
    return this.album(releaseGroupMbid);
  }

  /** Searches the indexers for an album in the library now, or says why that would do nothing. */
  searchAlbum(releaseGroupMbid: string): void {
    const { id } = this.requireAlbum(releaseGroupMbid);
    const problem = this.whyNotSearch(id);
    if (problem) throw new HttpError(409, problem);
    this.startSearch([id]);
  }

  // Internals ----------------------------------------------------------------

  private set(artistId: number, change: Partial<Pick<MusicArtist, 'monitored' | 'monitorNew' | 'profileId'>>) {
    if (Object.keys(change).length) this.db.update(musicArtists).set(change).where(eq(musicArtists.id, artistId)).run();
  }

  private checkProfile(profileId: number | null | undefined) {
    if (profileId && !hasProfile(this.db, profileId)) throw new HttpError(404, 'That quality profile no longer exists.');
  }

  private requireAlbum(releaseGroupMbid: string): LibraryAlbum {
    const album = this.library.album(releaseGroupMbid);
    if (!album) throw new HttpError(404, 'That album is not in your library');
    return album;
  }

  /** Looks for the albums that are out and not complete yet. */
  private searchFor(albums: LibraryAlbum[]) {
    const wanted = this.wantedOf(albums);
    if (wanted.length) this.startSearch(wanted);
  }

  private wantedOf(albums: LibraryAlbum[]): number[] {
    const today = new Date().toISOString().slice(0, 10);
    return albums.filter((a) => albumStatus(a).kind !== 'in-library' && (!a.releaseDate || a.releaseDate <= today)).map((a) => a.id);
  }

  private wantAlbum(album: Pick<MusicAlbum, 'id' | 'artistId'>) {
    this.db.transaction((tx) => {
      tx.update(musicArtists)
        .set({ monitored: true, monitorNew: false })
        .where(and(eq(musicArtists.id, album.artistId), eq(musicArtists.monitored, false)))
        .run();
      tx.update(musicAlbums).set({ monitored: true }).where(eq(musicAlbums.id, album.id)).run();
    });
  }

  /** One that is gone by now leaves the artist with the usual qualities. */
  private useProfile(artist: MusicArtist, profileId: number | null) {
    if (profileId !== null && hasProfile(this.db, profileId)) this.set(artist.id, { profileId });
  }

  /** An artist's releases, newest first: from the library when they are in it, otherwise from MusicBrainz. */
  private async discography(artistMbid: string, artistName: string, musicbrainz = this.musicbrainz): Promise<ReleaseSummary[]> {
    const row = this.library.byMbid(artistMbid);
    if (row) return this.libraryDiscography(row);
    return newestFirst(this.fromGroups(await musicbrainz.releaseGroups(artistMbid), { mbid: artistMbid, name: artistName }));
  }

  private libraryDiscography(artist: MusicArtist): ReleaseSummary[] {
    return newestFirst(this.library.albums(artist.id).map((album) => this.fromRow(album, artist)));
  }

  private fromRow(album: LibraryAlbum, artist: MusicArtist): ReleaseSummary {
    return {
      mbid: album.mbid,
      title: album.title,
      type: albumType(album),
      year: yearOf(album.releaseDate),
      coverUrl: this.images.releaseGroupCover(album.mbid),
      artistMbid: artist.mbid,
      artistName: artist.name,
      status: this.pendingOr(album.mbid, albumStatus(album)),
    };
  }

  /** Release groups as MusicBrainz has them, listed under `artist` or else under who they are credited to. */
  private fromGroups(groups: MbReleaseGroup[], artist?: { mbid: string; name: string }): ReleaseSummary[] {
    const statuses = this.library.statuses(groups.map((g) => g.id));
    return groups.map((group) => {
      const credit = group['artist-credit']?.[0];
      return {
        mbid: group.id,
        title: group.title,
        type: releaseType(group['primary-type'], group['secondary-types']),
        year: yearOf(group['first-release-date']),
        coverUrl: this.images.releaseGroupCover(group.id),
        artistMbid: artist?.mbid ?? credit?.artist.id ?? '',
        artistName: artist?.name ?? credit?.artist.name ?? '',
        status: this.statusOf(group.id, statuses),
      };
    });
  }

  private statusOf(releaseGroupMbid: string, statuses: Map<string, ReleaseStatus>): ReleaseStatus {
    return this.pendingOr(releaseGroupMbid, statuses.get(releaseGroupMbid) ?? { kind: 'available' });
  }

  /** A release that is still being added shows as adding, unless the library already has more to say. */
  private pendingOr(releaseGroupMbid: string, status: ReleaseStatus): ReleaseStatus {
    return status.kind === 'available' && this.isAdding(releaseGroupMbid) ? { kind: 'adding' } : status;
  }

  private async artistSummary(artist: Pick<MbArtistMatch, 'mbid' | 'name' | 'disambiguation' | 'tags'>, waitMs = SEARCH_EXTRAS_MS): Promise<ArtistSummary> {
    const row = this.library.byMbid(artist.mbid);
    if (row) return this.librarySummary(row);
    const photo = await within(waitMs, this.info.photo(artist.mbid, artist.name));
    return {
      mbid: artist.mbid,
      name: artist.name,
      disambiguation: artist.disambiguation,
      genres: pickGenres(artist.tags, { artistName: artist.name, source: 'musicbrainz' }),
      imageUrl: this.images.remote(photo?.imageUrl),
      inLibrary: false,
    };
  }

  private librarySummary(row: MusicArtist): ArtistSummary {
    return {
      mbid: row.mbid,
      name: row.name,
      disambiguation: row.disambiguation,
      genres: (JSON.parse(row.genres) as string[]).slice(0, 3),
      imageUrl: artistImageUrl(row),
      inLibrary: true,
    };
  }

  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    const pending = this.adding.get(key);
    if (pending) return pending as Promise<T>;
    const promise = run().finally(() => this.adding.delete(key));
    this.adding.set(key, promise);
    return promise;
  }

  private record(userId: number | null, artistMbid: string, albumMbid: string | null) {
    const requestedBy = userId === null ? null : (this.db.select({ username: users.username }).from(users).where(eq(users.id, userId)).get()?.username ?? null);
    this.db.insert(requests).values({ userId, requestedBy, artistMbid, albumMbid }).run();
  }
}

const newestFirst = (releases: ReleaseSummary[]) => releases.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title));

/** What the Artist page lists: the usual types, and anything else there are files for. */
const shownReleases = (releases: ReleaseSummary[]) =>
  releases.filter((r) => SHOWN_TYPES.has(r.type) || r.status.kind === 'in-library' || r.status.kind === 'partial');

/** "More by": the rest of an artist's usual releases, newest first. */
const moreBy = (releases: ReleaseSummary[], releaseGroupMbid: string) =>
  releases.filter((r) => r.mbid !== releaseGroupMbid && SHOWN_TYPES.has(r.type)).slice(0, 6);

/**
 * Album matches worth showing. MusicBrainz scores every album called
 * "Thriller" the same, so among exact titles the one with the most editions
 * comes first: it is the one people mean.
 */
function rankGroups(groups: MbReleaseGroup[], wanted: string) {
  return groups
    .map((group) => {
      const artist = group['artist-credit']?.[0]?.artist;
      const title = normalize(group.title);
      const name = normalize(artist?.name ?? '');
      const exact = [title, name + title, title + name].includes(wanted);
      return { group, exact, artistMbid: artist?.id ?? null, editions: group.count ?? 0 };
    })
    .filter(({ group, artistMbid }) => artistMbid && SHOWN_TYPES.has(releaseType(group['primary-type'], group['secondary-types'])))
    .sort((a, b) => Number(b.exact) - Number(a.exact) || (a.exact ? b.editions - a.editions : (b.group.score ?? 0) - (a.group.score ?? 0)));
}

/** Wikipedia's licence asks for its name, a link to the article, and one to the licence. */
const creditFor = (url: string | null): TextSource => ({
  name: 'Wikipedia',
  url,
  licence: 'CC BY-SA 4.0',
  licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
});
