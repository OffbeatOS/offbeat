import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import {
  DOWNLOAD_CLIENT_NAMES,
  DOWNLOAD_CLIENT_PROTOCOLS,
  type DownloadClientKind,
  type DownloadClientRequest,
  type DownloadClientView,
  type DownloadClientsView,
  type PathMap,
  type TorrentRules,
} from '@offbeat/shared';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';
import { Api, ApiError } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Toggle } from '../../shared/toggle/toggle';

/** What is particular about setting up each program. */
const PROGRAMS: Record<DownloadClientKind, { example: string; username?: string; password?: string; category: string }> = {
  sabnzbd: { example: 'http://sabnzbd:8080', category: 'The SABnzbd category Offbeat files its downloads under' },
  nzbget: {
    example: 'http://nzbget:6789',
    username: 'ControlUsername in NZBGet, under Settings, Security',
    password: 'ControlPassword in NZBGet, under Settings, Security',
    category: 'The NZBGet category Offbeat files its downloads under',
  },
  qbittorrent: {
    example: 'http://qbittorrent:8080',
    username: 'The one of its Web UI, in Options, Web UI',
    password: 'The one of its Web UI, in Options, Web UI',
    category: 'The qBittorrent category Offbeat files its torrents under',
  },
  transmission: {
    example: 'http://transmission:9091',
    username: 'Leave empty if Transmission asks for none',
    password: 'Leave empty if Transmission asks for none',
    category: 'Transmission has no categories, so Offbeat puts this on its torrents as a label',
  },
  deluge: {
    example: 'http://deluge:8112',
    password: "The one of Deluge's Web UI",
    category: 'With the Label plugin on, the label Offbeat files its torrents under',
  },
};
/** Either limit alone is fine, but not neither. */
const DEFAULT_RATIO = 2;

/**
 * One download client: its address, login, and category, checked with the client when saved, and
 * where it puts finished downloads. Used by Settings and by the setup wizard. A saved key or
 * password never comes back to the browser.
 */
