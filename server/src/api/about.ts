import type { AboutResponse, JobView, SystemView } from '@offbeat/shared';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { jobs } from '../db/schema.js';
import type { JobName } from '../library/jobs.js';
import { freeBytes } from '../music/root-folders.js';
import { VERSION } from '../version.js';

const JOBS: { id: JobName; name: string; when: string }[] = [
  { id: 'album-searches', name: 'Search for wanted albums', when: 'One album every 15 minutes, when automatic searching is on' },
  { id: 'new-posts', name: 'Check indexers for new posts', when: 'Every 15 minutes, when automatic searching is on' },
  { id: 'metadata', name: 'Update artists from MusicBrainz', when: 'Every 10 minutes, for artists that are due' },
  { id: 'discovery', name: 'Refresh recommendations', when: 'Every night' },
  { id: 'lists', name: 'Check import lists', when: 'Every day or week, as each list says' },
  { id: 'release-check', name: 'Look for releases to notify about', when: 'Every 15 minutes' },
];

/** Settings, About: the version for everyone, and how the installation is doing for admins. */
export const aboutRoutes: FastifyPluginAsync = async (app) => {
  app.get('/about', async (request): Promise<AboutResponse> => ({
    version: VERSION,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    // Paths and errors say things about the server that members have no use for.
    system: request.user!.role === 'admin' ? await system(app) : null,
  }));
};

async function system(app: FastifyInstance): Promise<SystemView> {
  const file = app.db.$client.memory ? null : path.resolve(app.db.$client.name);
  const [databaseBytes, ffmpeg, folders, configFree] = await Promise.all([
    file ? databaseSize(file) : null,
    app.transcoder.version(),
    app.fileStore.folders.view(),
    file ? freeBytes(path.dirname(file)) : null,
  ]);
  return {
    databaseBytes,
    ffmpeg,
    disks: [
      ...(file ? [{ path: path.dirname(file), use: 'config' as const, freeBytes: configFree, problem: null }] : []),
      ...folders.map((folder) => ({ path: folder.path, use: 'music' as const, freeBytes: folder.freeBytes, problem: folder.problem })),
    ],
    jobs: [scan(app), ...recorded(app)],
  };
}

/** With the write-ahead log, which can be larger than the file itself for a while. */
async function databaseSize(file: string): Promise<number | null> {
  const sizes = await Promise.all([file, `${file}-wal`].map((part) => stat(part).then((s) => s.size, () => null)));
  return sizes[0] === null ? null : sizes[0]! + (sizes[1] ?? 0);
}

function recorded(app: FastifyInstance): JobView[] {
  const rows = new Map(app.db.select().from(jobs).all().map((row) => [row.name, row]));
  return JOBS.map((job) => {
    const row = rows.get(job.id);
    return { ...job, lastRunAt: row?.lastRunAt?.toISOString() ?? null, lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null, error: row?.error ?? null };
  });
}

/** The scan keeps its own record, which Settings, Library shows as well. */
function scan(app: FastifyInstance): JobView {
  const { state, finishedAt, error } = app.fileStore.scanStatus();
  return {
    id: 'scan',
    name: 'Scan music folders',
    when: 'Every 6 hours',
    lastRunAt: finishedAt,
    lastSuccessAt: state === 'failed' ? null : finishedAt,
    error,
  };
}
