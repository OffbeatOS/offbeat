import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { ReleaseRule, ReleaseRulesView } from '@offbeat/shared';
import { ReleasesSettings } from './releases-settings';

const web: ReleaseRule = { name: 'Web', words: 'web', indexer: null, protocol: null, minMb: null, maxMb: null, score: 10 };
const view = (over: Partial<ReleaseRulesView> = {}): ReleaseRulesView => ({
  preferred: 'usenet', delayHours: 0, minSeeders: 1, rules: [], minScore: null, downloadable: ['usenet'], indexers: ['One'], ...over,
});

async function render(start: ReleaseRulesView) {
  TestBed.configureTestingModule({ imports: [ReleasesSettings], providers: [provideHttpClient(), provideHttpClientTesting()] });
  const fixture = TestBed.createComponent(ReleasesSettings);
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const press = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click();
    await settle();
  };
  const type = async (label: string, value: string) => {
    const field = [...el.querySelectorAll('label')].find((l) => l.querySelector('.label')?.textContent === label)!;
    const control = field.querySelector<HTMLInputElement | HTMLSelectElement>('input, select')!;
    control.value = value;
    control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input'));
    await settle();
  };
  const saved = async (next: ReleaseRulesView) => {
    const request = http.expectOne({ method: 'PUT', url: 'api/v1/settings/release-rules' });
    request.flush(next);
    await settle();
    return request.request.body as unknown;
  };
  const alert = () => el.querySelector('[role=alert]')?.textContent;
  fixture.detectChanges();
  http.expectOne('api/v1/settings/release-rules').flush(start);
  await settle();
  return { el, http, press, type, saved, alert };
}

describe('ReleasesSettings', () => {
  it('saves what goes first, how long the other waits, and the seeders', async () => {
    const { el, http, press, type, saved, alert } = await render(view());
    expect(el.textContent).toContain('You only have a download client for Usenet, so torrents are not picked.');
    await type('Take first', 'torrent');
    await type('Hours Usenet releases wait', '');
    await press('Save');
    expect(alert()).toBe('Enter the hours as a whole number from 0 to 168.');
    http.expectNone('api/v1/settings/release-rules');
    await type('Hours Usenet releases wait', '12');
    await type('Fewest seeders', '3');
    await press('Save');
    expect(await saved(view({ preferred: 'torrent', delayHours: 12, minSeeders: 3 }))).toEqual({ preferred: 'torrent', delayHours: 12, minSeeders: 3 });
    expect(el.querySelector('[role=status]')?.textContent).toContain('Saved');
  });

  it('adds, changes, and deletes a rule', async () => {
    const { el, press, type, saved, alert } = await render(view({ rules: [web] }));
    expect(el.querySelector('li .note')?.textContent).toBe('Named web');
    await type('Fewest seeders', '9');
    await press('Add Rule');
    await type('Rule name', 'Too big');
    await press('Save Rule');
    expect(alert()).toContain('Say what the rule looks for');
    await type('At least, in MB', '2000');
    await type('When a release fits', 'never');
    await press('Save Rule');
    const big: ReleaseRule = { ...web, name: 'Too big', words: '', minMb: 2000, score: null };
    expect(await saved(view({ rules: [web, big] }))).toEqual({ rules: [web, big] });
    expect([...el.querySelectorAll('.points')].map((p) => p.textContent)).toEqual(['+10', 'Never']);
    expect(el.querySelectorAll('li .note')[1]?.textContent).toBe('At least 2000 MB');

    // Not saved yet, and not lost either.
    expect(el.querySelector<HTMLInputElement>('ob-release-preferences input[min="1"]')?.value).toBe('9');

    await press('Edit Web');
    await type('Points', '-5');
    await press('Save Rule');
    expect(await saved(view({ rules: [{ ...web, score: -5 }, big] }))).toEqual({ rules: [{ ...web, score: -5 }, big] });
    await press('Delete Web');
    await press('Delete Rule');
    expect(await saved(view({ rules: [big] }))).toEqual({ rules: [big] });
    expect(el.querySelectorAll('li')).toHaveLength(1);
  });

  it('takes a lowest score, or none', async () => {
    const { press, type, saved, alert } = await render(view({ minScore: 5 }));
    await type('Lowest score', 'many');
    await press('Save Lowest Score');
    expect(alert()).toBe('Enter a whole number from -1000 to 1000.');
    await type('Lowest score', '');
    await press('Save Lowest Score');
    expect(await saved(view())).toEqual({ minScore: null });
  });
});
