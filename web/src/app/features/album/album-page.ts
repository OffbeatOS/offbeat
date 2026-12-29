import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { AddAlbumRequest, AddResult, AlbumDetail, Track, UpdateAlbumRequest } from '@offbeat/shared';
import { ActivityStore } from '../../core/activity-store';
import { Api, ApiError } from '../../core/api';
import { STATE_LABEL, percent, stateTone } from '../../shared/catalog/activity-labels';
import { AlbumCard } from '../../shared/catalog/album-card';
import { Cover } from '../../shared/catalog/cover';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { Icon } from '../../shared/icon/icon';
import { Player, albumQueue } from '../../core/player';
import { Session } from '../../core/session';
import { formatDuration, timeAgo } from '../../shared/format';
import { PlayingBars } from '../../shared/player/playing-bars';
import { AlbumReleasesPanel } from './album-releases';
import { ManageAlbum } from '../manage/manage-album';

/** A search that ends sooner than the activity stream shows it: ask for what it came to after this long. */
const SEARCH_CHECK_MS = 6000;

/**
 * Album mockup. The layout is shared by every state:
 * - not in the library (or unmonitored with nothing on disk): coral Add Album, no status column
 * - wanted (monitored, no files): "Wanted", Search Missing
 * - partial: "Partial: 11 of 13 tracks in library", Search Missing, missing tracks marked
 * - complete: no status line, Monitored
 * Downloading progress arrives with queue data in the Activity slice.
 * Tracks on disk play (Playing mockup): Play or Pause and Shuffle lead the
 * actions, the track playing shows the coral equalizer, and each playable row
 * has Play Next and Add to Queue.
 */
@Component({
  selector: 'ob-album-page',
  imports: [RouterLink, CdkMenuTrigger, CdkMenu, CdkMenuItem, AlbumCard, AlbumReleasesPanel, Cover, EmptyState, Icon, ManageAlbum, PlayingBars],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './album-page.scss',
  templateUrl: './album-page.html',
})
export class AlbumPage {
  private readonly api = inject(Api);
  /** Hides what the server would refuse this user (see Session.can). */
  protected readonly can = inject(Session).can;
  private readonly session = inject(Session);
  protected readonly isAdmin = computed(() => this.session.user()?.role === 'admin');
  readonly mbid = input.required<string>();
  /** `?find=true`: straight to choosing a release (from Activity). */
  readonly find = input<string>();
  private readonly router = inject(Router);
  private readonly releases = viewChild(AlbumReleasesPanel);

  protected readonly player = inject(Player);

  protected readonly album = signal<AlbumDetail | null>(null);
  protected readonly loadError = signal<{ status: number; message: string } | null>(null);
  protected readonly busy = signal<'add' | 'monitor' | 'search' | null>(null);
  protected readonly actionError = signal('');
  /** Why adding needs a second click (the server's 409), or empty. */
  protected readonly confirmAdd = signal('');
  protected readonly searchQueued = signal(false);

  /** Known to the library; otherwise the page offers Add Album. */
  protected readonly inLibrary = computed(() => this.album()?.monitored !== null && this.album()?.monitored !== undefined);

  /** Track status only once the album is wanted: an album you have not added has nothing "missing". */
  /** Only missing tracks are marked, so a complete album gets a plain tracklist (no Status column). */
  protected readonly showTrackStatus = computed(() => this.inLibrary() && !this.canAdd() && this.missing() > 0);

  protected readonly canAdd = computed(() => {
    const album = this.album();
    if (!album) return false;
    return album.monitored === null || (!album.monitored && (album.trackFileCount ?? 0) === 0);
  });

  protected readonly missing = computed(() => {
    const album = this.album();
    if (!album || album.trackCount === null || album.trackFileCount === null) return 0;
    return Math.max(0, album.trackCount - album.trackFileCount);
  });

