import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { SearchBacklog, WantedAlbum, WantedKind, WantedResponse, WantedSort, WantedState } from '@offbeat/shared';
import { ActivityStore } from '../../core/activity-store';
import { Api, ApiError } from '../../core/api';
import { Session } from '../../core/session';
import { Cover } from '../../shared/catalog/cover';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { timeAgo, timeUntil } from '../../shared/format';
import { Icon } from '../../shared/icon/icon';

const PAGE = 100;
/** As many as the server answers with at once. */
const MOST = 500;
const TYPING_MS = 250;
/** After something moved in Activity, wait for the rest of it before asking again. */
const SETTLE_MS = 600;

const SORTS: { id: WantedSort; label: string }[] = [
  { id: 'released', label: 'Newest release' },
  { id: 'artist', label: 'Artist' },
  { id: 'searched', label: 'Last searched' },
];

/**
 * Wanted: monitored albums that are missing or could be better, what the last search for
 * each came to, and searching for some or all of them. No mockup; rows follow Activity.
 */
@Component({
  selector: 'ob-wanted-page',
  imports: [RouterLink, Cover, EmptyState, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './wanted-page.scss',
  templateUrl: './wanted-page.html',
})
export class WantedPage {
  private readonly api = inject(Api);
  private readonly session = inject(Session);
  /** Hides what the server would refuse this user (see Session.can). */
  protected readonly can = this.session.can;
  protected readonly isAdmin = computed(() => this.session.user()?.role === 'admin');

  protected readonly sorts = SORTS;
  protected readonly kind = signal<WantedKind>('missing');
  protected readonly query = signal('');
  protected readonly sort = signal<WantedSort>('released');
  private readonly limit = signal(PAGE);

  protected readonly data = signal<WantedResponse | null>(null);
  protected readonly loadError = signal('');
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly actionError = signal('');
  protected readonly confirmAll = signal(false);
  protected readonly selected = signal<ReadonlySet<string>>(new Set());
  protected readonly allSelected = computed(() => {
    const albums = this.data()?.albums ?? [];
    return albums.length > 0 && albums.every((album) => this.selected().has(album.mbid));
  });

  protected readonly stateLabel: Record<WantedState, string> = {
    searching: 'Searching',
    waiting: 'Waiting to be searched',
    downloading: 'Downloading',
    blocked: 'Downloaded, but not imported.',
  };
  protected readonly timeUntil = timeUntil;

  private typing: ReturnType<typeof setTimeout> | undefined;
  private settling: ReturnType<typeof setTimeout> | undefined;
  /** Only the answer to the latest question is shown. */
  private asked = 0;

  constructor() {
    void this.load();
    // Searches and downloads are followed over the activity stream; when they change, so does this list.
    const store = inject(ActivityStore);
    const moving = computed(() => [...store.byAlbum().values()].map((item) => `${item.id}:${item.state}`).sort().join());
    let before = untracked(moving);
    effect(() => {
      const now = moving();
      if (now === before) return;
      before = now;
      clearTimeout(this.settling);
      this.settling = setTimeout(() => void this.load(), SETTLE_MS);
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.typing);
      clearTimeout(this.settling);
    });
  }

  protected async load() {
    const mine = ++this.asked;
    this.loading.set(true);
    const params = new URLSearchParams({ kind: this.kind(), q: this.query().trim(), sort: this.sort(), limit: String(this.limit()) });
    try {
      const answer = await this.api.get<WantedResponse>(`wanted?${params}`);
      if (mine !== this.asked) return;
      this.data.set(answer);
      this.loadError.set('');
      // What is no longer shown cannot stay selected.
      const shown = new Set(answer.albums.map((album) => album.mbid));
      this.selected.update((chosen) => new Set([...chosen].filter((mbid) => shown.has(mbid))));
    } catch (error) {
      if (mine === this.asked) this.loadError.set(error instanceof ApiError ? error.message : 'Something went wrong');
    } finally {
      if (mine === this.asked) this.loading.set(false);
    }
  }

  protected show(kind: WantedKind) {
    this.kind.set(kind);
    this.startOver();
  }

  protected onQuery(value: string) {
    this.query.set(value);
    clearTimeout(this.typing);
    this.typing = setTimeout(() => this.startOver(), TYPING_MS);
  }

  protected onSort(value: WantedSort) {
    this.sort.set(value);
    this.startOver();
  }

  protected showMore() {
    this.limit.update((n) => Math.min(MOST, n + PAGE));
    void this.load();
  }

  protected toggle(mbid: string) {
    this.selected.update((chosen) => {
      const next = new Set(chosen);
      if (!next.delete(mbid)) next.add(mbid);
      return next;
    });
  }

  protected toggleAll() {
    this.selected.set(this.allSelected() ? new Set() : new Set((this.data()?.albums ?? []).map((album) => album.mbid)));
  }

  protected searchOne(album: WantedAlbum) {
    return this.act(async () => {
      await this.api.post(`albums/${album.mbid}/search`);
      return `Searching for ${album.title}.`;
    });
  }

  protected searchSelected() {
    return this.act(async () => this.started(await this.api.post<SearchBacklog>('wanted/search', { mbids: [...this.selected()] })));
  }

  protected searchAll() {
    return this.act(async () => this.started(await this.api.post<SearchBacklog>('wanted/search', { kind: this.kind(), q: this.query().trim() })));
  }

  protected stopSearching() {
    return this.act(async () => {
      await this.api.delete('wanted/search');
      return '';
    });
  }

  protected stopMonitoring() {
    const count = this.selected().size;
    return this.act(async () => {
      await this.api.post('wanted/unmonitor', { mbids: [...this.selected()] });
      return `Offbeat no longer looks for ${count === 1 ? 'that album' : `those ${count} albums`}. Files you have stay.`;
    });
  }

  protected released(album: WantedAlbum): string {
    return album.releaseDate ? `, ${album.releaseDate.slice(0, 4)}` : '';
  }

  /** What there is of it: "2 of 11 tracks", or "MP3 320, looking for Lossless". */
  protected have(album: WantedAlbum): string {
    if (album.kind === 'missing') return album.trackFileCount ? `${album.trackFileCount} of ${album.trackCount} tracks` : album.type;
    const now = album.quality ? QUALITY_LABEL[album.quality] : '';
    return album.upgradeUntil ? `${now}, looking for ${QUALITY_LABEL[album.upgradeUntil]}` : now;
  }

  protected searched(album: WantedAlbum): string {
    const last = album.searchedAt ? `Last searched ${timeAgo(album.searchedAt)}.` : 'Not searched yet.';
    if (!album.nextSearchAt || album.state || !this.data()?.connected) return last;
    const soon = Date.parse(album.nextSearchAt) - Date.now() < 60_000;
    return `${last} ${soon ? 'Its turn is coming up.' : `Next in ${timeUntil(album.nextSearchAt)}.`}`;
  }

  private startOver() {
    this.limit.set(PAGE);
    this.selected.set(new Set());
    this.confirmAll.set(false);
    this.message.set('');
    this.actionError.set('');
    void this.load();
  }

  private started({ waiting, finishesAt }: SearchBacklog): string {
    this.selected.set(new Set());
    return waiting && finishesAt ? '' : 'There was nothing to search: these albums are already being dealt with.';
  }

  private async act(run: () => Promise<string>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.message.set('');
    this.actionError.set('');
    try {
      this.message.set(await run());
      this.confirmAll.set(false);
    } catch (error) {
      this.actionError.set(error instanceof ApiError ? error.message : 'That did not work');
    } finally {
      this.busy.set(false);
    }
    await this.load();
  }
}
