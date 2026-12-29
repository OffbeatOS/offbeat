import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { ArtistDetail, QualityProfile, ReleaseSummary, ReleaseType, UpdateArtistRequest } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { AlbumCard } from '../../shared/catalog/album-card';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { Icon } from '../../shared/icon/icon';
import { PreviewButton } from '../../shared/player/preview-button';
import { Session } from '../../core/session';
import { ManageArtist } from '../manage/manage-artist';

/** At least some of its tracks are on disk. */
const isOwned = ({ status }: ReleaseSummary) => status.kind === 'in-library' || status.kind === 'partial';

type Filter = 'All' | 'Owned' | ReleaseType;
const FILTER_LABELS: Record<string, string> = { All: 'All', Owned: 'In Library', Album: 'Albums', EP: 'EPs', Compilation: 'Compilations' };

/**
 * Artist mockup, keyed by MusicBrainz id so the same page works before and
 * after adding. Library artists show each album's status; others show
 * their MusicBrainz discography with Add buttons.
 */
@Component({
  selector: 'ob-artist-page',
  imports: [AlbumCard, EmptyState, Icon, ManageArtist, PreviewButton],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './artist-page.scss',
  templateUrl: './artist-page.html',
})
export class ArtistPage {
  private readonly api = inject(Api);
  /** Hides what the server would refuse this user (see Session.can). */
  protected readonly can = inject(Session).can;

  /** Route parameter, via component input binding. */
  readonly mbid = input.required<string>();

  protected readonly artist = signal<ArtistDetail | null>(null);
  protected readonly loadError = signal<{ status: number; message: string } | null>(null);
  protected readonly busy = signal(false);
  protected readonly actionError = signal('');
  protected readonly filter = signal<Filter>('All');
  protected readonly bannerFailed = signal(false);
  /** To choose from; none until loaded, and none when no profile was made. */
  protected readonly profiles = signal<QualityProfile[]>([]);

  /** Only offer filters that make a difference: types this artist actually has, and what is in the library unless that is all or nothing. */
  protected readonly filters = computed(() => {
    const releases = this.artist()?.releases ?? [];
    const types = new Set(releases.map((r) => r.type));
    const owned = releases.filter(isOwned).length;
    const offered = {
      All: true,
      Owned: owned > 0 && owned < releases.length,
      Album: types.size > 1 && types.has('Album'),
      EP: types.size > 1 && types.has('EP'),
      Compilation: types.size > 1 && types.has('Compilation'),
    };
    return (['All', 'Owned', 'Album', 'EP', 'Compilation'] as const)
      .filter((id) => offered[id])
      .map((id) => ({ id, label: FILTER_LABELS[id]! }));
  });

  /** A filter can go away while it is chosen, for example when the last missing album arrives. */
  protected readonly shown = computed(() => (this.filters().some((f) => f.id === this.filter()) ? this.filter() : 'All'));

  protected readonly releases = computed(() => {
    const filter = this.shown();
    const releases = this.artist()?.releases ?? [];
    return filter === 'All' ? releases : releases.filter((r) => (filter === 'Owned' ? isOwned(r) : r.type === filter));
  });

  constructor() {
    // Reload when navigating from one artist to another (same component instance).
    effect(() => {
      const mbid = this.mbid();
      void this.load(mbid);
    });
    const choosesProfile = computed(() => !!this.artist()?.inLibrary && this.can('change-monitoring'));
    effect(() => {
      if (choosesProfile() && !untracked(this.profiles).length) void this.loadProfiles();
    });
  }

  protected async load(mbid = this.mbid()) {
    this.artist.set(null);
    this.loadError.set(null);
    this.filter.set('All');
    this.bannerFailed.set(false);
    const isCurrent = () => mbid === this.mbid();
    // What is known already, until the rest is here. A failure is for the other request to tell.
    void this.api
      .get<ArtistDetail>(`artists/${mbid}?quick=true`)
      .then((first) => isCurrent() && !this.artist() && !this.loadError() && this.artist.set(first))
      .catch(() => undefined);
    try {
      const artist = await this.api.get<ArtistDetail>(`artists/${mbid}`);
      if (isCurrent()) this.artist.set(artist);
    } catch (error) {
      if (!isCurrent()) return;
      this.artist.set(null);
      this.loadError.set(
        error instanceof ApiError ? { status: error.status, message: error.message } : { status: 0, message: 'Something went wrong' },
      );
    }
  }

  protected async addArtist() {
    await this.act(() => this.api.post<ArtistDetail>(`artists/${this.mbid()}`));
  }

  protected async toggleMonitored() {
    const monitored = !this.artist()?.monitored;
    const body: UpdateArtistRequest = { monitored };
    await this.act(() => this.api.patch<ArtistDetail>(`artists/${this.mbid()}`, body));
  }

  protected async setProfile(value: string) {
    const body: UpdateArtistRequest = { profileId: value ? Number(value) : null };
    await this.act(() => this.api.patch<ArtistDetail>(`artists/${this.mbid()}`, body));
  }

  private async loadProfiles() {
    try {
      this.profiles.set(await this.api.get<QualityProfile[]>('profiles'));
    } catch {
      // the choice is not offered then; the rest of the page does not need it
    }
  }

  /** After a single album add, refresh so the header and other albums reflect it. */
  protected async onAlbumAdded() {
    try {
      this.artist.set(await this.api.get<ArtistDetail>(`artists/${this.mbid()}`));
    } catch {
      // the card already shows its new status; a failed refresh is not worth an error
    }
  }

  private async act(run: () => Promise<ArtistDetail>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.actionError.set('');
    try {
      this.artist.set(await run());
    } catch (error) {
      this.actionError.set(error instanceof ApiError ? error.message : 'Something went wrong');
    } finally {
      this.busy.set(false);
    }
  }
}
