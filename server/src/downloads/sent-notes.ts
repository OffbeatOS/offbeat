import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';

const KEY = 'downloads-sent';

const noteSchema = z.object({
  clientId: z.string(),
  /** What the client can find it by. */
  ticket: z.string(),
  category: z.string(),
  at: z.number(),
  /** What the download's row will say. */
  grab: z.object({
    protocol: z.enum(['usenet', 'torrent']),
    albumMbid: z.string(),
    albumTitle: z.string(),
    artistMbid: z.string(),
    artistName: z.string(),
    releaseTitle: z.string(),
    releaseId: z.string(),
    indexer: z.string(),
    quality: z.string(),
    automatic: z.boolean(),
    userId: z.number().nullable(),
    requestedBy: z.string().nullable(),
  }),
});
export type SentNote = z.infer<typeof noteSchema>;
export type Grab = SentNote['grab'];

/**
 * Releases on their way to a download client, written down before they are sent. When the client
 * stops answering halfway, or Offbeat is stopped, the note says what to look for before anything
 * is sent again. Gone as soon as the outcome is known.
 */
export class SentNotes {
  constructor(private readonly settings: SettingsStore) {}

  all(): SentNote[] {
    return this.settings.get(KEY, z.array(noteSchema)) ?? [];
  }

  of(albumMbid: string): SentNote | undefined {
    return this.all().find((note) => note.grab.albumMbid === albumMbid);
  }

  write(note: SentNote) {
    this.save([...this.all().filter((other) => other.grab.albumMbid !== note.grab.albumMbid), note]);
  }

  drop(albumMbid: string) {
    this.save(this.all().filter((note) => note.grab.albumMbid !== albumMbid));
  }

  dropClient(clientId: string) {
    this.save(this.all().filter((note) => note.clientId !== clientId));
  }

  private save(notes: SentNote[]) {
    if (notes.length) this.settings.set(KEY, notes, { encrypted: true });
    else if (this.settings.has(KEY)) this.settings.delete(KEY);
  }
}
