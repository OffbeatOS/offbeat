import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { ActivityItem, ActivitySnapshot } from '@offbeat/shared';
import { ActivityStore } from '../../core/activity-store';
import { BottomBar } from '../../shared/shell/bottom-bar';
import { ActivityPage } from './activity-page';
import { ADMIN, MEMBER, signIn } from '../../testing/users';

function item(extra: Partial<ActivityItem>): ActivityItem {
  return {
    id: 'download:1',
    state: 'downloading',
    albumMbid: '11111111-0000-4000-8000-000000000001',
    albumTitle: 'Antidawn',
    artistMbid: null,
    artistName: 'Burial',
    coverUrl: null,
    progress: 0.64,
    detail: '64%, about 3 min left',
    reason: null,
    messages: [],
    source: 'requested by sam',
    canRetry: false,
    canCancel: true,
    canImport: false,
    ...extra,
  };
}

const SNAPSHOT: ActivitySnapshot = {
  attention: [
    item({
      id: 'download:2',
      state: 'import-blocked',
      albumTitle: 'Rival Dealer',
      progress: null,
      detail: 'Downloaded, not imported',
      reason: 'The files did not match the album closely enough to import.',
      messages: ['Album match is not close enough: 73.4 % vs 80 %'],
      source: 'Found automatically',
      canRetry: true,
      canCancel: false,
      canImport: true,
    }),
  ],
  inProgress: [item({}), item({ id: 'search:9', state: 'searching', albumTitle: "Tomorrow's Harvest", progress: null, detail: 'Checking indexers', canCancel: false })],
  history: [
    { id: 'history:2', event: 'not-found', detail: 'Found only in MP3 320, which you do not accept.', albumMbid: '11111111-0000-4000-8000-000000000003', albumTitle: 'Truant', artistMbid: null, artistName: 'Burial', coverUrl: null, date: new Date().toISOString(), source: 'Wanted' },
    { id: 'history:1', event: 'imported', detail: null, albumMbid: null, albumTitle: 'Untrue', artistMbid: null, artistName: 'Burial', coverUrl: null, date: new Date().toISOString(), source: 'requested by sam' },
  ],
  updatedAt: new Date().toISOString(),
  error: null,
};

