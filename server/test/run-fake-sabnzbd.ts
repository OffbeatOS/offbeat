/**
 * Starts the fake SABnzbd for manual testing:
 *   npx tsx server/test/run-fake-sabnzbd.ts --port 8099
 * Whatever is sent to it downloads in about 20 seconds, unpacks, and finishes. Names with "Live" in them fail.
 */
import { parseArgs } from 'node:util';
import { SABNZBD_KEY, startFakeSabnzbd } from './fake-sabnzbd.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8099' } } });
const fake = await startFakeSabnzbd(Number(values.port));
setInterval(() => {
  for (const job of fake.state.jobs) {
    if (!job.finished) {
      job.mbleft = Math.max(0, job.mbleft - job.mb / 20);
      job.timeleft = `0:00:${String(Math.round((job.mbleft / job.mb) * 20)).padStart(2, '0')}`;
      if (job.mbleft === 0) Object.assign(job, { finished: true, status: 'Extracting' });
    } else if (job.status === 'Extracting' && Math.random() < 0.2) {
      if (/live/i.test(job.name)) Object.assign(job, { status: 'Failed', fail_message: 'Aborted, cannot be completed' });
      else Object.assign(job, { status: 'Completed', storage: `/downloads/complete/music/${job.name}` });
    }
  }
}, 1000);
console.log(`Fake SABnzbd at ${fake.url}`);
console.log(`API key: ${SABNZBD_KEY}`);
