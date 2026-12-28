import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output, signal } from '@angular/core';
import type { AlbumEditionView } from '@offbeat/shared';
import { Api } from '../../core/api';
import { count, manageStyles, worker } from './manage-parts';

/** Which edition's track list says what a complete album is. */
@Component({
  selector: 'ob-edition-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: manageStyles,
  template: `
    <div class="panel" role="group" aria-label="Edition">
      <h3>Edition</h3>
      <p class="note">The track list of this edition decides which tracks are missing. Files are matched to the new list. None are moved or removed.</p>
      @if (editions(); as list) {
        <ul class="rows">
          @for (edition of list; track edition.releaseMbid) {
            <li>
              <span class="about">
                <span>{{ tracks(edition.tracks) }}, {{ edition.format }}</span>
                <span class="note">{{ edition.date ?? 'Date unknown' }}{{ edition.status ? ', ' + edition.status : '' }}</span>
              </span>
              @if (edition.current) {
                <span class="note">In use</span>
              } @else {
                <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Use the edition with ' + tracks(edition.tracks) + ', ' + edition.format + ', ' + (edition.date ?? 'date unknown')" (click)="use(edition)">Use</button>
              }
            </li>
          } @empty {
            <li class="note">MusicBrainz lists no editions with tracks.</li>
          }
        </ul>
      } @else if (!work.error()) {
        <p class="note" role="status">Asking MusicBrainz</p>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="closed.emit()">Close</button>
      </div>
    </div>
  `,
})
export class EditionPanel implements OnInit {
  private readonly api = inject(Api);
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  readonly changed = output<void>();

  protected readonly work = worker();
  protected readonly editions = signal<AlbumEditionView[] | null>(null);
  protected readonly tracks = (n: number) => count(n, 'track');

  ngOnInit() {
    void this.work.run(async () => this.editions.set(await this.api.get<AlbumEditionView[]>(`manage/albums/${this.mbid()}/editions`)));
  }

  protected async use({ releaseMbid }: AlbumEditionView) {
    const done = await this.work.run(() => this.api.put(`manage/albums/${this.mbid()}/edition`, { releaseMbid }));
    if (!done) return;
    this.editions.update((list) => list!.map((edition) => ({ ...edition, current: edition.releaseMbid === releaseMbid })));
    this.changed.emit();
  }
}
