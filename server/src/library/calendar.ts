import type { CalendarRelease, CalendarResponse } from '@offbeat/shared';
import { and, eq, gte } from 'drizzle-orm';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { SHOWN_TYPES, yearOf } from '../catalog/releases.js';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, users } from '../db/schema.js';
import { releaseTime } from '../music/pick.js';
import type { SettingsStore } from '../settings/store.js';
import type { ImageUrls } from './image-urls.js';
import { type Library, albumType } from './library.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a release stays in Recent, and in the feed. */
const RECENT_DAYS = 90;

/** Releases of monitored artists: what is coming, and what came out lately. */
export class ReleaseCalendar {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly library: Library,
    private readonly images: ImageUrls,
  ) {}

  read(now = Date.now()): CalendarResponse {
    const releases = this.releases(now);
    const byDate = (a: CalendarRelease, b: CalendarRelease) => lastDay(a.releaseDate) - lastDay(b.releaseDate) || a.artistName.localeCompare(b.artistName);
    return {
      upcoming: releases.filter((r) => !r.out).sort(byDate),
      recent: releases.filter((r) => r.out).sort((a, b) => byDate(b, a)),
    };
  }

  /** The calendar as an iCalendar file (RFC 5545). `link` is where Offbeat is reached, when that is known. */
  ics(link: string | null, now = Date.now()): string {
    const { upcoming, recent } = this.read(now);
    const known = new Map(this.db.select({ mbid: musicAlbums.mbid, at: musicAlbums.addedAt }).from(musicAlbums).all().map((a) => [a.mbid, a.at]));
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Offbeat//Releases//EN',
      'CALSCALE:GREGORIAN',
      'X-WR-CALNAME:Offbeat releases',
      'REFRESH-INTERVAL;VALUE=DURATION:PT12H',
      'X-PUBLISHED-TTL:PT12H',
    ];
    for (const release of [...recent].reverse().concat(upcoming)) {
      // "Sometime in March" is not a day a calendar can show.
      if (release.releaseDate.length !== 10) continue;
      const day = Date.parse(release.releaseDate);
      lines.push(
        'BEGIN:VEVENT',
        `UID:${release.mbid}@offbeat`,
        // When Offbeat learned of it, so the file only changes when a release does.
        `DTSTAMP:${stamp(known.get(release.mbid) ?? new Date(day))}`,
        `DTSTART;VALUE=DATE:${icsDay(day)}`,
        `DTEND;VALUE=DATE:${icsDay(day + DAY_MS)}`,
        `SUMMARY:${escapeText(`${release.artistName}: ${release.title}`)}`,
        `DESCRIPTION:${escapeText(release.type)}`,
        ...(link ? [`URL:${link}/album/${release.mbid}`] : []),
        'TRANSP:TRANSPARENT',
        'END:VEVENT',
      );
    }
    lines.push('END:VCALENDAR');
    return lines.map((line) => `${fold(line)}\r\n`).join('');
  }

  // The feed's address -----------------------------------------------------------

  /** The secret in this user's feed address, or null while they have none. */
  token(userId: number): string | null {
    return this.settings.get(feedKey(userId), z.string());
  }

  /** A new secret; the address with the old one stops working. */
  renew(userId: number): string {
    const token = `${userId}-${randomBytes(32).toString('base64url')}`;
    this.settings.set(feedKey(userId), token, { encrypted: true });
    return token;
  }

  forget(userId: number) {
    this.settings.delete(feedKey(userId));
  }

  /** Whether this is the current secret of somebody who still has an account. */
  allows(given: string): boolean {
    const userId = Number(/^(\d{1,15})-/.exec(given)?.[1]);
    if (!userId || !this.db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) return false;
    const expected = Buffer.from(this.token(userId) ?? '');
    const actual = Buffer.from(given);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private releases(now: number): CalendarRelease[] {
    const since = now - RECENT_DAYS * DAY_MS;
    const rows = this.db
      .select({ album: musicAlbums, artist: musicArtists })
      .from(musicAlbums)
      .innerJoin(musicArtists, and(eq(musicAlbums.artistId, musicArtists.id), eq(musicArtists.monitored, true)))
      // Dates can be just a year, so the exact comparison comes after.
      .where(gte(musicAlbums.releaseDate, String(new Date(since).getUTCFullYear())))
      .all()
      .filter(({ album }) => releaseTime(album.releaseDate) !== null && lastDay(album.releaseDate!) >= since)
      .filter(({ album }) => album.monitored || SHOWN_TYPES.has(albumType(album)));
    const statuses = this.library.statuses(rows.map(({ album }) => album.mbid));
    return rows.map(({ album, artist }) => ({
      mbid: album.mbid,
      title: album.title,
      type: albumType(album),
      year: yearOf(album.releaseDate),
      coverUrl: this.images.releaseGroupCover(album.mbid),
      artistMbid: artist.mbid,
      artistName: artist.name,
      status: statuses.get(album.mbid) ?? { kind: 'available' },
      releaseDate: album.releaseDate!,
      monitored: album.monitored,
      out: releaseTime(album.releaseDate)! <= now,
    }));
  }
}

const feedKey = (userId: number) => `calendar-feed:${userId}`;

/** The last day a date can mean: the day itself, or the end of its month or year. */
function lastDay(date: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number?, number?];
  if (day) return Date.parse(date);
  return month ? Date.UTC(year, month, 0) : Date.UTC(year, 12, 0);
}

const icsDay = (time: number) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '');
const stamp = (at: Date) => `${at.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;

const escapeText = (text: string) =>
  text
    .replace(/[\\;,]/g, '\\$&')
    .replace(/\r\n|\r|\n/g, '\\n')
    // Other control characters are not allowed in the format at all.
    .replace(/\p{Cc}/gu, '');

/** Lines hold at most 75 bytes; longer ones go on after a line break and a space. Never splits a character. */
function fold(line: string): string {
  let folded = '';
  let bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) {
      folded += '\r\n ';
      bytes = 1;
    }
    folded += char;
    bytes += size;
  }
  return folded;
}