  /** "Partial: 11 of 13 tracks in library", "Wanted", or nothing when complete or not in the library. */
  protected readonly statusLine = computed(() => {
    const album = this.album();
    if (!album || this.canAdd() || album.trackCount === null || album.trackFileCount === null) return '';
    if (album.trackFileCount === 0) return album.monitored ? 'Wanted' : '';
    if (this.missing() === 0) return '';
    return `Partial: ${album.trackFileCount} of ${album.trackCount} tracks in library`;
  });

  /** Why the last search downloaded nothing. Not while something is happening, or once the album is complete. */
  protected readonly searchResult = computed(() => {
    const album = this.album();
    if (!album || this.canAdd() || this.live() || this.searchQueued()) return '';
    const complete = (album.trackCount ?? 0) > 0 && this.missing() === 0;
    return complete ? '' : (album.searchNote ?? '');
  });
  protected readonly timeAgo = timeAgo;

  protected readonly meta = computed(() => {
    const album = this.album();
    if (!album) return '';
    const count = album.trackCount ?? album.tracks.length;
    return [album.year ? String(album.year) : '', count ? `${count} ${count === 1 ? 'track' : 'tracks'}` : '', album.genres[0] ?? '']
      .filter(Boolean)
      .join(', ');
  });

  /** Tracks on disk, for users who may stream. */
  protected readonly playable = computed(
    () => this.can('stream') && (this.album()?.tracks ?? []).some((t) => t.trackFileId !== null),
  );
  /** This album is the one playing (its button says Pause). */
  protected readonly playingThis = computed(() => this.player.playing() && this.player.isPlayingFrom(this.album()?.mbid ?? ''));

  protected playPause() {
    const album = this.album();
    if (!album) return;
    if (this.player.isPlayingFrom(album.mbid)) this.player.toggle();
    else this.player.playAlbum(album);
  }

  protected shuffle() {
    const album = this.album();
    if (album) this.player.playAlbum(album, { shuffle: true });
  }

  protected playTrack(track: Track) {
    const album = this.album();
    if (album && track.trackFileId) this.player.playTrackOf(album, track.trackFileId);
  }

  protected queue(track: Track, when: 'next' | 'later') {
    const album = this.album();
    if (!album) return;
    const entries = albumQueue(album).filter((t) => t.trackFileId === track.trackFileId);
    if (when === 'next') this.player.playNext(entries);
    else this.player.addToQueue(entries);
  }

  protected isCurrent(track: Track): boolean {
    return track.trackFileId !== null && this.player.current()?.trackFileId === track.trackFileId;
  }

  protected duration(track: Track): string {
    return track.durationMs ? formatDuration(track.durationMs / 1000) : '';
  }

  private readonly store = inject(ActivityStore);
  /** Whether the activity stream had this album last time, to notice when it leaves. */
  private wasActive = false;
  private addBaseline: AddResult | undefined;
  private waitingForAdd = false;

  /** Searching, downloading, or blocked, live from the activity stream. */
  protected readonly live = computed(() => {
    const album = this.album();
    const item = album ? this.store.byAlbum().get(album.mbid) : undefined;
    return item && item.state !== 'adding' && album?.status.kind !== 'in-library' ? item : null;
  });
  protected readonly liveLabel = computed(() => {
    const item = this.live();
    if (!item) return '';
    const pct = item.state === 'downloading' && item.progress !== null ? ` ${percent(item.progress)}` : '';
    return `${STATE_LABEL[item.state]}${pct}`;
  });
  protected readonly liveTone = computed(() => (this.live() ? stateTone(this.live()!.state) : 'progress'));
  protected readonly adding = computed(() => this.album()?.status.kind === 'adding' || this.busy() === 'add');