async function render<T>(component: Type<T>, snapshot: ActivitySnapshot = SNAPSHOT, user = ADMIN) {
  TestBed.configureTestingModule({
    imports: [component],
    providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
  });
  signIn(user);
  TestBed.inject(ActivityStore).snapshot.set(snapshot);
  const fixture = TestBed.createComponent(component);
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('ActivityPage', () => {
  it('says that a torrent is stalled, and how far it came', async () => {
    const stalled = item({ state: 'stalled', progress: 0.43, detail: '43%, nobody is sharing the rest right now' });
    const el = await render(ActivityPage, { ...SNAPSHOT, inProgress: [stalled] });
    const row = el.querySelector('.row')!;
    expect(row.querySelector('.state.muted')?.textContent).toBe('Stalled');
    expect(row.querySelector('.detail')?.textContent).toContain('nobody is sharing');
    expect(row.querySelector<HTMLElement>('.fill')?.style.width).toBe('43%');
  });

  it('shows what needs attention, what is moving, and what finished', async () => {
    const el = await render(ActivityPage);
    expect([...el.querySelectorAll('h2')].map((h) => h.textContent?.trim())).toEqual(['Needs Attention', 'In Progress', 'History']);

    const card = el.querySelector('.card')!;
    expect(card.querySelector('.state')?.textContent).toContain('Import blocked');
    expect(card.querySelector('.reason')?.textContent).toContain('did not match the album closely enough');
    expect(card.querySelector('.sub')?.textContent).toBe('Burial, Found automatically');
    expect([...card.querySelectorAll('.actions button')].map((b) => b.textContent?.trim())).toEqual(['Import Anyway', 'Retry']);

    const rows = [...el.querySelectorAll('.rows')[0]!.querySelectorAll('.row')];
    expect(rows.map((r) => r.querySelector('.state')?.textContent?.trim())).toEqual(['Downloading', 'Searching']);
    expect(rows[0]?.querySelector('.sub')?.textContent).toBe('Burial, requested by sam');
    const events = [...el.querySelectorAll('.outcome')].map((o) => o.textContent!.replace(/\s+/g, ' ').trim());
    expect(events).toEqual(['Nothing downloaded Found only in MP3 320, which you do not accept.', 'Imported to library']);
    const find = [...el.querySelectorAll<HTMLAnchorElement>('.row a.outline')];
    expect(find.map((a) => a.getAttribute('href'))).toEqual(['/album/11111111-0000-4000-8000-000000000003?find=true']);
    expect(el.querySelector('.more')).toBeNull();
  });

  it('goes further back when asked, and reads that again when something new happens', async () => {
    const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ ...SNAPSHOT.history[1]!, id: `history:${1000 - from - i}` }));
    const el = await render(ActivityPage, { ...SNAPSHOT, history: many(30) });
    const http = TestBed.inject(HttpTestingController);
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      TestBed.tick();
    };
    el.querySelector<HTMLButtonElement>('.more')!.click();
    http.expectOne('api/v1/activity/history?limit=80').flush({ items: many(45), more: false });
    await settle();
    expect(el.querySelectorAll('.outcome')).toHaveLength(45);
    expect(el.querySelector('.more')).toBeNull();
    TestBed.inject(ActivityStore).snapshot.set({ ...SNAPSHOT, history: many(30, -1) });
    TestBed.tick();
    http.expectOne('api/v1/activity/history?limit=45').flush({ items: many(45, -1), more: true });
    await settle();
    expect(el.querySelector('.more')).not.toBeNull();
  });

  it('imports a blocked download anyway, and shows why when that fails', async () => {
    const el = await render(ActivityPage);
    const http = TestBed.inject(HttpTestingController);
    const button = () => [...el.querySelectorAll<HTMLButtonElement>('.card button')].find((b) => b.textContent?.includes('Import'))!;
    button().click();
    TestBed.tick();
    expect(button().textContent?.trim()).toBe('Importing');
    http
      .expectOne({ method: 'POST', url: 'api/v1/activity/download%3A2/import' })
      .flush({ error: 'Conflict', message: 'The files are no longer there.' }, { status: 409, statusText: 'Conflict' });
    await new Promise((resolve) => setTimeout(resolve));
    TestBed.tick();
    expect(button().textContent?.trim()).toBe('Import Anyway');
    expect(el.querySelector('.card .error')?.textContent).toBe('The files are no longer there.');
  });

  it('only offers Import Anyway where the server allows it, and only to admins', async () => {
    const failed = item({ id: 'download:3', state: 'failed', reason: 'Out of retention', canRetry: true, canCancel: true });
    const el = await render(ActivityPage, { ...SNAPSHOT, attention: [failed] });
    const labels = (root: HTMLElement) => [...root.querySelectorAll('.card .actions button')].map((b) => b.textContent?.trim());
    expect(labels(el)).toEqual(['Dismiss', 'Retry']);
    expect(el.querySelector('.card .solid')?.getAttribute('title')).toBe('Look for another release of this album');

    TestBed.resetTestingModule();
    const member = await render(ActivityPage, SNAPSHOT, { ...MEMBER, permissions: ['add-albums'] });
    expect(labels(member)).toEqual(['Retry']);
    expect(member.querySelector('.row a.outline')).toBeNull();
  });

  it('offers a Member without permissions neither Retry nor Cancel', async () => {
    const el = await render(ActivityPage, SNAPSHOT, MEMBER);
    expect([...el.querySelectorAll('.card .actions button')].map((b) => b.textContent?.trim())).toEqual([]);
    expect(el.querySelector('.row .cancel')).toBeNull();
  });

  it('deletes the files of a blocked download only when that is ticked', async () => {
    const blocked = { ...SNAPSHOT.attention[0]!, canCancel: true, canDeleteFiles: true };
    const el = await render(ActivityPage, { ...SNAPSHOT, attention: [blocked] });
    const http = TestBed.inject(HttpTestingController);
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      TestBed.tick();
    };
    const click = (label: string) => {
      [...el.querySelectorAll<HTMLButtonElement>('.card button')].find((b) => b.textContent?.trim() === label)!.click();
      TestBed.tick();
    };
    const url = 'api/v1/activity/download%3A2';
    click('Dismiss');
    http.expectNone({ method: 'DELETE', url });
    const box = () => el.querySelector<HTMLInputElement>('.dismiss input')!;
    expect(box().checked).toBe(false);
    box().click();
    TestBed.tick();
    click('Keep');
    expect(el.querySelector('.dismiss')).toBeNull();

    click('Dismiss');
    expect(box().checked).toBe(false); // asked anew
    click('Dismiss');
    const plain = http.expectOne({ method: 'DELETE', url });
    expect(plain.request.body).toEqual({});
    plain.flush({ error: 'Unprocessable', message: 'Not now' }, { status: 422, statusText: 'Unprocessable' });
    await settle();
    expect(el.querySelector('.card .error')?.textContent).toBe('Not now');
    box().click();
    TestBed.tick();
    click('Dismiss and Delete Files');
    const both = http.expectOne({ method: 'DELETE', url });
    expect(both.request.body).toEqual({ deleteFiles: true });
    both.flush({ removed: true });
    await settle();
    expect(el.querySelector('.dismiss')).toBeNull();
  });

  it('asks before removing a download', async () => {
    const el = await render(ActivityPage);
    el.querySelector<HTMLButtonElement>('.cancel')!.click();
    TestBed.tick();
    expect(el.querySelector('.confirm')?.textContent).toBe('Remove download');
    expect(el.querySelector('.cancel')).toBeNull();
  });
});

describe('BottomBar', () => {
  it('shows the current download, the queue, and what needs attention', async () => {
    const el = await render(BottomBar);
    expect(el.querySelector('.title')?.textContent).toBe('Antidawn');
    expect(el.querySelector('.value')?.textContent).toBe('64%');
    expect(el.querySelector('.caption')?.textContent).toBe('Downloading, 1 more in queue');
    expect(el.querySelector('.attention')?.textContent).toContain('1 needs attention');
  });

  it('says so when nothing is happening', async () => {
    TestBed.configureTestingModule({ imports: [BottomBar], providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
    const fixture = TestBed.createComponent(BottomBar);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.idle')?.textContent).toBe('No downloads in progress');
  });
});