@Component({
  selector: 'ob-download-client-form',
  imports: [ReactiveFormsModule, FormField, Toggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    form,
    fieldset {
      display: flex;
      flex-direction: column;
      gap: 20px;
      max-width: 560px;
    }

    fieldset {
      margin: 0;
      padding: 0;
      border: 0;
      min-width: 0;
      gap: 14px;
    }

    legend {
      padding: 0;
      margin-bottom: 6px;
      font-size: 14px;
      font-weight: 600;
    }

    fieldset p {
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-3);
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .error {
      font-size: 13px;
      line-height: 1.4;
      color: var(--status-failed);
    }
  `,
  template: `
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      @if (!client()) {
        <ob-field label="Program">
          <span class="select">
            <select class="input" formControlName="kind" (change)="kindChanged()">
              @for (kind of kinds; track kind) {
                <option [ngValue]="kind">{{ names[kind] }}</option>
              }
            </select>
          </span>
        </ob-field>
      }
      @if (!simple()) {
        <ob-field label="Name" hint="What Offbeat calls it, to tell several apart">
          <input class="input" formControlName="name" autocomplete="off" maxlength="60" />
        </ob-field>
      }
      <ob-field [label]="program() + ' URL'" [hint]="'The address Offbeat can reach, for example ' + example()">
        <input class="input" formControlName="url" autocomplete="off" autocapitalize="none" spellcheck="false" [placeholder]="example()" />
      </ob-field>
      @if (kind() === 'sabnzbd') {
        <ob-field label="API Key" hint="Found in SABnzbd under Config, General. Use the API Key, not the NZB Key">
          <input
            class="input"
            type="password"
            formControlName="apiKey"
            autocomplete="off"
            spellcheck="false"
            [placeholder]="client() ? 'Leave empty to keep the saved key' : ''"
          />
        </ob-field>
      } @else {
        @if (about().username; as hint) {
          <ob-field label="Username" [hint]="hint">
            <input class="input" formControlName="username" autocomplete="off" autocapitalize="none" spellcheck="false" />
          </ob-field>
        }
        <ob-field label="Password" [hint]="about().password">
          <input
            class="input"
            type="password"
            formControlName="password"
            autocomplete="new-password"
            [placeholder]="client() ? 'Leave empty to keep the saved password' : ''"
          />
        </ob-field>
      }
      <ob-field
        label="Category"
        [hint]="about().category + ', so they stay apart from others. Usually music'"
      >
        <input class="input" formControlName="category" autocomplete="off" spellcheck="false" />
      </ob-field>
      <fieldset>
        <legend>Finished downloads</legend>
        <p>
          Offbeat must be able to open the folder {{ program() }} puts finished downloads in. In Docker the same folder can have a
          different path in each container. If it does, enter both here. If both see it at the same path, leave these empty.
          @if (isTorrent()) {
            Torrents are never moved or changed. When this folder and your music folder are on the same disk, and in Docker inside one
            mounted folder, the library uses the same files without taking up more room. Otherwise they are copied.
          }
        </p>
        <ob-field [label]="'Path in ' + program()" hint="For example /config/Downloads/complete">
          <input class="input" formControlName="remote" autocomplete="off" autocapitalize="none" spellcheck="false" />
        </ob-field>
        <ob-field label="The same folder in Offbeat" hint="For example /downloads">
          <input class="input" formControlName="local" autocomplete="off" autocapitalize="none" spellcheck="false" />
        </ob-field>
      </fieldset>
      @if (isTorrent() && !simple()) {
        <fieldset>
          <legend>Torrents</legend>
          <ob-field label="After importing" hint="Only for torrents Offbeat added, and once their files are in your library">
            <span class="select">
              <select class="input" formControlName="seeding">
                <option value="keep">Leave torrents alone</option>
                <option value="remove">Remove them once they were shared enough</option>
              </select>
            </span>
          </ob-field>
          @if (removes()) {
            <p>
              The torrent leaves {{ program() }} with the files it downloaded, as soon as one of these is reached. Your library keeps its
              own. Trackers can have rules about how much to share, so check those first.
            </p>
            <ob-field label="Share ratio" hint="For example 2, to give back twice what was downloaded. Leave empty for no ratio">
              <input class="input" type="number" min="0.1" max="1000" step="0.1" inputmode="decimal" formControlName="ratio" />
            </ob-field>
            <ob-field label="Hours shared" hint="For example 168 for a week. Leave empty for no time limit">
              <input class="input" type="number" min="1" max="100000" step="1" inputmode="numeric" formControlName="hours" />
            </ob-field>
          }
          <ob-field
            label="Give up on a stalled torrent after hours"
            hint="When nobody shares the rest, Offbeat removes it and looks for another release. Only for torrents it picked itself. Leave empty to wait forever"
          >
            <input class="input" type="number" min="1" max="10000" step="1" inputmode="numeric" formControlName="stalledHours" />
          </ob-field>
        </fieldset>
      }
      @if (!simple()) {
        <ob-field label="Priority" hint="1 to 50. The lowest goes first, and the next is tried when it is down or refuses a download">
          <input class="input" type="number" min="1" max="50" step="1" inputmode="numeric" formControlName="priority" />
        </ob-field>
        <ob-toggle
          formControlName="enabled"
          label="Use for new downloads"
          hint="When off, Offbeat sends it nothing new, but still follows and imports what it has."
        />
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      <div class="actions">
        <button class="btn" [class]="simple() ? 'btn-outline' : 'btn-primary'" type="submit" [disabled]="busy() || form.invalid">
          {{ busy() ? 'Checking' : submitLabel() }}
        </button>
        @if (!simple()) {
          <button class="btn btn-ghost" type="button" [disabled]="busy()" (click)="cancelled.emit()">Cancel</button>
        }
      </div>
    </form>
  `,
})
export class DownloadClientForm implements OnInit {
  private readonly api = inject(Api);
  /** The client to change, or null to add one. */
  readonly client = input<DownloadClientView | null>(null);
  readonly suggestedPathMap = input<PathMap | null>(null);
  /** For a new client: after the ones there are. */
  readonly nextPriority = input(1);
  /** Only what a first client needs (setup). */
  readonly simple = input(false);
  readonly submitLabel = input('Save');
  readonly saved = output<DownloadClientsView>();
  readonly cancelled = output();

  protected readonly names = DOWNLOAD_CLIENT_NAMES;
  protected readonly kinds = Object.keys(DOWNLOAD_CLIENT_NAMES) as DownloadClientKind[];
  protected readonly kind = signal<DownloadClientKind>('sabnzbd');
  protected readonly program = computed(() => this.names[this.kind()]);
  protected readonly about = computed(() => PROGRAMS[this.kind()]);
  protected readonly example = computed(() => this.about().example);
  protected readonly isTorrent = computed(() => DOWNLOAD_CLIENT_PROTOCOLS[this.kind()] === 'torrent');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly form = inject(FormBuilder).nonNullable.group({
    kind: ['sabnzbd' as DownloadClientKind],
    name: ['SABnzbd', Validators.required],
    url: ['', Validators.required],
    apiKey: [''],
    username: [''],
    password: [''],
    category: ['music', Validators.required],
    remote: [''],
    local: [''],
    priority: [1, [Validators.required, Validators.min(1), Validators.max(50)]],
    enabled: [true],
    seeding: ['keep' as 'keep' | 'remove'],
    ratio: [DEFAULT_RATIO as number | null, [Validators.min(0.1), Validators.max(1000)]],
    hours: [null as number | null, [Validators.min(1), Validators.max(100_000)]],
    stalledHours: [24 as number | null, [Validators.min(1), Validators.max(10_000)]],
  });
  protected readonly removes = toSignal(this.form.controls.seeding.valueChanges.pipe(map((choice) => choice === 'remove')), { initialValue: false });

  ngOnInit() {
    const client = this.client();
    const paths = client ? client.pathMap : this.suggestedPathMap();
    this.kind.set(client?.kind ?? 'sabnzbd');
    this.form.patchValue({
      ...(client
        ? {
            kind: client.kind,
            name: client.name,
            url: client.url,
            username: client.username ?? '',
            category: client.category,
            enabled: client.enabled,
          }
        : {}),
      priority: client?.priority ?? Math.min(50, this.nextPriority()),
      remote: paths?.remote ?? '',
      local: paths?.local ?? '',
    });
    if (client?.torrents) {
      const { seeding, stalledHours } = client.torrents;
      this.form.patchValue({ seeding: seeding ? 'remove' : 'keep', ...(seeding ?? {}), stalledHours });
    }
  }

  /** A name nobody typed follows the program. */
  protected kindChanged() {
    const { kind, name } = this.form.controls;
    if (name.value === this.program()) name.setValue(this.names[kind.value]);
    this.kind.set(kind.value);
    this.error.set('');
  }

  protected async save() {
    if (this.form.invalid || this.busy()) return;
    const value = this.form.getRawValue();
    const [remote, local] = [value.remote.trim(), value.local.trim()];
    if (!remote !== !local) {
      this.error.set('Enter both paths of the finished downloads folder, or leave both empty.');
      return;
    }
    const torrents: TorrentRules = {
      seeding: value.seeding === 'remove' ? { ratio: value.ratio, hours: value.hours } : null,
      stalledHours: value.stalledHours,
    };
    if (this.isTorrent() && torrents.seeding?.ratio === null && torrents.seeding.hours === null) {
      this.error.set('Enter a share ratio, a number of hours, or both.');
      return;
    }
    const client = this.client();
    const body: DownloadClientRequest = {
      kind: value.kind,
      name: value.name.trim(),
      url: value.url.trim(),
      ...(value.kind === 'sabnzbd'
        ? value.apiKey.trim()
          ? { apiKey: value.apiKey.trim() }
          : {}
        : // Most can be set up without a password, so a new client says so.
          {
            ...(this.about().username ? { username: value.username.trim() } : {}),
            ...(value.password || !client ? { password: value.password } : {}),
          }),
      category: value.category.trim(),
      priority: value.priority,
      enabled: value.enabled,
      pathMap: remote ? { remote, local } : null,
      ...(this.isTorrent() ? { torrents } : {}),
    };
    this.busy.set(true);
    this.error.set('');
    try {
      this.saved.emit(
        client
          ? await this.api.put<DownloadClientsView>(`settings/download-clients/${client.id}`, body)
          : await this.api.post<DownloadClientsView>('settings/download-clients', body),
      );
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}
