/**
 * Starts a fake Newznab indexer for manual testing:
 *   npx tsx server/test/run-fake-newznab.ts --port 9698
 * Whatever is searched for comes back as FLAC and MP3. Its newest posts are the names given with --new.
 */
import { parseArgs } from 'node:util';
import { NEWZNAB_KEY, startFakeNewznab } from './fake-newznab.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '9698' }, new: { type: 'string', multiple: true, default: [] } } });
const fake = await startFakeNewznab(Number(values.port));
fake.state.results = (query) => {
  if (!query) return values.new.map((title) => ({ title, size: 320e6, posted: new Date() }));
  const name = query.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return [
    { title: `${name} FLAC`, size: 320e6 },
    { title: `${name} MP3 320`, size: 110e6 },
  ];
};
console.log(`Fake Newznab indexer at ${fake.url}`);
console.log(`API key: ${NEWZNAB_KEY}`);
