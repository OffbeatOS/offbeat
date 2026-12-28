import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { RenamePlan, RenameRequest, RenameResult } from '@offbeat/shared';
import { Api } from '../../core/api';
import { count, manageStyles, worker } from './manage-parts';

const BATCH = 50;

/** Shows the names files would get from the template, and renames them. */
@Component({
  selector: 'ob-rename-panel',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      li {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 0;
        border-top: 1px solid var(--divider);
      }

      .to {
        color: var(--text);
      }

      .note a {
        color: var(--text-2);
        text-decoration: underline;
      }
    `,
  ],
  template: `
    <div class="panel" role="group" aria-label="Rename files">
      <h3>Rename Files</h3>
      @if (plan(); as p) {
        @if (p.files.length) {
          <p class="note">{{ summary() }} Names follow the template in <a routerLink="/settings/library">Settings, Library</a>.</p>
          <ul>
            @for (file of p.files.slice(0, shown()); track file.id) {
              <li>
                <span class="path"><span class="visually-hidden">From </span>{{ file.from }}</span>
                <span class="path to"><span class="visually-hidden">To </span>{{ file.to }}</span>
                @if (file.problem) {
                  <span class="error">Keeps its name. {{ file.problem }}</span>
                }
              </li>
            }
          </ul>
          @if (p.files.length > shown()) {
            <div class="actions">
              <button class="btn btn-ghost btn-sm" type="button" (click)="more()">Show More</button>
            </div>
          }
        } @else {
          <p class="note" role="status">{{ p.unchanged ? 'Every file has the right name already.' : 'There are no files to rename.' }}</p>
        }
      } @else if (!work.error()) {
        <p class="note" role="status">Working out the new names</p>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" [disabled]="renaming()" (click)="closed.emit()">Close</button>
        @if (ready() && !work.error()) {
          <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="rename()">
            {{ renaming() ? 'Renaming' : 'Rename ' + files(ready()) }}
          </button>
        } @else if (work.error()) {
          <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="load()">Look Again</button>
        }
      </div>
    </div>
  `,
})
export class RenamePanel implements OnInit {
  private readonly api = inject(Api);
  readonly kind = input.required<'artists' | 'albums'>();
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  readonly renamed = output<void>();

  protected readonly work = worker();
  protected readonly plan = signal<RenamePlan | null>(null);
  protected readonly renaming = signal(false);
  protected readonly shown = signal(BATCH);
  protected readonly ready = computed(() => this.plan()?.files.filter((file) => !file.problem).length ?? 0);
  protected readonly summary = computed(() => {
    const plan = this.plan();
    if (!plan) return '';
    const kept = plan.files.length - this.ready();
    return [
      `${count(this.ready(), 'file gets', 'files get')} a new name.`,
      kept ? `${count(kept, 'file keeps', 'files keep')} the old one.` : '',
      plan.beside ? `${count(plan.beside, 'other file', 'other files')} beside them, like covers, ${plan.beside === 1 ? 'moves' : 'move'} along.` : '',
    ]
      .filter(Boolean)
      .join(' ');
  });
  protected readonly files = (n: number) => count(n, 'File');

  ngOnInit() {
    void this.load();
  }

  protected more() {
    this.shown.update((n) => n + BATCH);
  }

  protected async load() {
    await this.work.run(async () => this.plan.set(await this.api.get<RenamePlan>(this.url())));
  }

  protected async rename() {
    const body: RenameRequest = { token: this.plan()!.token };
    this.renaming.set(true);
    const done = await this.work.run(async () => void (await this.api.post<RenameResult>(this.url(), body)));
    this.renaming.set(false);
    if (!done) return;
    this.renamed.emit();
    await this.load();
  }

  private url() {
    return `manage/${this.kind()}/${this.mbid()}/rename`;
  }
}
