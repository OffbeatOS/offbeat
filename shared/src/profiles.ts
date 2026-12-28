import type { ReleaseQuality } from './finder.js';

/** Accepted qualities for the artists that use it, in place of the ones in Settings, Library. */
export interface QualityProfile {
  id: number;
  name: string;
  /** Best first. */
  qualities: ReleaseQuality[];
  /** Keep looking for something better until this quality is reached; null never replaces files. */
  upgradeUntil: ReleaseQuality | null;
  /** How many artists use it. */
  artists: number;
}

/** `POST /profiles` and `PUT /profiles/:id` (admins). Both answer with the QualityProfile. */
export type QualityProfileRequest = Pick<QualityProfile, 'name' | 'qualities' | 'upgradeUntil'>;
// `GET /profiles` answers with every QualityProfile, by name (anyone who may change monitoring).
// `DELETE /profiles/:id` (admins): its artists go back to the qualities in Settings, Library.
