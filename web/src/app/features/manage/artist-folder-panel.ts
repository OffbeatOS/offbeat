import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { ArtistFolderView, FileJobView, MovePlan, MoveRequest } from '@offbeat/shared';
import { Api } from '../../core/api';
import { formatBytes } from '../../shared/format';
import { FileJobProgress, followJob } from './file-job';
import { count, manageStyles, worker } from './manage-parts';

/** Which music folder new albums of an artist go to, and moving the ones they have there too. */
@Component({
  selector: 'ob-artist-folder-panel',
  imports: [FileJobProgress],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      .plan {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding-top: 14px;
        border-top: 1px solid var(--divider);
      }

      .staying li {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 0;
      }
    `,
  ],
  template: `
    <div class="panel" role="group" aria-label="Music folder">
      <h3>Music Folder</h3>
      <p class="note">New albums go to the folder you choose. Files that are there already stay where they are, unless you move them.</p>
      @if (view(); as v) {
        @for (folder of v.folders; track folder.id) {
          <label class="choice">
            <input type="radio" name="artist-folder" [checked]="v.current === folder.id" [disabled]="work.busy() || jobs.running()" (change)="use(folder.id)" />
            <span>
              <span class="path">{{ folder.path }}</span>
              <span class="note">{{ files(folder.files) }} of this artist</span>
            </span>
          </label>
        }
        @if (v.current === null) {
          <p class="note">Nothing is chosen yet. Offbeat uses the folder with most of this artist's files, or the one with the most room.</p>
        }
      }
      @if (jobs.job(); as job) {
        <ob-file-job [job]="job" doing="Moving" did="moved" (stopped)="jobs.stop()" />
      }
      @if (plan(); as p) {
        <div class="plan">
          @if (p.files) {
            <p class="note">{{ summary() }}</p>
          } @else {
            <p class="note" role="status">There is nothing that can be moved.</p>
          }
          @if (p.staying.length) {
            <ul class="staying">
              @for (file of p.staying.slice(0, 20); track file.path) {
                <li>
                  <span class="path">{{ file.path }}</span>
                  <span class="error">Stays where it is. {{ file.problem }}</span>
                </li>
              }
            </ul>
            @if (p.staying.length > 20) {
              <p class="note">And {{ files(p.staying.length - 20) }} more.</p>
            }
          }
          @if (p.problem) {
            <p class="error" role="alert">{{ p.problem }}</p>
          }
        </div>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="closed.emit()">Close</button>
        @if (!jobs.running()) {
          @if (plan(); as p) {
            @if (p.files && !p.problem) {
              <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="move(p)">Move {{ p.files }} {{ p.files === 1 ? 'File' : 'Files' }}</button>
            }
          } @else if (elsewhere()) {
            <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="look()">{{ work.busy() ? 'Working it out' : 'Move ' + elsewhere() + (elsewhere() === 1 ? ' File' : ' Files') + ' There' }}</button>
          }
        }
      </div>
    </div>
  `,
})
export class ArtistFolderPanel implements OnInit {
  private readonly api = inject(Api);
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  /** Files are in another place now. */
  readonly moved = output<void>();

  protected readonly work = worker();
  protected readonly view = signal<ArtistFolderView | null>(null);
  protected readonly plan = signal<MovePlan | null>(null);
  protected readonly jobs = followJob('move', this.mbid, () => {
    void this.load();
    this.moved.emit();
  });
  /** Files that are not in the chosen folder. */
  protected readonly elsewhere = computed(() => {
    const view = this.view();
    if (!view || view.current === null) return 0;
    return view.folders.filter((folder) => folder.id !== view.current).reduce((sum, folder) => sum + folder.files, 0);
  });
  protected readonly summary = computed(() => {
    const plan = this.plan();
    if (!plan) return '';
    const beside = plan.beside ? ` and ${count(plan.beside, 'other file', 'other files')} beside them, like covers,` : '';
    const room = plan.freeBytes === null ? '' : `, which has ${formatBytes(plan.freeBytes)} free`;
    return `${this.files(plan.files)}${beside} (${formatBytes(plan.bytes)}) will move to ${plan.to}${room}. ${
      plan.copies ? 'It is another disk, so everything is copied and checked before the old files go. This can take a while.' : 'It is on the same disk, so this is quick.'
    } File names stay as they are.`;
  });
  protected readonly files = (n: number) => count(n, 'file');

  ngOnInit() {
    void this.load().then(() => this.jobs.resume().catch(() => undefined));
  }

  protected async use(rootFolderId: number) {
    this.plan.set(null);
    const before = this.view();
    const done = await this.work.run(async () => this.view.set(await this.api.put<ArtistFolderView>(this.url('folder'), { rootFolderId })));
    // The browser has moved the mark already. A new object puts it back where it was.
    if (!done && before) this.view.set({ ...before, folders: before.folders.map((folder) => ({ ...folder })) });
  }

  protected look() {
    return this.work.run(async () => this.plan.set(await this.api.get<MovePlan>(`${this.url('move')}?to=${this.view()!.current}`)));
  }

  protected async move({ token }: MovePlan) {
    const body: MoveRequest = { rootFolderId: this.view()!.current!, token };
    await this.work.run(async () => this.jobs.follow(await this.api.post<FileJobView>(this.url('move'), body)));
    // A preview is good for one try.
    this.plan.set(null);
  }

  private async load() {
    await this.work.run(async () => this.view.set(await this.api.get<ArtistFolderView>(this.url('folder'))));
  }

  private url(what: 'folder' | 'move') {
    return `manage/artists/${this.mbid()}/${what}`;
  }
}
