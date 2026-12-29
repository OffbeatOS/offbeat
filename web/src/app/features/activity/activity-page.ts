import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ActivityHistory, ActivityItem, HistoryEvent, HistoryItem } from '@offbeat/shared';
import { ApiError } from '../../core/api';
import { ActivityStore } from '../../core/activity-store';
import { STATE_LABEL, percent, stateTone } from '../../shared/catalog/activity-labels';
import { Cover } from '../../shared/catalog/cover';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { timeAgo } from '../../shared/format';
import { Icon } from '../../shared/icon/icon';
import { Session } from '../../core/session';

type Filter = 'all' | 'progress' | 'failed' | 'history';

/** How much further back Show More goes, and the most the server gives. */
const HISTORY_STEP = 50;
const HISTORY_MOST = 500;

const EVENT_LABEL: Record<HistoryEvent, string> = {
  imported: 'Imported to library',
  upgraded: 'Upgraded in library',
  'not-found': 'Nothing downloaded',
  failed: 'Download failed',
  cancelled: 'Cancelled',
};

/**
 * Activity mockup: what needs attention, what is moving, and what happened.
 * Live over the shared event stream, so it updates without refreshing.
 */
@Component({
  selector: 'ob-activity-page',
  imports: [RouterLink, Cover, EmptyState, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './activity-page.scss',
  templateUrl: './activity-page.html',
})
export class ActivityPage {
  protected readonly store = inject(ActivityStore);
  /** Hides what the server would refuse this user (see Session.can). */
  protected readonly can = inject(Session).can;
  private readonly session = inject(Session);
  protected readonly isAdmin = computed(() => this.session.user()?.role === 'admin');

  protected readonly filters: { id: Filter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'progress', label: 'In Progress' },
    { id: 'failed', label: 'Failed' },
    { id: 'history', label: 'History' },
  ];
  protected readonly filter = signal<Filter>('all');
  protected readonly busy = signal<string | null>(null);
  /** Which button started what `busy` is about. */
  protected readonly running = signal<'retry' | 'import' | 'remove' | null>(null);
  protected readonly confirmCancel = signal<string | null>(null);
  /** The item asking whether its files go too, and what was ticked. */
  protected readonly dismissing = signal<string | null>(null);
  protected readonly deleteFiles = signal(false);
  protected readonly errors = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly expanded = signal<ReadonlySet<string>>(new Set());

  protected readonly snapshot = this.store.snapshot;
  protected readonly loaded = computed(() => this.snapshot().updatedAt !== null || this.snapshot().error !== null);
  protected readonly show = computed(() => {
    const filter = this.filter();
    return {
      attention: filter === 'all' || filter === 'failed',
      progress: filter === 'all' || filter === 'progress',
      history: filter === 'all' || filter === 'history',
    };
  });
  protected readonly empty = computed(() => {
    const { attention, inProgress, history } = this.snapshot();
    const show = this.show();
    return (
      (!show.attention || attention.length === 0) &&
      (!show.progress || inProgress.length === 0) &&
      (!show.history || history.length === 0)
    );
  });

  /** Set once somebody asked for more history than the snapshot has. */
  private readonly further = signal<ActivityHistory | null>(null);
  protected readonly loadingMore = signal(false);
  protected readonly moreError = signal('');
  protected readonly history = computed(() => this.further()?.items ?? this.snapshot().history);
  /** The snapshot does not say whether there is more, so a full one offers to look. */
  protected readonly canShowMore = computed(() => {
    const further = this.further();
    return further ? further.more && further.items.length < HISTORY_MOST : this.snapshot().history.length >= 30;
  });
  private readonly latest = computed(() => this.snapshot().history[0]?.id);

  constructor() {
    // Something new happened: what was loaded by hand is read again, just as far back.
    effect(() => {
      this.latest();
      const shown = untracked(this.further)?.items.length;
      if (shown) void this.loadHistory(shown);
    });
  }

  protected async showMore() {
    this.loadingMore.set(true);
    await this.loadHistory(Math.min(HISTORY_MOST, this.history().length + HISTORY_STEP));
    this.loadingMore.set(false);
  }

  private async loadHistory(limit: number) {
    try {
      this.further.set(await this.store.history(limit));
      this.moreError.set('');
    } catch (error) {
      this.moreError.set(error instanceof ApiError ? error.message : 'Could not load more');
    }
  }

  protected readonly eventLabel = EVENT_LABEL;
  protected isIn(item: HistoryItem): boolean {
    return item.event === 'imported' || item.event === 'upgraded';
  }

  protected readonly label = STATE_LABEL;
  protected readonly tone = stateTone;
  protected readonly percent = percent;
  protected readonly timeAgo = timeAgo;

  protected sub(item: { artistName: string; source: string }): string {
    return [item.artistName, item.source].filter(Boolean).join(', ');
  }

  /** Retrying a download never fetches the same release again. */
  protected retryHint(item: ActivityItem): string {
    return item.id.startsWith('add:') ? 'Try adding this again' : 'Look for another release of this album';
  }

  protected toggleDetails(id: string) {
    this.expanded.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  protected async retry(item: ActivityItem) {
    await this.run('retry', item.id, () => this.store.retry(item.id));
  }

  /** Takes the files as this album even though they matched poorly. */
  protected async importAnyway(item: ActivityItem) {
    await this.run('import', item.id, () => this.store.importAnyway(item.id));
  }

  /**
   * Clears a failed or blocked download from the list; there is nothing left to stop. With files
   * still there, it asks about those first. Never ticked beforehand.
   */
  protected async dismiss(item: ActivityItem) {
    if (item.canDeleteFiles && this.dismissing() !== item.id) {
      this.deleteFiles.set(false);
      this.dismissing.set(item.id);
      return;
    }
    const deleteFiles = !!item.canDeleteFiles && this.deleteFiles();
    await this.run('remove', item.id, () => this.store.cancel(item.id, deleteFiles ? { deleteFiles } : {}));
    if (!this.errors().has(item.id)) this.dismissing.set(null);
  }

  /** First click asks, second click removes the download. */
  protected async cancel(item: ActivityItem) {
    if (this.confirmCancel() !== item.id) {
      this.confirmCancel.set(item.id);
      return;
    }
    this.confirmCancel.set(null);
    await this.run('remove', item.id, () => this.store.cancel(item.id));
  }

  private async run(kind: 'retry' | 'import' | 'remove', id: string, action: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(id);
    this.running.set(kind);
    this.errors.update((map) => {
      const next = new Map(map);
      next.delete(id);
      return next;
    });
    try {
      await action();
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'That did not work';
      this.errors.update((map) => new Map(map).set(id, message));
    } finally {
      this.busy.set(null);
      this.running.set(null);
    }
  }
}
