import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Session } from '../../core/session';
import { librarySettings, rootFolder } from '../../testing/library';
import { ADMIN, signIn } from '../../testing/users';
import { OnboardingPage } from './onboarding-page';

/** Setup as an admin who has an account but no music folder yet. */
async function render() {
  TestBed.configureTestingModule({
    imports: [OnboardingPage],
    providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
  });
  signIn(ADMIN);
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(OnboardingPage);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const click = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
    await settle();
  };
  const addFolder = async (path: string) => {
    const input = el.querySelector<HTMLInputElement>('ob-folder-form input')!;
    input.value = path;
    input.dispatchEvent(new Event('input'));
    await click('Continue');
    return http.expectOne('api/v1/settings/library/folders');
  };
  await settle();
  return { el, http, settle, click, addFolder, heading: () => el.querySelector('h1')?.textContent };
}

const notConnected = { configured: false, url: null, keyEnding: null };

describe('OnboardingPage', () => {
  it('goes from the music folder to the optional downloads and Last.fm steps, then Discover', async () => {
    const page = await render();
    expect([...page.el.querySelectorAll('ob-step-indicator li')].map((li) => li.textContent?.trim())).toEqual([
      '1. Account',
      '2. Your music',
      '3. Downloads',
      '4. Last.fm',
    ]);
    expect(page.heading()).toBe('Your music');

    const request = await page.addFolder(' /music ');
    expect(request.request.body).toEqual({ path: '/music' });
    request.flush(librarySettings());
    await page.settle();
    expect(TestBed.inject(Session).libraryConfigured()).toBe(true);

    expect(page.heading()).toBe('Downloads');
    page.http.expectOne('api/v1/settings/prowlarr').flush(notConnected);
    page.http.expectOne('api/v1/settings/download-clients').flush({ clients: [], suggestedPathMap: null });
    await page.settle();
    await page.click('Skip for now');

    expect(page.heading()).toBe('Connect Last.fm');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    await page.click('Skip for now');
    expect(navigate).toHaveBeenCalledWith('/discover');
  });

  it("shows the server's reason when the folder cannot be used, and stays on the step", async () => {
    const page = await render();
    const message = 'Offbeat cannot find /musik. In Docker, mount it into the container first.';
    (await page.addFolder('/musik')).flush({ error: 'Unprocessable', message }, { status: 422, statusText: 'Unprocessable' });
    await page.settle();
    expect(page.heading()).toBe('Your music');
    expect(page.el.querySelector('ob-field .error')?.textContent).toBe(message);
    expect(TestBed.inject(Session).libraryConfigured()).toBe(false);
  });

  it('counts an indexer added in Offbeat in place of Prowlarr', async () => {
    const page = await render();
    (await page.addFolder('/music')).flush(librarySettings());
    await page.settle();
    page.http.expectOne('api/v1/settings/prowlarr').flush(notConnected);
    page.http.expectOne('api/v1/settings/download-clients').flush({ clients: [{ id: 'sabnzbd', name: 'SABnzbd' }], suggestedPathMap: null });
    const indexer = { id: 'a', kind: 'newznab', name: 'One', url: 'https://one.example', keyEnding: 'abcd', categories: [3000], enabled: true, priority: 25, paused: null };
    page.http.expectOne('api/v1/settings/indexers').flush({ indexers: [indexer], newPosts: { checkedAt: null, error: null } });
    await page.settle();
    expect([...page.el.querySelectorAll('button')].map((b) => b.textContent?.trim())).toContain('Continue');
  });

  it('asks for a path before asking the server', async () => {
    const page = await render();
    await page.click('Continue');
    expect(page.el.querySelector('ob-field .error')?.textContent).toBe('Enter the folder your music is in');
    page.http.expectNone('api/v1/settings/library/folders');
  });

  it('explains a folder that was added with a problem before going on', async () => {
    const page = await render();
    const problem = 'Offbeat can read this folder but not write to it.';
    (await page.addFolder('/music')).flush(librarySettings({ rootFolders: [rootFolder({ writable: false, problem })] }));
    await page.settle();
    expect(page.heading()).toBe('Your music');
    expect(page.el.querySelector('.problem')?.textContent).toContain(problem);
    await page.click('Continue and fix it later');
    expect(page.heading()).toBe('Downloads');
  });

  it('offers Continue instead of Skip once both download services are connected', async () => {
    const page = await render();
    (await page.addFolder('/music')).flush(librarySettings());
    await page.settle();
    const connected = { configured: true, url: 'http://host', keyEnding: 'abcd' };
    page.http.expectOne('api/v1/settings/prowlarr').flush(connected);
    page.http.expectOne('api/v1/settings/download-clients').flush({ clients: [{ id: 'sabnzbd', name: 'SABnzbd' }], suggestedPathMap: null });
    await page.settle();
    const labels = [...page.el.querySelectorAll('button')].map((b) => b.textContent?.trim());
    expect(labels).toContain('Continue');
    expect(labels).not.toContain('Skip for now');
    expect(labels).not.toContain('Disconnect');
  });
});
