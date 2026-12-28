import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  model,
  output,
  signal,
} from '@angular/core';
import type { ReleaseQuality } from '@offbeat/shared';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';

const NOTE: Record<ReleaseQuality, string> = {
  'lossless-hires': 'FLAC and the like, larger than CD quality',
  lossless: 'FLAC and the like, CD quality',
  'mp3-320': 'The largest MP3s',
  'mp3-v0': 'Smaller MP3s that sound close to 320',
  lossy: 'Any other MP3, AAC, or similar',
  unknown: 'The release does not say what it is',
};
const ALL = Object.keys(QUALITY_LABEL) as ReleaseQuality[];

/** Choosing qualities, their order, and when to stop looking for a better one. Used by Settings, Library and by quality profiles. */
@Component({
  selector: 'ob-quality-order',
  imports: [FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      // Holds the hidden announcement, which would otherwise make the whole page scroll.
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 22px;
    }

    ol {
      list-style: none;
      margin: 0;
      padding: 0;
      border-top: 1px solid var(--divider);
    }

    li {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 10px 0;
      border-bottom: 1px solid var(--divider);
    }

    .what {
      flex-grow: 1;
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      font-size: 14px;
      font-weight: 500;
    }

    .off .what {
      color: var(--text-3);
    }

    .what .note {
      font-size: 13px;
      font-weight: 400;
      color: var(--text-3);
    }

    .move {
      display: flex;
      gap: 4px;
    }

    .move button {
      width: 32px;
      height: 32px;
      padding: 0;
      border: 1px solid var(--border-button);
      border-radius: 50%;
      background: transparent;
      color: var(--text-soft);
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .move button:hover:not(:disabled) {
      background: var(--surface-2);
    }

    .move button:disabled {
      opacity: 0.35;
      cursor: default;
    }

    [role='switch'] {
      position: relative;
      flex-shrink: 0;
      width: 40px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 12px;
      background: var(--track);
    }

    [role='switch']::after {
      content: '';
      position: absolute;
      top: 3px;
      left: 3px;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: var(--text);
      transition: transform 150ms ease;
    }

    [role='switch'][aria-checked='true'] {
      background: var(--accent);
    }

    [role='switch'][aria-checked='true']::after {
      transform: translateX(16px);
    }

    @media (prefers-reduced-motion: reduce) {
      [role='switch']::after {
        transition: none;
      }
    }
  `,
  template: `
    <ol>
      @for (quality of rows(); track quality; let i = $index) {
        <li [class.off]="!accepts(quality)" [attr.data-quality]="quality">
          <span class="what">
            {{ label[quality] }}
            <span class="note">{{ note[quality] }}</span>
          </span>
          @if (accepts(quality)) {
            <span class="move">
              <button type="button" class="up" [attr.aria-label]="'Move ' + label[quality] + ' up'" [disabled]="i === 0" (click)="move(quality, -1)">
                <ob-icon name="chevron-up" [size]="16" />
              </button>
              <button
                type="button"
                class="down"
                [attr.aria-label]="'Move ' + label[quality] + ' down'"
                [disabled]="i === accepted().length - 1"
                (click)="move(quality, 1)"
              >
                <ob-icon name="chevron-down" [size]="16" />
              </button>
            </span>
          }
          <button
            type="button"
            role="switch"
            [attr.aria-checked]="accepts(quality)"
            [attr.aria-label]="'Accept ' + label[quality]"
            (click)="toggle(quality)"
          ></button>
        </li>
      }
    </ol>
    <p class="visually-hidden" role="status">{{ announcement() }}</p>
    <ob-field label="Upgrade until" hint="Offbeat keeps looking for a better release of what you have until it reaches this one. The replaced files go to the recycle folder.">
      <span class="select">
        <select class="input" (change)="setUpgrade($any($event.target).value)">
          <option value="" [selected]="upgradeUntil() === null">Never replace what I have</option>
          @for (quality of accepted(); track quality) {
            <option [value]="quality" [selected]="upgradeUntil() === quality">{{ label[quality] }}</option>
          }
        </select>
      </span>
    </ob-field>
  `,
})
export class QualityOrder {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /** Accepted ones, best first. */
  readonly accepted = model.required<ReleaseQuality[]>();
  readonly upgradeUntil = model.required<ReleaseQuality | null>();
  /** Something was edited (empty), or could not be, and why. */
  readonly edited = output<string>();

  protected readonly label = QUALITY_LABEL;
  protected readonly note = NOTE;
  protected readonly announcement = signal('');
  /** Accepted ones in their order, then the rest. */
  protected readonly rows = computed(() => [...this.accepted(), ...ALL.filter((q) => !this.accepts(q))]);

  protected accepts(quality: ReleaseQuality): boolean {
    return this.accepted().includes(quality);
  }

  protected toggle(quality: ReleaseQuality) {
    if (!this.accepts(quality)) {
      this.accepted.update((list) => [...list, quality]);
    } else if (this.accepted().length === 1) {
      this.edited.emit('Accept at least one quality.');
      return;
    } else {
      this.accepted.update((list) => list.filter((q) => q !== quality));
      // An upgrade limit that is no longer accepted could never be reached.
      if (this.upgradeUntil() === quality) this.upgradeUntil.set(this.accepted()[0]!);
    }
    this.edited.emit('');
  }

  /** Keeps focus on the moved row, on the other arrow when this one ran out of room. */
  protected move(quality: ReleaseQuality, by: -1 | 1) {
    const list = [...this.accepted()];
    const from = list.indexOf(quality);
    const to = from + by;
    if (from < 0 || to < 0 || to >= list.length) return;
    list.splice(from, 1);
    list.splice(to, 0, quality);
    this.accepted.set(list);
    this.edited.emit('');
    this.announcement.set(`${QUALITY_LABEL[quality]} moved to position ${to + 1} of ${list.length}.`);
    afterNextRender(
      () => {
        const row = this.host.nativeElement.querySelector(`[data-quality="${quality}"]`);
        const same = row?.querySelector<HTMLButtonElement>(by < 0 ? '.up' : '.down');
        const other = row?.querySelector<HTMLButtonElement>(by < 0 ? '.down' : '.up');
        (same && !same.disabled ? same : other)?.focus();
      },
      { injector: this.injector },
    );
  }

  protected setUpgrade(value: string) {
    this.upgradeUntil.set((value || null) as ReleaseQuality | null);
    this.edited.emit('');
  }
}
