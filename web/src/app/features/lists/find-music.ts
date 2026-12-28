import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output, signal } from '@angular/core';
import type { ListItemKind, SearchResponse } from '@offbeat/shared';
import { Api } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { worker } from '../manage/manage-parts';
import { listStyles } from './list-styles';

export interface FoundMusic {
  kind: ListItemKind;
  mbid: string;
  name: string;
  artistName: string | null;
  /** What tells it apart from others of the same name. */
  detail: string;
}

/** Looks up an artist or album on MusicBrainz and lets someone point at the right one. */
@Component({
  selector: 'ob-find-music',
  imports: [FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    listStyles,
    `
      :host {
        flex: 1 1 100%;
        gap: 12px;
      }

      form {
        display: flex;
        align-items: flex-end;
        flex-wrap: wrap;
        gap: 10px;
        max-width: 560px;
      }

      ob-field {
        flex: 1 1 220px;
      }
    `,
  ],
  template: `
    <form (submit)="$event.preventDefault(); search()" novalidate>
      <ob-field [label]="label()">
        <input class="input" type="text" maxlength="100" autocomplete="off" [value]="text()" (input)="text.set($any($event.target).value)" />
      </ob-field>
      <button class="btn btn-outline" type="submit" [disabled]="work.busy() || text().trim().length < 2">{{ work.busy() ? 'Searching' : 'Search' }}</button>
    </form>
    @if (work.error()) {
      <p class="error" role="alert">{{ work.error() }}</p>
    }
    @if (found(); as list) {
      @if (list.length) {
        <ul class="rows">
          @for (item of list; track item.mbid) {
            <li>
              <span class="what">{{ item.name }}<span class="note">{{ item.detail }}</span></span>
              <button class="btn btn-outline btn-sm" type="button" [disabled]="busy()" [attr.aria-label]="action() + ' ' + item.name + ', ' + item.detail" (click)="picked.emit(item)">
                {{ action() }}
              </button>
            </li>
          }
        </ul>
      } @else {
        <p class="note" role="status">Nothing found. Try other words.</p>
      }
    }
  `,
})
export class FindMusic implements OnInit {
  private readonly api = inject(Api);
  readonly label = input('Search MusicBrainz');
  /** What the button at each result says. */
  readonly action = input.required<string>();
  /** Only this kind, or both. */
  readonly kind = input<ListItemKind | null>(null);
  readonly start = input('');
  /** The last pick is still being dealt with. */
  readonly busy = input(false);
  readonly picked = output<FoundMusic>();

  protected readonly text = signal('');
  protected readonly found = signal<FoundMusic[] | null>(null);
  protected readonly work = worker();

  ngOnInit() {
    this.text.set(this.start().slice(0, 100));
  }

  protected search() {
    const q = this.text().trim();
    if (q.length < 2) return;
    return this.work.run(async () => {
      const { top, artists, albums } = await this.api.get<SearchResponse>(`search?q=${encodeURIComponent(q)}`);
      const all: FoundMusic[] = [
        ...[...(top?.kind === 'artist' ? [top.artist] : []), ...artists].map((a) => ({
          kind: 'artist' as const,
          mbid: a.mbid,
          name: a.name,
          artistName: null,
          detail: ['Artist', a.disambiguation, a.genres.slice(0, 2).join(', ')].filter(Boolean).join(', '),
        })),
        ...albums.map((a) => ({
          kind: 'album' as const,
          mbid: a.mbid,
          name: a.title,
          artistName: a.artistName,
          detail: [a.type, `by ${a.artistName}`, a.year].filter(Boolean).join(', '),
        })),
      ];
      this.found.set(all.filter((item) => !this.kind() || item.kind === this.kind()));
    });
  }
}
