/**
 * Starts the fake NZBGet for manual testing:
 *   npx tsx server/test/run-fake-nzbget.ts --port 8098
 * Whatever is sent to it downloads in about 20 seconds, unpacks, and finishes. Names with "Live" in them fail.
 */
import { parseArgs } from 'node:util';
import { NZBGET_LOGIN, startFakeNzbget } from './fake-nzbget.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8098' } } });
const fake = await startFakeNzbget(Number(values.port));
const { state } = fake;
setInterval(() => {
  state.rate = 20 * 1024 * 1024;
  const item = state.queue.at(-1);
  if (!item) return;
  if (item.RemainingSizeMB > 0) {
    item.Status = 'DOWNLOADING';
    item.RemainingSizeMB = Math.max(0, item.RemainingSizeMB - item.FileSizeMB / 20);
  } else if (item.Status === 'DOWNLOADING') item.Status = 'UNPACKING';
  else if (Math.random() < 0.2) {
    fake.finish(/live/i.test(item.NZBName) ? { Status: 'FAILURE/PAR' } : { DestDir: `/downloads/complete/music/${item.NZBName}` });
  }
}, 1000);
console.log(`Fake NZBGet at ${fake.url}`);
console.log(`Username ${NZBGET_LOGIN.username}, password ${NZBGET_LOGIN.password}`);
