import { createHash } from 'node:crypto';
import type { ReleaseFile } from '../src/downloads/release-file.js';

const text = (value: string) => `${Buffer.byteLength(value)}:${value}`;

/** A small but valid .torrent file, and its info hash. `extra` goes into the info dictionary, sorted in already. */
export function makeTorrent(name: string, { v2 = false } = {}) {
  const info = `d${v2 ? `${text('file tree')}de` : ''}${text('length')}i5e${text('name')}${text(name)}${text('piece length')}i16384e${text('pieces')}${text('x'.repeat(20))}e`;
  const content = new Uint8Array(Buffer.from(`d${text('announce')}${text('http://tracker.test/secret-passkey/announce')}${text('info')}${info}e`));
  return {
    file: { kind: 'torrent', content } satisfies ReleaseFile,
    hash: createHash('sha1').update(info).digest('hex'),
    v2: createHash('sha256').update(info).digest('hex').slice(0, 40),
  };
}
export const magnet = (hash: string, name = 'x'): ReleaseFile => ({ kind: 'magnet', uri: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}&tr=http%3A%2F%2Ftracker.test%2Fsecret-passkey` });

/** What the fake clients know about one torrent. Tests change it, and each fake tells it in its own API's words. */
export interface FakeTorrent {
  hash: string;
  name: string;
  category: string;
  state: 'downloading' | 'stalled' | 'queued' | 'paused' | 'error' | 'moving' | 'seeding' | 'stopped' | 'metadata';
  /** 0 to 1. */
  progress: number;
  /** Seconds left. */
  eta: number;
  ratio: number;
  /** Seconds. */
  seeding: number;
  /** Seconds since 1970. */
  added: number;
  folder: string;
}

export interface FakeTorrents {
  torrents: FakeTorrent[];
  /** Torrents deleted, and whether their files went too. */
  removed: { hash: string; withFiles: boolean }[];
  /** Everything asked, by path or method. */
  calls: string[];
  addresses: string[];
  logins: number;
  down: boolean;
  refuse: boolean;
  /** Takes the next torrent, and then never answers. */
  stallAdd: boolean;
  /** Accepts the next torrent's request and never answers, without taking it. */
  dropAdd: boolean;
  folder: string;
}

export const fakeTorrents = (): FakeTorrents => ({
  torrents: [], removed: [], calls: [], addresses: [], logins: 0, down: false, refuse: false, stallAdd: false, dropAdd: false, folder: '/downloads',
});

/** The torrent a file or a magnet link is about, as a client would add it. Null when it is there already. */
export function take(state: FakeTorrents, given: { content?: Buffer; uri?: string }, category: string): FakeTorrent | null {
  let hash: string;
  let name: string;
  if (given.uri) {
    const url = new URL(given.uri);
    hash = url.searchParams.get('xt')!.replace('urn:btih:', '').toLowerCase();
    name = url.searchParams.get('dn')!;
  } else {
    const raw = given.content!.toString('latin1');
    const info = raw.slice(raw.indexOf('4:info') + 6, -1);
    hash = createHash('sha1').update(info, 'latin1').digest('hex');
    const [, length, rest] = /4:name(\d+):([^]*)$/.exec(info)!;
    name = Buffer.from(rest!.slice(0, Number(length)), 'latin1').toString();
  }
  if (state.torrents.some((torrent) => torrent.hash === hash)) return null;
  const torrent: FakeTorrent = { hash, name, category, state: 'downloading', progress: 0, eta: 600, ratio: 0, seeding: 0, added: Math.floor(Date.now() / 1000), folder: state.folder };
  state.torrents.push(torrent);
  return torrent;
}

export function drop(state: FakeTorrents, hash: string, withFiles: boolean) {
  if (!state.torrents.some((torrent) => torrent.hash === hash)) return;
  state.torrents = state.torrents.filter((torrent) => torrent.hash !== hash);
  state.removed.push({ hash, withFiles });
}
