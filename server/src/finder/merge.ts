import type { IndexerPost } from '../indexers/source.js';
import { nameKey } from './match.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The details address with the person's key taken out, so two accounts or a proxy do not make it look different. */
const plainGuid = (guid: string) =>
  guid
    .replace(/([?&])(apikey|api_key|jackett_apikey|passkey|authkey|torrent_pass|r|i)=[^&]*/gi, '$1')
    // Only a run's own start is tried, or a long one would take forever.
    .replace(/(?<![?&])[?&]+$/, '');

/** Whether two posts with the same name are one post on Usenet, or one torrent, seen twice. */
function samePost(a: IndexerPost, b: IndexerPost): boolean {
  if (a.protocol !== b.protocol) return false;
  if (plainGuid(a.guid) === plainGuid(b.guid)) return true;
  if (a.infoHash && a.infoHash === b.infoHash) return true;
  // One indexer lists a post once: two entries there are two posts, and one may work when the other does not.
  if (a.indexerKey === b.indexerKey || a.protocol !== 'usenet') return false;
  if (!a.sizeBytes || !b.sizeBytes || a.postedAt === null || b.postedAt === null) return false;
  // Indexers count repair files differently, and round dates.
  const close = Math.abs(a.sizeBytes - b.sizeBytes) <= 0.1 * Math.max(a.sizeBytes, b.sizeBytes);
  return close && Math.abs(a.postedAt - b.postedAt) < DAY_MS;
}

/** 1 for a torrent nobody shares, for sorting it last. */
export const dead = (post: IndexerPost) => Number(post.protocol === 'torrent' && post.seeders === 0);

/** Groups the copies of each post, the one from the preferred indexer first, unless nobody shares it there. */
export function mergePosts(posts: Iterable<IndexerPost>): IndexerPost[][] {
  const byName = new Map<string, IndexerPost[][]>();
  const all: IndexerPost[][] = [];
  for (const post of [...posts].sort((a, b) => dead(a) - dead(b) || a.priority - b.priority)) {
    const name = nameKey(post.title);
    const alike = byName.get(name) ?? [];
    byName.set(name, alike);
    const same = alike.find((group) => group.some((other) => samePost(other, post)));
    if (same) {
      same.push(post);
      continue;
    }
    const group = [post];
    alike.push(group);
    all.push(group);
  }
  return all;
}
