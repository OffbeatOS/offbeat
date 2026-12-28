import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import type { ReleaseRule, ReleaseRulesRequest, ReleaseRulesView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { signed } from '../../shared/format';
import { FormField } from '../../shared/form-field/form-field';
import { libraryPartStyles } from './library-parts';

/** A whole number from what was typed, null for nothing, and undefined for anything else. */
function numberFrom(text: string, min: number, max: number): number | null | undefined {
  const typed = text.trim();
  if (!typed) return null;
  const value = /^[+-]?\d+$/.test(typed) ? Number(typed) : NaN;
  return value >= min && value <= max ? value : undefined;
}
const asText = (value: number | null) => (value === null ? '' : String(value));

/** Rules that give releases points, or keep Offbeat from picking them, and the lowest score. */
@Component({
  selector: 'ob-release-rules',
  imports: [NgTemplateOutlet, ReactiveFormsModule, FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      ul {
        list-style: none;
        margin: 0;
        padding: 0;
        max-width: 640px;
        border-top: 1px solid var(--divider);
      }

      li {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px 14px;
        padding: 12px 0;
        border-bottom: 1px solid var(--divider);
      }

      li form {
        flex: 1 1 100%;
        padding: 8px 0;
      }

      .what {
        flex: 1 1 220px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        font-size: 14px;
        font-weight: 500;
        overflow-wrap: anywhere;
      }

      .what .note {
        font-weight: 400;
      }

      .points {
        font-size: 13px;
        font-weight: 600;
        color: var(--text-2);
        font-variant-numeric: tabular-nums;
      }

      .pair {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));
        gap: 20px;
      }

      .add {
        align-self: flex-start;
      }

      .lowest {
        padding-top: 8px;
      }
    `,
  ],
  template: `
    <div class="head">
      <h3>Scoring rules</h3>
      <p>
        Give releases points for what you like or do not like about them. Among releases of the same quality, the highest score is
        picked. A rule can also say never. Find Releases on an album's page shows how each release got its score.
      </p>
    </div>
    @if (view().rules.length) {
      <ul>
        @for (rule of view().rules; track $index; let i = $index) {
          <li>
            @if (editing() === i) {
              <ng-container [ngTemplateOutlet]="editor" />
            } @else {
              <span class="what">
                {{ rule.name }}
                <span class="note">{{ describe(rule) }}</span>
              </span>
              <span class="points">{{ rule.score === null ? 'Never' : signed(rule.score) }}</span>
              @if (removing() === i) {
                <button class="btn btn-primary btn-sm" type="button" [disabled]="busy()" (click)="remove(i)">Delete Rule</button>
                <button class="btn btn-ghost btn-sm" type="button" (click)="removing.set(null)">Cancel</button>
              } @else {
                <button class="btn btn-outline btn-sm" type="button" [attr.aria-label]="'Edit ' + rule.name" (click)="edit(i)">Edit</button>
                <button class="btn btn-ghost btn-sm" type="button" [attr.aria-label]="'Delete ' + rule.name" (click)="askToRemove(i)">Delete</button>
              }
            }
          </li>
        }
      </ul>
    }
    @if (editing() === 'new') {
      <ng-container [ngTemplateOutlet]="editor" />
    } @else {
      <button class="btn btn-outline btn-sm add" type="button" (click)="edit('new')">Add Rule</button>
    }
    @if (error() && editing() === null) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    <form class="lowest" (submit)="$event.preventDefault(); saveLowest()" novalidate>
      <ob-field label="Lowest score" hint="Releases that score less are not picked. Leave empty for no limit. A release that no rule fits scores 0">
        <input class="input" inputmode="text" autocomplete="off" [value]="lowest()" (input)="lowest.set($any($event.target).value); lowestNote.set(null)" />
      </ob-field>
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="submit" [disabled]="busy()">Save Lowest Score</button>
        @if (lowestNote(); as note) {
          <span [class]="note.wrong ? 'error' : 'note'" [attr.role]="note.wrong ? 'alert' : 'status'">{{ note.text }}</span>
        }
      </div>
    </form>

    <ng-template #editor>
      <form [formGroup]="form" (ngSubmit)="save()" novalidate>
        <ob-field label="Rule name" hint="What Find Releases calls it">
          <input class="input" formControlName="name" autocomplete="off" maxlength="60" />
        </ob-field>
        <ob-field
          label="Words in the release name"
          hint="Commas separate choices, for example: web, 24bit, japan* edition. A * stands for any letters or numbers. Leave empty for any name"
        >
          <input class="input" formControlName="words" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="200" />
        </ob-field>
        <div class="pair">
          <ob-field label="From" hint="Usenet, torrents, or both">
            <span class="select">
              <select class="input" formControlName="protocol">
                <option value="">Both</option>
                <option value="usenet">Usenet</option>
                <option value="torrent">Torrents</option>
              </select>
            </span>
          </ob-field>
          <ob-field label="Indexer" hint="Its name in Offbeat or Prowlarr. Leave empty for any">
            <input class="input" formControlName="indexer" autocomplete="off" maxlength="100" list="rule-indexers" />
          </ob-field>
          <ob-field label="At least, in MB" hint="Leave empty for any size">
            <input class="input" formControlName="minMb" autocomplete="off" inputmode="numeric" />
          </ob-field>
          <ob-field label="At most, in MB" hint="Leave empty for any size">
            <input class="input" formControlName="maxMb" autocomplete="off" inputmode="numeric" />
          </ob-field>
          <ob-field label="When a release fits">
            <span class="select">
              <select class="input" formControlName="effect">
                <option value="score">Change its score</option>
                <option value="never">Never pick it</option>
              </select>
            </span>
          </ob-field>
          @if (form.controls.effect.value === 'score') {
            <ob-field label="Points" hint="From -1000 to 1000. Below 0 counts against it">
              <input class="input" formControlName="score" autocomplete="off" inputmode="text" />
            </ob-field>
          }
        </div>
        <datalist id="rule-indexers">
          @for (name of view().indexers; track name) {
            <option [value]="name"></option>
          }
        </datalist>
        @if (error()) {
          <p class="error" role="alert">{{ error() }}</p>
        }
        <div class="actions">
          <button class="btn btn-primary btn-sm" type="submit" [disabled]="busy()">{{ busy() ? 'Saving' : 'Save Rule' }}</button>
          <button class="btn btn-ghost btn-sm" type="button" (click)="editing.set(null); error.set('')">Cancel</button>
        </div>
      </form>
    </ng-template>
  `,
})
export class ReleaseRules {
  private readonly api = inject(Api);
  readonly view = input.required<ReleaseRulesView>();
  readonly changed = output<ReleaseRulesView>();

  /** The place of the rule being edited in the list, or `new`. */
  protected readonly editing = signal<number | 'new' | null>(null);
  protected readonly removing = signal<number | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  /** On its own, so that saving a rule does not undo what is being typed. */
  private readonly savedLowest = computed(() => asText(this.view().minScore));
  protected readonly lowest = linkedSignal(() => this.savedLowest());
  protected readonly lowestNote = signal<{ text: string; wrong: boolean } | null>(null);
  protected readonly signed = signed;
  protected readonly form = inject(FormBuilder).nonNullable.group({ name: '', words: '', protocol: '', indexer: '', minMb: '', maxMb: '', effect: 'score', score: '10' });

  protected describe({ words, indexer, protocol, minMb, maxMb }: ReleaseRule): string {
    const size = minMb !== null && maxMb !== null ? `${minMb} to ${maxMb} MB` : minMb !== null ? `at least ${minMb} MB` : maxMb !== null ? `at most ${maxMb} MB` : '';
    const what = [words && `named ${words}`, protocol && (protocol === 'usenet' ? 'on Usenet' : 'a torrent'), indexer && `from ${indexer}`, size].filter(Boolean).join('; ');
    return what.charAt(0).toUpperCase() + what.slice(1);
  }

  protected edit(which: number | 'new') {
    const rule = which === 'new' ? null : this.view().rules[which]!;
    this.form.reset(
      rule
        ? {
            name: rule.name,
            words: rule.words,
            protocol: rule.protocol ?? '',
            indexer: rule.indexer ?? '',
            minMb: asText(rule.minMb),
            maxMb: asText(rule.maxMb),
            effect: rule.score === null ? 'never' : 'score',
            score: asText(rule.score ?? 10),
          }
        : undefined,
    );
    this.error.set('');
    this.removing.set(null);
    this.editing.set(which);
  }

  protected askToRemove(which: number) {
    this.editing.set(null);
    this.error.set('');
    this.removing.set(which);
  }

  protected async save() {
    const which = this.editing();
    const rule = this.typed();
    if (typeof rule === 'string') return this.error.set(rule);
    const { rules } = this.view();
    if (await this.put({ rules: which === 'new' ? [...rules, rule] : rules.map((old, i) => (i === which ? rule : old)) })) this.editing.set(null);
  }

  protected async remove(which: number) {
    if (await this.put({ rules: this.view().rules.filter((_, i) => i !== which) })) this.removing.set(null);
  }

  protected async saveLowest() {
    const minScore = numberFrom(this.lowest(), -1000, 1000);
    if (minScore === undefined) return this.lowestNote.set({ text: 'Enter a whole number from -1000 to 1000.', wrong: true });
    const done = await this.put({ minScore });
    this.lowestNote.set(done ? { text: 'Saved', wrong: false } : { text: this.error(), wrong: true });
    if (!done) this.error.set('');
  }

  /** The rule in the form, or what is wrong with it. */
  private typed(): ReleaseRule | string {
    const { name, words, protocol, indexer, minMb: min, maxMb: max, effect, score: points } = this.form.getRawValue();
    if (!name.trim()) return 'Give the rule a name.';
    const minMb = numberFrom(min, 0, 1_000_000);
    const maxMb = numberFrom(max, 0, 1_000_000);
    if (minMb === undefined || maxMb === undefined) return 'Enter sizes as whole numbers, in MB.';
    const score = effect === 'never' ? null : (numberFrom(points, -1000, 1000) ?? undefined);
    if (score === undefined) return 'Enter the points as a whole number from -1000 to 1000.';
    const rule: ReleaseRule = { name: name.trim(), words: words.trim(), indexer: indexer.trim() || null, protocol: (protocol || null) as ReleaseRule['protocol'], minMb, maxMb, score };
    if (!rule.words && !rule.indexer && !rule.protocol && minMb === null && maxMb === null) return 'Say what the rule looks for: words, an indexer, Usenet or torrents, or a size.';
    if (rule.words && rule.words.split(',').some((choice) => !/[\p{L}\p{N}]/u.test(choice))) return 'Every choice between commas needs a letter or a number.';
    if (minMb !== null && maxMb !== null && minMb > maxMb) return 'The largest size is below the smallest.';
    return rule;
  }

  private async put(body: ReleaseRulesRequest): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      this.changed.emit(await this.api.put<ReleaseRulesView>('settings/release-rules', body));
      return true;
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
