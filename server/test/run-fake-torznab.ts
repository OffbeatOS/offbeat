/**
 * Starts a fake Torznab site for manual testing:
 *   npx tsx server/test/run-fake-torznab.ts --port 9699
 * Whatever is searched for comes back as FLAC and MP3, one of them without seeders.
 */
import { parseArgs } from 'node:util';
import { TORZNAB_KEY, startFakeTorznab } from './fake-torznab.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '9699' } } });
const fake = await startFakeTorznab(Number(values.port));
fake.state.results = (query) => {
  if (!query) return [{ title: 'Somebody - Something FLAC' }];
  const name = query.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return [
    { title: `${name} WEB FLAC`, size: 330e6, seeders: 40 },
    { title: `${name} MP3 320`, size: 110e6, seeders: 3 },
    { title: `${name} FLAC`, size: 320e6, seeders: 0 },
  ];
};
console.log(`Fake Torznab site at ${fake.url}`);
console.log(`API key: ${TORZNAB_KEY}`);
