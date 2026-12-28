import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { CalendarFeed, CalendarRelease, CalendarResponse } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { Cover } from '../../shared/catalog/cover';
import { ReleaseAction } from '../../shared/catalog/release-action';
import { EmptyState } from '../../shared/empty-state/empty-state';

// Release dates are days, not moments: read and written as UTC so that no time zone moves them.
const MONTH = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const WEEKDAY = new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' });

/** Calendar: upcoming and recent releases of monitored artists by month, and the feed for calendar apps. No mockup. */
@Component({
  selector: 'ob-calendar-page',
  imports: [RouterLink, Cover, EmptyState, ReleaseAction],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './calendar-page.scss',
  templateUrl: './calendar-page.html',
})
export class CalendarPage {
  private readonly api = inject(Api);
  private readonly document = inject(DOCUMENT);

  protected readonly data = signal<CalendarResponse | null>(null);
  protected readonly loadError = signal('');
  protected readonly tab = signal<'upcoming' | 'recent'>('upcoming');

  private readonly path = signal<string | null>(null);
  protected readonly feed = computed(() => {
    const path = this.path();
    return path && new URL(path, this.document.baseURI).href;
  });
  protected readonly feedError = signal('');
  protected readonly busy = signal(false);
  protected readonly copied = signal(false);
  protected readonly confirming = signal(false);

  /** In the order the server gives, which is by date. */
  protected readonly months = computed(() => {
    const months: { key: string; label: string; releases: CalendarRelease[] }[] = [];
    for (const release of this.data()?.[this.tab()] ?? []) {
      const key = release.releaseDate.slice(0, 7);
      let month = months.find((m) => m.key === key);
      if (!month) months.push((month = { key, label: monthLabel(key), releases: [] }));
      month.releases.push(release);
    }
    return months;
  });

  constructor() {
    void this.load();
    void this.setFeed(() => this.api.get<CalendarFeed>('calendar/feed'));
  }

  protected async load() {
    try {
      this.data.set(await this.api.get<CalendarResponse>('calendar'));
      this.loadError.set('');
    } catch (error) {
      this.loadError.set(error instanceof ApiError ? error.message : 'Something went wrong');
    }
  }

  protected dayOf({ releaseDate }: CalendarRelease): { number: number; weekday: string } | null {
    if (releaseDate.length !== 10) return null;
    const date = new Date(releaseDate);
    return { number: date.getUTCDate(), weekday: WEEKDAY.format(date) };
  }

  /** The first address, or a new one that replaces it. */
  protected renew() {
    return this.setFeed(() => this.api.post<CalendarFeed>('calendar/feed'));
  }

  protected turnOff() {
    return this.setFeed(() => this.api.delete<CalendarFeed>('calendar/feed'));
  }

  protected async copy(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      this.copied.set(true);
    } catch {
      // Browsers only allow it over HTTPS.
      this.feedError.set('Could not copy. Select the address and copy it yourself.');
    }
  }

  private async setFeed(ask: () => Promise<CalendarFeed>) {
    this.busy.set(true);
    this.feedError.set('');
    this.copied.set(false);
    try {
      this.path.set((await ask()).path);
      this.confirming.set(false);
    } catch (error) {
      this.feedError.set(error instanceof ApiError ? error.message : 'Something went wrong');
    } finally {
      this.busy.set(false);
    }
  }
}

const monthLabel = (key: string) => (key.length === 7 ? MONTH.format(new Date(key)) : `Sometime in ${key}`);