  private searchCheck: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.searchCheck));
    effect(() => void this.load(this.mbid()));
    // Imported, removed, or retried: reload to show the album as the library now has it.
    effect(() => {
      const album = this.album();
      const item = album ? this.store.byAlbum().get(album.mbid) : undefined;
      const active = !!item && item.state !== 'adding';
      if (this.wasActive && !active) {
        this.searchQueued.set(false);
        void this.reload();
      }
      this.wasActive = active;
    });
    effect(() => {
      const panel = this.releases();
      if (!panel || this.find() !== 'true') return;
      untracked(() => panel.open());
      // Once: going back or reloading should not open it again.
      void this.router.navigate([], { queryParams: { find: null }, queryParamsHandling: 'merge', replaceUrl: true });
    });
    // A background add finished: reload to show the album as the library now has it.
    effect(() => {
      const album = this.album();
      const result = album ? this.store.addResults().get(album.mbid) : undefined;
      if (!this.waitingForAdd || !result || result === this.addBaseline) return;
      this.waitingForAdd = false;
      if (result.ok) void this.reload();
      else {
        this.album.update((a) => (a ? { ...a, status: { kind: 'available' } } : a));
        this.actionError.set(result.error ?? 'Could not add this album');
      }
    });
  }

  /** Refreshes the album in place, without the loading state. */
  protected async reload() {
    try {
      this.album.set(await this.api.get<AlbumDetail>(`albums/${this.mbid()}`));
    } catch {
      // keep what is on screen
    }
  }

  protected async load(mbid = this.mbid()) {
    this.album.set(null);
    this.loadError.set(null);
    this.actionError.set('');
    this.searchQueued.set(false);
    clearTimeout(this.searchCheck);
    try {
      this.album.set(await this.api.get<AlbumDetail>(`albums/${mbid}`));
    } catch (error) {
      this.loadError.set(
        error instanceof ApiError ? { status: error.status, message: error.message } : { status: 0, message: 'Something went wrong' },
      );
    }
  }

  /** Starts the add and returns at once; the result arrives over the activity stream. */
  protected async add(resumeMonitoring = false) {
    const album = this.album();
    if (!album || this.adding()) return;
    this.actionError.set('');
    this.confirmAdd.set('');
    this.addBaseline = this.store.addResults().get(album.mbid);
    this.waitingForAdd = true;
    this.album.set({ ...album, status: { kind: 'adding' } });
    try {
      const body: AddAlbumRequest = { artistMbid: album.artistMbid, resumeMonitoring };
      await this.api.post(`albums/${album.mbid}`, body);
    } catch (error) {
      this.waitingForAdd = false;
      this.album.set(album);
      // Adding would resume other albums the user left monitored: ask first.
      if (error instanceof ApiError && error.status === 409) this.confirmAdd.set(error.message);
      else this.actionError.set(error instanceof ApiError ? error.message : 'Could not add this album');
    }
  }

  /** Lets an admin choose a release, instead of Search Missing choosing one. */
  protected findReleases() {
    this.releases()?.open();
  }

  protected toggleMonitored() {
    const album = this.album();
    if (!album) return;
    const body: UpdateAlbumRequest = { monitored: !album.monitored };
    void this.act('monitor', () => this.api.patch<AlbumDetail>(`albums/${album.mbid}`, body));
  }

  protected async searchMissing() {
    const album = this.album();
    if (!album || this.busy()) return;
    this.busy.set('search');
    this.actionError.set('');
    try {
      await this.api.post(`albums/${album.mbid}/search`);
      this.searchQueued.set(true);
      clearTimeout(this.searchCheck);
      this.searchCheck = setTimeout(() => {
        if (this.live()) return;
        this.searchQueued.set(false);
        void this.reload();
      }, SEARCH_CHECK_MS);
    } catch (error) {
      this.actionError.set(error instanceof ApiError ? error.message : 'Could not start a search');
    } finally {
      this.busy.set(null);
    }
  }

  private async act(kind: 'add' | 'monitor', run: () => Promise<AlbumDetail>) {
    if (this.busy()) return;
    this.busy.set(kind);
    this.actionError.set('');
    try {
      this.album.set(await run());
    } catch (error) {
      this.actionError.set(error instanceof ApiError ? error.message : 'Something went wrong');
    } finally {
      this.busy.set(null);
    }
  }
}
