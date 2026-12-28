import type { SearchBacklog, WantedAlbum, WantedKind, WantedResponse, WantedSort, WantedState } from '@offbeat/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { normalize } from '../catalog/releases.js';
import type { Db } from '../db/index.js';
import { downloads, musicAlbums, musicArtists } from '../db/schema.js';
import type { AlbumSearches } from '../music/acquisition.js';
import { judgedBy, onDisk } from '../music/album-files.js';
import type { MusicAlbum, MusicArtist } from '../music/contracts.js';
import { loadLibraryOptions } from '../music/options.js';
import { nextSearchAt, releaseTime, wanted } from '../music/pick.js';
import { optionsByProfile } from '../music/profiles.js';
import type { SettingsStore } from '../settings/store.js';
import type { ImageUrls } from './image-urls.js';
import { albumType } from './library.js';

export interface WantedQuery {
  kind: WantedKind;
  q?: string;
  sort?: WantedSort;
  offset?: number;
  limit?: number;
}

interface Row {
  album: MusicAlbum;
  artist: MusicArtist;
  view: Omit<WantedAlbum, 'state' | 'coverUrl' | 'type'>;
}

/** Monitored albums that are out, and that are missing or could be better. */
export class WantedAlbums {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly searches: AlbumSearches,
    private readonly images: ImageUrls,
  ) {}

  read(query: WantedQuery): WantedResponse {
    const all = this.rows();
    const matching = this.matching(all, query);
    const { offset = 0, limit = 100 } = query;
    const state = this.states();
    const automatic = loadLibraryOptions(this.settings).searchAutomatically;
    return {
      albums: matching.slice(offset, offset + limit).map(({ album, view }) => ({
        ...view,
        nextSearchAt: automatic ? view.nextSearchAt : null,
        type: albumType(album),
        coverUrl: this.images.releaseGroupCover(album.mbid),
        state: state(album),
      })),
      total: matching.length,
      counts: {
        missing: all.filter((row) => row.view.kind === 'missing').length,
        upgrade: all.filter((row) => row.view.kind === 'upgrade').length,
      },
      connected: this.searches.ready(),
      automatic,
      backlog: this.searches.backlog(),
      allFinishesAt: this.searches.finishTime(matching.map((row) => row.album.id)),
    };
  }

  /** Has these albums searched one after another; ones that are not wanted are left out. */
  search(what: { mbids: string[] } | WantedQuery): SearchBacklog {
    const rows = this.rows();
    const chosen = 'mbids' in what ? new Set(what.mbids) : null;
    // "All" leaves alone what is downloading, or waits for a decision: a new search would throw that download away.
    const busy = this.states();
    const free = (row: Row) => !['downloading', 'blocked'].includes(busy(row.album) ?? '');
    const asked = 'mbids' in what ? rows.filter((row) => chosen!.has(row.album.mbid)) : this.matching(rows, what).filter(free);
    // Those that waited longest go first.
    asked.sort((a, b) => (a.album.searchedAt?.getTime() ?? 0) - (b.album.searchedAt?.getTime() ?? 0));
    return this.searches.searchInTurn(asked.map((row) => row.album.id));
  }

  /** Stops looking for these albums. Their files stay. */
  unmonitor(mbids: string[]): void {
    this.db.update(musicAlbums).set({ monitored: false }).where(inArray(musicAlbums.mbid, mbids)).run();
  }

  private rows(now = Date.now()): Row[] {
    const optionsOf = optionsByProfile(this.db, this.settings);
    const files = onDisk(this.db);
    const rows: Row[] = [];
    for (const { album, artist } of this.db
      .select({ album: musicAlbums, artist: musicArtists })
      .from(musicAlbums)
      // An artist that is not monitored pauses all of its albums.
      .innerJoin(musicArtists, and(eq(musicAlbums.artistId, musicArtists.id), eq(musicArtists.monitored, true)))
      .where(eq(musicAlbums.monitored, true))
      .all()) {
      const released = releaseTime(album.releaseDate) ?? 0;
      if (released > now) continue;
      const options = optionsOf(artist.profileId);
      const disk = files.get(album.id);
      const have = judgedBy(disk, options);
      const kind = wanted(have, options);
      if (!kind) continue;
      const since = kind === 'upgrade' ? disk!.newest : Math.max(album.addedAt.getTime(), released);
      rows.push({
        album,
        artist,
        view: {
          mbid: album.mbid,
          title: album.title,
          releaseDate: album.releaseDate,
          artistMbid: artist.mbid,
          artistName: artist.name,
          kind,
          trackFileCount: disk?.there ?? 0,
          trackCount: disk?.total ?? 0,
          quality: have.quality,
          upgradeUntil: options.upgradeUntil,
          searchedAt: album.searchedAt?.toISOString() ?? null,
          searchNote: album.searchNote,
          nextSearchAt: new Date(Math.max(now, nextSearchAt(kind, since, album.searchedAt?.getTime() ?? null))).toISOString(),
        },
      });
    }
    return rows;
  }

  private matching(rows: Row[], { kind, q = '', sort = 'released' }: WantedQuery): Row[] {
    const needle = normalize(q);
    const byArtist = (a: Row, b: Row) => a.artist.sortName.localeCompare(b.artist.sortName) || (a.album.releaseDate ?? '').localeCompare(b.album.releaseDate ?? '');
    const order: Record<WantedSort, (a: Row, b: Row) => number> = {
      artist: byArtist,
      released: (a, b) => (b.album.releaseDate ?? '').localeCompare(a.album.releaseDate ?? '') || byArtist(a, b),
      searched: (a, b) => (b.album.searchedAt?.getTime() ?? 0) - (a.album.searchedAt?.getTime() ?? 0) || byArtist(a, b),
    };
    return rows
      .filter(({ album, artist, view }) => view.kind === kind && (!needle || normalize(`${artist.name} ${album.title}`).includes(needle)))
      .sort(order[sort]);
  }

  private states(): (album: MusicAlbum) => WantedState | null {
    const searching = new Set(this.searches.searching());
    const waiting = new Set(this.searches.waiting());
    const downloading = new Map(
      this.db
        .select({ mbid: downloads.albumMbid, status: downloads.status })
        .from(downloads)
        .where(inArray(downloads.status, ['active', 'completed', 'blocked']))
        .all()
        .map((row) => [row.mbid, row.status === 'blocked' ? ('blocked' as const) : ('downloading' as const)]),
    );
    return (album) => downloading.get(album.mbid) ?? (searching.has(album.id) ? 'searching' : waiting.has(album.id) ? 'waiting' : null);
  }
}
