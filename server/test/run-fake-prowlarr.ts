/**
 * Starts the fake Prowlarr for manual testing:
 *   npx tsx server/test/run-fake-prowlarr.ts --port 9699
 * Whatever is searched for comes back in several qualities, with some releases that should not match.
 */
import { parseArgs } from 'node:util';
import { PROWLARR_KEY, prowlarrRelease, startFakeProwlarr } from './fake-prowlarr.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '9699' } } });
const fake = await startFakeProwlarr(Number(values.port));
fake.state.results = (query) => {
  const name = query.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return [
    prowlarrRelease(`${name} MP3 320`, { size: 110e6 }),
    prowlarrRelease(`${name} FLAC`, { size: 320e6, indexer: 'Zed', age: 900 }),
    prowlarrRelease(`${name} Live FLAC`),
    prowlarrRelease(`${name} FLAC sample`.replace(' sample', ' (Remastered)'), { size: 5e6 }),
    prowlarrRelease('Somebody Else - Another Record FLAC'),
  ];
};
console.log(`Fake Prowlarr at ${fake.url}`);
console.log(`API key: ${PROWLARR_KEY}`);
