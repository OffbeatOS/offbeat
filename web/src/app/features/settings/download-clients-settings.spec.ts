import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { DownloadClientView, DownloadClientsView } from '@offbeat/shared';
import { DownloadClientsSettings } from './download-clients-settings';

const URL = 'api/v1/settings/download-clients';
const SAB: DownloadClientView = {
  id: 'sabnzbd',
  kind: 'sabnzbd',
  name: 'SABnzbd',
  url: 'http://sabnzbd:8080',
  keyEnding: 'abcd',
  username: null,
  category: 'music',
  priority: 1,
  enabled: true,
  pathMap: { remote: '/complete', local: '/downloads' },
  torrents: null,
};
const DELUGE: DownloadClientView = {
  ...SAB,
  id: 'deluge-1',
  kind: 'deluge',
  name: 'Deluge',
  url: 'http://deluge:8112',
  keyEnding: null,
  pathMap: null,
  torrents: { seeding: { ratio: 1.5, hours: null }, stalledHours: null },
};

async function render(view: DownloadClientsView) {
  TestBed.configureTestingModule({
    imports: [DownloadClientsSettings],
    providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
  });
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(DownloadClientsSettings);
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
  const input = (name: string) => el.querySelector<HTMLInputElement>(`[formControlName=${name}]`)!;
  const type = async (name: string, value: string) => {
    input(name).value = value;
    input(name).dispatchEvent(new Event('input'));
    await settle();
  };
  fixture.detectChanges();
  http.expectOne(URL).flush(view);
  await settle();
  return { el, http, settle, click, input, type };
}

describe('DownloadClientsSettings', () => {
  it('adds an NZBGet after what is there', async () => {
    const page = await render({ clients: [SAB], suggestedPathMap: null });
    expect(page.el.querySelector('li .desc')?.textContent).toBe('http://sabnzbd:8080, category music');
    await page.click('Add Download Client');
    const select = page.el.querySelector<HTMLSelectElement>('select')!;
    select.selectedIndex = 1;
    select.dispatchEvent(new Event('change'));
    await page.settle();
    expect(page.input('name').value).toBe('NZBGet');
    expect(page.input('apiKey')).toBeNull();
    await page.type('url', ' http://nzbget:6789 ');
    await page.type('username', 'nzbget');
    await page.type('remote', '/done');
    await page.click('Connect');
    expect(page.el.querySelector('.error')?.textContent).toContain('Enter both paths');
    await page.type('local', '/downloads');
    await page.click('Connect');
    const request = page.http.expectOne({ method: 'POST', url: URL });
    expect(request.request.body).toEqual({
      kind: 'nzbget',
      name: 'NZBGet',
      url: 'http://nzbget:6789',
      username: 'nzbget',
      password: '',
      category: 'music',
      priority: 2,
      enabled: true,
      pathMap: { remote: '/done', local: '/downloads' },
    });
    request.flush({ error: 'Unprocessable', message: 'NZBGet refused the username or password.' }, { status: 422, statusText: 'Unprocessable' });
    await page.settle();
    expect(page.el.querySelector('.error')?.textContent).toContain('refused the username');
  });

  it('adds a torrent client with what to do with its torrents', async () => {
    const page = await render({ clients: [], suggestedPathMap: null });
    await page.click('Add Download Client');
    const choose = async (name: string, index: number) => {
      const select = page.el.querySelector<HTMLSelectElement>(`[formControlName=${name}]`)!;
      select.selectedIndex = index;
      select.dispatchEvent(new Event('change'));
      await page.settle();
    };
    expect(page.input('stalledHours')).toBeNull();
    await choose('kind', 2);
    await page.type('url', 'http://qbittorrent:8080');
    await page.type('username', 'admin');
    await page.type('password', 'secret');
    expect(page.input('ratio')).toBeNull();
    await choose('seeding', 1);
    expect(page.input('ratio').value).toBe('2');
    await page.type('ratio', '');
    await page.click('Connect');
    expect(page.el.querySelector('.error')?.textContent).toContain('Enter a share ratio');
    await page.type('hours', '48');
    await page.type('stalledHours', '');
    await page.click('Connect');
    const { body } = page.http.expectOne({ method: 'POST', url: URL }).request;
    expect(body).toMatchObject({ kind: 'qbittorrent', name: 'qBittorrent', username: 'admin', password: 'secret', torrents: { seeding: { ratio: null, hours: 48 }, stalledHours: null } });
  });

  it('shows and keeps the torrent rules of a client', async () => {
    const page = await render({ clients: [DELUGE], suggestedPathMap: null });
    expect(page.el.querySelector('li .desc')?.textContent).toContain('shares to ratio 1.5');
    await page.click('Edit');
    expect(page.input('username')).toBeNull();
    expect(page.input('ratio').value).toBe('1.5');
    await page.click('Save');
    const { body } = page.http.expectOne({ method: 'PUT', url: `${URL}/deluge-1` }).request;
    expect(body).toMatchObject({ torrents: DELUGE.torrents });
    expect(body).not.toHaveProperty('username');
    expect(body).not.toHaveProperty('password');
  });

  it('changes a client without sending back a key it does not have', async () => {
    const page = await render({ clients: [SAB], suggestedPathMap: null });
    await page.click('Edit');
    expect(page.el.querySelector('select')).toBeNull();
    await page.type('category', 'albums');
    page.el.querySelector<HTMLButtonElement>('ob-toggle button')!.click();
    await page.click('Save');
    const request = page.http.expectOne({ method: 'PUT', url: `${URL}/sabnzbd` });
    expect(request.request.body).toMatchObject({ category: 'albums', enabled: false, pathMap: SAB.pathMap });
    expect(request.request.body).not.toHaveProperty('apiKey');
    request.flush({ clients: [{ ...SAB, enabled: false }], suggestedPathMap: null });
    await page.settle();
    expect(page.el.querySelector('form')).toBeNull();
    expect(page.el.querySelector('li .desc')?.textContent).toContain('off');
  });

  it('says what disconnecting does, then does it', async () => {
    const page = await render({ clients: [SAB], suggestedPathMap: null });
    await page.click('Disconnect');
    expect(page.el.querySelector('.confirm p')?.textContent).toContain('no longer');
    page.http.expectNone(`${URL}/sabnzbd`);
    await page.click('Disconnect');
    page.http.expectOne({ method: 'DELETE', url: `${URL}/sabnzbd` }).flush({ clients: [], suggestedPathMap: null });
    await page.settle();
    expect(page.el.querySelectorAll('li')).toHaveLength(0);
  });

  it('starts the first client with paths that were saved before', async () => {
    const page = await render({ clients: [], suggestedPathMap: SAB.pathMap });
    await page.click('Add Download Client');
    expect([page.input('remote').value, page.input('local').value]).toEqual(['/complete', '/downloads']);
  });
});
