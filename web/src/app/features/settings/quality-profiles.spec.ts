import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { QualityProfile } from '@offbeat/shared';
import { librarySettings } from '../../testing/library';
import { QualityProfiles } from './quality-profiles';

const small: QualityProfile = { id: 4, name: 'Small files', qualities: ['mp3-v0', 'mp3-320'], upgradeUntil: 'mp3-v0', artists: 3 };

async function render(profiles: QualityProfile[]) {
  TestBed.configureTestingModule({ imports: [QualityProfiles], providers: [provideHttpClient(), provideHttpClientTesting()] });
  const fixture = TestBed.createComponent(QualityProfiles);
  fixture.componentRef.setInput('defaults', librarySettings().options);
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const list = async (next: QualityProfile[]) => {
    http.expectOne({ method: 'GET', url: 'api/v1/profiles' }).flush(next);
    await settle();
  };
  const click = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click();
    await settle();
  };
  fixture.detectChanges();
  await list(profiles);
  return { el, http, settle, list, click };
}

describe('QualityProfiles', () => {
  it('adds a profile, starting from the qualities in Settings', async () => {
    const page = await render([]);
    await page.click('Add Profile');
    await page.click('Save Profile');
    expect(page.el.querySelector('.error')?.textContent).toBe('Give the profile a name.');
    const input = page.el.querySelector<HTMLInputElement>('input')!;
    input.value = 'Best';
    input.dispatchEvent(new Event('input'));
    for (const name of ['MP3 320', 'MP3 V0']) await page.click(`Accept ${name}`);
    await page.click('Save Profile');
    const request = page.http.expectOne({ method: 'POST', url: 'api/v1/profiles' });
    expect(request.request.body).toEqual({ name: 'Best', qualities: ['lossless', 'lossless-hires'], upgradeUntil: 'lossless' });
    request.flush({});
    await page.settle();
    await page.list([small]);
    expect(page.el.querySelector('form')).toBeNull();
    expect(page.el.querySelector('li .note')?.textContent).toBe('MP3 V0, MP3 320. Upgrades until MP3 V0. 3 artists');
  });

  it('says what happens to its artists before deleting one', async () => {
    const page = await render([small]);
    await page.click('Delete Small files');
    expect(page.el.querySelector('li')?.textContent).toContain('3 artists go back to the qualities above.');
    await page.click('Delete Profile');
    page.http.expectOne({ method: 'DELETE', url: 'api/v1/profiles/4' }).flush(null);
    await page.settle();
    await page.list([]);
    expect(page.el.querySelector('li')).toBeNull();
  });
});
