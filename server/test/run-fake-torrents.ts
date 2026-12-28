/**
 * Starts a fake qBittorrent, Transmission, and Deluge for manual testing:
 *   npx tsx server/test/run-fake-torrents.ts --port 8101
 * They get this port and the two after it. Whatever is sent to them downloads in about 20 seconds.
 * Names with "Live" in them stall halfway.
 */
import { parseArgs } from 'node:util';
import { DELUGE_LOGIN, startFakeDeluge } from './fake-deluge.js';
import { QBITTORRENT_LOGIN, startFakeQbittorrent } from './fake-qbittorrent.js';
import { TRANSMISSION_LOGIN, startFakeTransmission } from './fake-transmission.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8101' } } });
const port = Number(values.port);
const fakes = [
  { name: 'qBittorrent', login: QBITTORRENT_LOGIN, ...(await startFakeQbittorrent(port)) },
  { name: 'Transmission', login: TRANSMISSION_LOGIN, ...(await startFakeTransmission(port + 1)) },
  { name: 'Deluge', login: DELUGE_LOGIN, ...(await startFakeDeluge(port + 2)) },
];
setInterval(() => {
  for (const torrent of fakes.flatMap((fake) => fake.state.torrents)) {
    if (torrent.state === 'seeding') {
      torrent.seeding++;
      torrent.ratio += 0.01;
    } else if (torrent.state === 'downloading') {
      torrent.progress = Math.min(1, torrent.progress + 0.05);
      torrent.eta = Math.round((1 - torrent.progress) * 20);
      if (torrent.progress === 1) torrent.state = 'seeding';
      else if (torrent.progress > 0.5 && /live/i.test(torrent.name)) torrent.state = 'stalled';
    }
  }
}, 1000);
for (const { name, url, login } of fakes) console.log(`Fake ${name} at ${url}, ${JSON.stringify(login)}`);
