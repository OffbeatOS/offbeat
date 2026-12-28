import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { IndexerView, IndexersView } from '@offbeat/shared';
import { IndexerList } from './indexer-list';

const indexer = (over: Partial<IndexerView> = {}): IndexerView => ({
  id: 'a1',
  kind: 'newznab',
  name: 'One',
  url: 'https://api.one.example',
  keyEnding: 'mnop',
  categories: [3000],
  enabled: true,
  priority: 25,
  paused: null,
  ...over,
});
const view = (...indexers: IndexerView[]): IndexersView => ({ indexers, newPosts: { checkedAt: null, error: null } });

async function render(start: IndexersView) {
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(IndexerList);
  const changes: number[] = [];
  fixture.componentInstance.changed.subscribe((v) => changes.push(v.indexers.length));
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
  const type = (name: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>(`[formControlName=${name}]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  fixture.detectChanges();
  http.expectOne('api/v1/settings/indexers').flush(start);
  await settle();
  return { el, http, settle, press, type, changes };
}

describe('IndexerList', () => {
  it('tests and adds an indexer', async () => {
    const { el, http, settle, press, type, changes } = await render(view());
    await press('Add an Indexer');
    type('name', ' One ');
    type('url', 'https://api.one.example/api');
    type('apiKey', 'secret');
    type('categories', '3010, 3040');
    await settle();
    await press('Test');
    const test = http.expectOne('api/v1/settings/indexers/test');
    expect(test.request.body).toEqual({ kind: 'newznab', name: 'One', url: 'https://api.one.example/api', apiKey: 'secret', categories: [3010, 3040], enabled: true, priority: 25 });
    test.flush({ hasPosts: true, categories: [{ id: 3000, name: 'Audio' }] });
    await settle();
    expect(el.querySelector('[role=status]')?.textContent).toContain('It works. Its music categories: Audio 3000.');

    await press('Add Indexer');
    http.expectOne({ method: 'POST', url: 'api/v1/settings/indexers' }).flush({ error: 'x', message: 'One rejected the API key' }, { status: 422, statusText: 'x' });
    await settle();
    expect(el.querySelector('[role=alert]')?.textContent).toBe('One rejected the API key');
    await press('Add Indexer');
    http.expectOne({ method: 'POST', url: 'api/v1/settings/indexers' }).flush(view(indexer()));
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelector('.facts')?.textContent).toBe('api.one.example, key ending in mnop, priority 25');
    expect(changes).toEqual([0, 1]);
  });

  it('adds a torrent site, with hints that fit it, and says it is one', async () => {
    const { el, http, settle, press, type } = await render(view());
    await press('Add an Indexer');
    expect(el.textContent).toContain('Newznab API, for example');
    const kind = el.querySelector<HTMLSelectElement>('select')!;
    kind.value = 'torznab';
    kind.dispatchEvent(new Event('change'));
    await settle();
    expect(el.textContent).toContain('Its Torznab feed, for example');
    type('name', 'Site');
    type('url', 'http://jackett:9117/api/v2.0/indexers/site/results/torznab/');
    await settle();
    await press('Add Indexer');
    const added = http.expectOne({ method: 'POST', url: 'api/v1/settings/indexers' });
    expect(added.request.body).toMatchObject({ kind: 'torznab', name: 'Site' });
    added.flush(view(indexer({ kind: 'torznab', name: 'Site', url: 'http://jackett:9117/x', keyEnding: '' })));
    await settle();
    expect(el.querySelector('.facts')?.textContent).toBe('Torrents, jackett:9117, no key, priority 25');
    await press('Edit Site');
    expect(el.querySelector('select')).toBeNull();
    expect(el.textContent).toContain('Its Torznab feed, for example');
  });

  it('asks for categories as numbers before asking the server', async () => {
    const { el, http, press, type, settle } = await render(view(indexer()));
    await press('Edit One');
    type('categories', 'music');
    await settle();
    await press('Save');
    expect(el.querySelector('[role=alert]')?.textContent).toContain('as numbers');
    http.expectNone('api/v1/settings/indexers/a1');
  });

  it('turns one off without sending a key, says why one is paused, and removes only after asking', async () => {
    const paused = { until: new Date(Date.now() + 60_000).toISOString(), reason: 'One allows no more searches for now' };
    const { el, http, press, settle } = await render(view(indexer({ paused })));
    expect(el.querySelector('.paused')?.textContent).toContain('One allows no more searches for now. Offbeat tries again');
    await press('Turn off One');
    const off = http.expectOne('api/v1/settings/indexers/a1');
    expect(off.request.body).toEqual({ name: 'One', url: 'https://api.one.example', categories: [3000], priority: 25, enabled: false });
    off.flush(view(indexer({ enabled: false })));
    await settle();
    await press('Remove One');
    http.expectNone('api/v1/settings/indexers/a1');
    await press('Remove Indexer');
    http.expectOne({ method: 'DELETE', url: 'api/v1/settings/indexers/a1' }).flush(view());
    await settle();
    expect(el.querySelectorAll('li')).toHaveLength(0);
  });
});
