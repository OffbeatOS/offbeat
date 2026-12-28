import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Session } from '../../core/session';
import { FocusLayout } from '../../shared/focus-layout/focus-layout';
import { AccountStep } from './account-step';
import { DownloadsStep } from './downloads-step';
import { LastfmStep } from './lastfm-step';
import { MusicStep } from './music-step';
import { StepIndicator } from './step-indicator';

const STEPS = ['Account', 'Your music', 'Downloads', 'Last.fm'] as const;

/**
 * First-run wizard. It resumes at the first unfinished step, so an admin who
 * left before choosing a music folder comes back to that step. Downloads and
 * Last.fm are optional and can be skipped.
 */
@Component({
  selector: 'ob-onboarding-page',
  imports: [FocusLayout, StepIndicator, AccountStep, MusicStep, DownloadsStep, LastfmStep],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ob-focus-layout>
      <ob-step-indicator [steps]="steps" [current]="current()" />
      @switch (currentStep()) {
        @case ('Account') {
          <ob-account-step (done)="next()" />
        }
        @case ('Your music') {
          <ob-music-step (done)="next()" />
        }
        @case ('Downloads') {
          <ob-downloads-step (done)="next()" />
        }
        @case ('Last.fm') {
          <ob-lastfm-step (done)="next()" />
        }
      }
    </ob-focus-layout>
  `,
})
export class OnboardingPage {
  private readonly router = inject(Router);

  protected readonly steps = STEPS;
  protected readonly current = signal(inject(Session).needsAdmin() ? 0 : 1);
  protected readonly currentStep = computed(() => this.steps[this.current()]);

  protected next() {
    if (this.current() < this.steps.length - 1) {
      this.current.update((i) => i + 1);
    } else {
      void this.router.navigateByUrl('/discover');
    }
  }
}
