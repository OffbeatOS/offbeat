import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { ImportAlbum, ImportChoice, ImportFile, ImportFolders, ImportLook, ImportSource, ManualImportResult, ReleaseSummary, SearchResponse } from '@offbeat/shared';
import { Api } from '../../core/api';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { formatBytes, formatDuration } from '../../shared/format';
import { Page } from '../../shared/page/page';
import { count, manageStyles, worker } from './manage-parts';

/** What a file's select holds: nothing, or an album with one of its tracks ("mbid|1-3") or none ("mbid|"). */
const LEAVE_OUT = '';

/**
 * Sorting files by hand (admins). Starts from a blocked download, or from a
 * folder in the music or downloads folders, shows what Offbeat thinks each
 * file is, and imports what the person settles on.
 */
@Component({
  selector: 'ob-import-page',
  imports: [Page, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      :host {
        max-width: none;
      }

      section {
        display: flex;
        flex-direction: column;
        gap: 14px;
        max-width: 900px;
      }

      .folder {
        width: 100%;
        min-height: var(--touch-target);
        padding: 0;
        border: 0;
        background: none;
        color: var(--text);
        font: inherit;
        font-size: 14px;
        text-align: left;
        overflow-wrap: anywhere;
        cursor: pointer;
      }

      .folder:hover {
        color: var(--text-2);
      }

      form {
        display: flex;
        gap: 10px;
      }

      .file {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 320px);
        align-items: center;
        gap: 8px 20px;
        padding: 12px 0;
        border-top: 1px solid var(--divider);
      }

      .file .error {
        grid-column: 1 / -1;
      }

      .done {
        color: var(--text-2);
        text-decoration: underline;
      }

      @media (max-width: 760px) {
        .file {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    `,
  ],
  template: `
    <ob-page heading="Import Files">
      @if (result(); as done) {
        <section>
          <p role="status">{{ done }}</p>
          <div class="actions">
            <a class="btn btn-outline btn-sm" routerLink="/library">Go to Library</a>
            <button class="btn btn-ghost btn-sm" type="button" (click)="startOver()">Import More</button>
          </div>
        </section>
      } @else if (source()) {
        @if (look(); as found) {
          <section>
            @if (found.download; as from) {
              <h2>{{ from.title }}</h2>
              @if (from.error) {
                <p class="note">Offbeat did not import this by itself. {{ from.error }}</p>
              }
            } @else {
              <h2 class="path">{{ path() }}</h2>
            }
            <p class="note">
              Choose the album and track of each file.
              {{ found.moves ? 'Imported files go into your library and are named like the rest of it. Ones a torrent client shares also stay where they are.' : 'The files stay where they are. Only what Offbeat knows about them changes.' }}
              Files you leave out are not touched.
            </p>
          </section>

          <section>
            <h3>Albums</h3>
            @if (albums().length) {
              <ul>
                @for (album of albums(); track album.mbid) {
                  <li>{{ album.title }} <span class="note">{{ album.artist }}{{ album.year ? ', ' + album.year : '' }}, {{ tracksOf(album) }}</span></li>
                }
              </ul>
            } @else {
              <p class="note">Offbeat is not sure which album this is. Search for it, then choose a track for each file.</p>
            }
            <form role="search" (submit)="search($event, query.value)">
              <input #query class="input" type="search" placeholder="Add another album" aria-label="Search for an album" autocomplete="off" />
              <button class="btn btn-outline" type="submit" [disabled]="searching.busy()">{{ searching.busy() ? 'Searching' : 'Search' }}</button>
            </form>
            @if (searching.error()) {
              <p class="error" role="alert">{{ searching.error() }}</p>
            }
            @if (hits(); as list) {
              <ul class="rows">
                @for (hit of list; track hit.mbid) {
                  <li>
                    <span class="about">
                      <span>{{ hit.title }}</span>
                      <span class="note">{{ hit.artistName }}{{ hit.year ? ', ' + hit.year : '' }}, {{ hit.type }}</span>
                    </span>
                    <button class="btn btn-outline btn-sm" type="button" [disabled]="searching.busy()" [attr.aria-label]="'Add ' + hit.title + ' by ' + hit.artistName" (click)="add(hit)">Add</button>
                  </li>
                } @empty {
                  <li class="note">No other albums found.</li>
                }
              </ul>
            }
          </section>

          <section>
            <h3>Files</h3>
            <ul>
              @for (file of files(); track file.path) {
                <li class="file">
                  <span class="about">
                    <span class="path">{{ file.name }}</span>
                    <span class="note">{{ describe(file) }}</span>
                  </span>
                  <span class="select">
                    <select class="input" [attr.aria-label]="'Track for ' + file.name" [disabled]="work.busy()" (change)="choose(file, $any($event.target).value)">
                      <option value="" [selected]="!choiceOf(file)">Leave out</option>
                      @for (album of albums(); track album.mbid) {
                        <optgroup [label]="album.title">
                          @for (track of album.tracks; track track.medium + '-' + track.position) {
                            <option [value]="album.mbid + '|' + track.medium + '-' + track.position" [selected]="choiceOf(file) === album.mbid + '|' + track.medium + '-' + track.position">
                              {{ number(album, track) }} {{ track.title }}{{ track.hasFile ? ' (has a file)' : '' }}
                            </option>
                          }
                          <option [value]="album.mbid + '|'" [selected]="choiceOf(file) === album.mbid + '|'">Not on the track list</option>
                        </optgroup>
                      }
                    </select>
                  </span>
                  @if (clashes().has(choiceOf(file))) {
                    <span class="error">Another file is on this track too.</span>
                  }
                </li>
              } @empty {
                <li class="note">There is no music here.</li>
              }
            </ul>
            @if (found.unreadable.length) {
              <p class="error">{{ unreadable(found.unreadable) }}</p>
            }
            @if (replacing()) {
              <p class="note" role="status">
                {{ replacing() === 1 ? 'One of these tracks has' : replacing() + ' of these tracks have' }} a file already. It goes to the recycle folder, unless you put it on another track here.
              </p>
            }
          </section>
        } @else if (!work.error()) {
          <p class="note" role="status">Reading the files. This can take a moment.</p>
        }
        @if (work.error()) {
          <p class="error" role="alert">{{ work.error() }}</p>
        }
        <div class="actions">
          <button class="btn btn-outline btn-sm" type="button" [disabled]="importing()" (click)="startOver()">Choose Another Folder</button>
          @if (chosen().length) {
            <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy() || !!clashes().size" (click)="import()">
              {{ importing() ? 'Importing' : 'Import ' + fileCount(chosen().length) }}
            </button>
          }
        </div>
      } @else {
        <section>
          <p class="note">Pick a folder with music that Offbeat could not sort by itself.</p>
          @if (folders(); as at) {
            @if (at.path !== null) {
              <h2 class="path">{{ at.path }}</h2>
              <div class="actions">
                <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="browse(at.parent)">Back</button>
                @if (at.files || at.folders.length) {
                  <button class="btn btn-primary btn-sm" type="button" (click)="open(at.path)">Use This Folder</button>
                }
              </div>
              <p class="note">{{ at.files ? fileCount(at.files) + ' here' : 'No music right in this folder' }}</p>
              <ul class="rows">
                @for (name of at.folders; track name) {
                  <li><button class="folder" type="button" [disabled]="work.busy()" (click)="browse(join(at.path, name))">{{ name }}</button></li>
                }
              </ul>
            } @else {
              @if (at.unmatched.length) {
                <h2>Without an album</h2>
                <ul class="rows">
                  @for (folder of at.unmatched.slice(0, 100); track folder.path) {
                    <li>
                      <button class="folder" type="button" (click)="open(folder.path)">{{ folder.path }}</button>
                      <span class="note">{{ fileCount(folder.files) }}</span>
                    </li>
                  }
                </ul>
              }
              <h2>Folders</h2>
              <ul class="rows">
                @for (place of at.places; track place.path) {
                  <li>
                    <button class="folder" type="button" (click)="browse(place.path)">{{ place.path }}</button>
                    <span class="note">{{ place.kind === 'library' ? 'Music' : 'Downloads' }}</span>
                  </li>
                } @empty {
                  <li class="note">Add a music folder in Settings, Library first.</li>
                }
              </ul>
            }
          }
          @if (work.error()) {
            <p class="error" role="alert">{{ work.error() }}</p>
          }
        </section>
      }
    </ob-page>
  `,
})
export class ImportPage {
  private readonly api = inject(Api);
  private readonly router = inject(Router);
  /** From the address: a blocked download ("download:12"), or a folder. */
  readonly download = input<string>();
  readonly path = input<string>();

  protected readonly work = worker();
  protected readonly searching = worker();
  protected readonly importing = signal(false);
  protected readonly folders = signal<ImportFolders | null>(null);
  protected readonly look = signal<ImportLook | null>(null);
  protected readonly albums = signal<ImportAlbum[]>([]);
  protected readonly hits = signal<ReleaseSummary[] | null>(null);
  protected readonly choices = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly result = signal('');

  protected readonly source = computed<ImportSource | null>(() => {
    const id = Number(/(\d+)$/.exec(this.download() ?? '')?.[1] ?? 0);
    const path = this.path();
    return id ? { downloadId: id } : path ? { path } : null;
  });
  protected readonly files = computed(() => this.look()?.groups.flatMap((group) => group.files) ?? []);
  protected readonly chosen = computed(() => this.files().filter((file) => this.choiceOf(file) !== LEAVE_OUT));
  /** Tracks that more than one file is on. */
  protected readonly clashes = computed<ReadonlySet<string>>(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const file of this.chosen()) {
      const choice = this.choiceOf(file);
      if (choice.endsWith('|')) continue;
      if (seen.has(choice)) twice.add(choice);
      seen.add(choice);
    }
    return twice;
  });
  /** Chosen tracks that another file has now. */
  protected readonly replacing = computed(() => this.chosen().filter((file) => this.choiceOf(file) !== nowOn(file) && this.trackOf(this.choiceOf(file))?.hasFile).length);

  protected readonly fileCount = (n: number) => count(n, 'file');

  constructor() {
    effect(() => {
      const source = this.source();
      untracked(() => void (source ? this.read(source) : this.browse(null)));
    });
  }

  protected choiceOf(file: ImportFile): string {
    return this.choices().get(file.path) ?? LEAVE_OUT;
  }

  protected choose(file: ImportFile, choice: string) {
    this.choices.update((now) => new Map(now).set(file.path, choice));
  }

  protected tracksOf = (album: ImportAlbum) => count(album.tracks.length, 'track');

  protected number(album: ImportAlbum, { medium, position }: { medium: number; position: number }): string {
    return album.tracks.some((track) => track.medium !== album.tracks[0]!.medium) ? `${medium}-${position}` : String(position);
  }

  protected describe(file: ImportFile): string {
    const on = nowOn(file);
    const track = this.trackOf(on);
    return [
      file.title ? `Tagged ${file.track ? `${file.track}. ` : ''}${file.title}` : 'No title in its tags',
      QUALITY_LABEL[file.quality],
      file.durationMs === null ? '' : formatDuration(file.durationMs / 1000),
      formatBytes(file.size),
      track ? `now on ${track.title}` : file.albumMbid ? 'now on an album' : '',
    ]
      .filter(Boolean)
      .join(', ');
  }

  protected unreadable(paths: string[]): string {
    const names = paths.slice(0, 3).map((path) => path.split(/[\\/]/).at(-1));
    return `${count(paths.length, 'file is', 'files are')} damaged or not really audio: ${names.join(', ')}${paths.length > 3 ? ', and more' : ''}.`;
  }

  /** With the slashes the server's own paths have. */
  protected join(folder: string, name: string): string {
    const slash = folder.includes('\\') ? '\\' : '/';
    return folder.endsWith(slash) ? folder + name : folder + slash + name;
  }

  protected async browse(path: string | null) {
    await this.work.run(async () => this.folders.set(await this.api.get<ImportFolders>(`manage/import/folders${path === null ? '' : `?path=${encodeURIComponent(path)}`}`)));
  }

  protected open(path: string) {
    void this.router.navigate(['/manage/import'], { queryParams: { path } });
  }

  protected startOver() {
    this.result.set('');
    if (!this.source()) return void this.browse(null);
    void this.router.navigate(['/manage/import']);
  }

  protected async search(event: Event, query: string) {
    event.preventDefault();
    if (query.trim().length < 2) return;
    await this.searching.run(async () => {
      const { top, albums } = await this.api.get<SearchResponse>(`search?q=${encodeURIComponent(query.trim())}`);
      const all = [...(top?.kind === 'album' ? [top.album] : []), ...albums];
      const known = new Set(this.albums().map((album) => album.mbid));
      this.hits.set(all.filter((album, i) => !known.has(album.mbid) && all.findIndex((other) => other.mbid === album.mbid) === i).slice(0, 12));
    });
  }

  /** Files that are still left out go on the album's tracks they fit. */
  protected async add(hit: ReleaseSummary) {
    const waiting = this.files().filter((file) => this.choiceOf(file) === LEAVE_OUT && !file.albumMbid);
    await this.searching.run(async () => {
      await this.match(hit.mbid, waiting.length ? waiting : this.files());
      this.hits.set(null);
    });
  }

  protected async import() {
    const files = this.chosen().map((file): ImportChoice => {
      const [albumMbid, track] = this.choiceOf(file).split('|') as [string, string];
      const [medium, position] = track.split('-').map(Number);
      return {
        path: file.path,
        size: file.size,
        modifiedAt: file.modifiedAt,
        albumMbid,
        releaseMbid: this.albums().find((album) => album.mbid === albumMbid)!.releaseMbid,
        track: track ? { medium: medium!, position: position! } : null,
      };
    });
    this.importing.set(true);
    await this.work.run(async () => {
      const done = await this.api.post<ManualImportResult>('manage/import', { source: this.source(), files });
      this.result.set(`${count(done.files, 'file is', 'files are')} in your library.`);
    });
    this.importing.set(false);
  }

  private async read(source: ImportSource) {
    this.look.set(null);
    this.albums.set([]);
    this.hits.set(null);
    this.choices.set(new Map());
    this.result.set('');
    await this.work.run(async () => {
      const look = await this.api.post<ImportLook>('manage/import/look', source);
      this.look.set(look);
      const groups = new Map<string, ImportFile[]>();
      for (const { albumMbid, files } of look.groups) if (albumMbid) groups.set(albumMbid, [...(groups.get(albumMbid) ?? []), ...files]);
      for (const [albumMbid, files] of groups) await this.match(albumMbid, files);
    });
  }

  private async match(albumMbid: string, files: ImportFile[]) {
    const source = this.source();
    const album = await this.api.post<ImportAlbum>('manage/import/match', { source, albumMbid, paths: files.map((file) => file.path) });
    // They may have gone on to another folder meanwhile.
    if (source !== this.source()) return;
    this.albums.update((list) => [...list.filter((other) => other.mbid !== album.mbid), album]);
    const byPath = new Map(files.map((file) => [file.path, file]));
    this.choices.update((now) => {
      const next = new Map(now);
      for (const { path, medium, position } of album.matches) {
        // What the library has on an album already stays as it is, unless they change it.
        if (!byPath.get(path)?.albumMbid && !next.get(path)) next.set(path, `${album.mbid}|${medium}-${position}`);
      }
      return next;
    });
  }

  private trackOf(choice: string) {
    const [mbid, at] = choice.split('|');
    return this.albums()
      .find((album) => album.mbid === mbid)
      ?.tracks.find((track) => `${track.medium}-${track.position}` === at);
  }
}

const nowOn = (file: ImportFile) => (file.albumMbid ? `${file.albumMbid}|${file.albumTrack ?? ''}` : LEAVE_OUT);
