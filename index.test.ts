import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const worker = join(import.meta.dir, 'index.ts');

type Video = {
  title: string;
  url?: string;
  watched?: boolean;
  error?: string;
  failureCount?: number;
};

async function runQueue(
  rows: Record<string, Video>,
  dryRun: boolean,
  { removeFailure = '', expectedExitCode = 0, maxFailures }: {
    removeFailure?: string;
    expectedExitCode?: number;
    maxFailures?: string;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'videodl-queue-'));
  const preload = join(dir, 'firebase.ts');
  const result = join(dir, 'result.json');
  const downloader = join(dir, 'yt-dlp');
  try {
    await writeFile(
      preload,
      `import { mock } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
const rows = JSON.parse(process.env.QUEUE_FIXTURE);
process.on('exit', () => writeFileSync(process.env.QUEUE_RESULT, JSON.stringify(rows)));
mock.module('firebase/app', () => ({ initializeApp: () => ({}) }));
mock.module('firebase/database', () => ({
  getDatabase: () => ({}),
  ref: (_, path = '') => path,
  child: (parent, path) => parent + '/' + path,
  get: async () => ({ val: () => rows }),
  remove: async (path) => {
    if (path.split('/')[2] === process.env.QUEUE_REMOVE_FAILURE) throw 'permission denied';
    // Real asynchronous I/O exposes a worker exiting before cleanup finishes.
    await readFile(import.meta.filename);
    delete rows[path.split('/')[2]];
  },
  set: async (path, value) => {
    const [, , id, field] = path.split('/');
    rows[id][field] = value;
  },
  update: async (path, values) => {
    Object.assign(rows[path.split('/')[2]], values);
  },
}));
`,
    );
    await writeFile(downloader, `#!/bin/sh
for arg do
  case "$arg" in
    --dump-single-json) printf '{}\\n'; exit 0 ;;
    https://example.com/fail) printf 'download failed' >&2; exit 1 ;;
  esac
done
`, { mode: 0o755 });
    const proc = Bun.spawnSync(
      [process.execPath, '--preload', preload, worker, dir],
      {
        env: {
          ...process.env,
          DRY_RUN: dryRun ? 'true' : '',
          LIMIT: '1',
          MAX_FAILURES: maxFailures,
          YTDLP: downloader,
          databaseURL: 'https://videodl-test.invalid',
          QUEUE_REMOVE_FAILURE: removeFailure,
          QUEUE_FIXTURE: JSON.stringify(rows),
          QUEUE_RESULT: result,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(proc.exitCode, proc.stdout.toString() + proc.stderr.toString()).toBe(expectedExitCode);
    return JSON.parse(await readFile(result, 'utf8')) as Record<string, Video>;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('deletes all watched rows despite errors, missing URLs, and the batch limit', async () => {
  const pending = { title: 'pending', url: 'https://example.com/pending' };
  const failed = { title: 'failed', url: 'https://example.com/failed', error: 'failed' };
  const missingUrl = { title: 'missing URL' };
  const rows = await runQueue(
    {
      failed,
      missingUrl,
      pending,
      watched: { title: 'watched', url: 'https://example.com/watched', watched: true },
      watchedError: { title: 'watched error', watched: true, error: 'old failure' },
      watchedNoUrl: { title: 'watched without URL', watched: true },
    },
    true,
  );
  expect(rows).toEqual({ pending, failed, missingUrl });
});

test('removes successful downloads immediately and still limits pending downloads', async () => {
  const second = { title: 'second', url: 'https://example.com/second' };
  const rows = await runQueue(
    {
      first: { title: 'first', url: 'https://example.com/first', error: 'prior failure', failureCount: 2 },
      second,
    },
    false,
  );
  expect(rows).toEqual({ second });
});

test('waits for other deletions when one deletion fails', async () => {
  const undeletable = { title: 'undeletable', watched: true };
  const rows = await runQueue(
    {
      undeletable,
      removable: { title: 'removable', watched: true },
    },
    true,
    { removeFailure: 'undeletable', expectedExitCode: 1 },
  );
  expect(rows).toEqual({
    undeletable,
  });
});

test('counts failures across runs and leaves the item pending after three', async () => {
  const failed = { title: 'fails', url: 'https://example.com/fail' };
  let rows: Record<string, Video> = { failed };
  for (const failureCount of [1, 2, 3]) {
    rows = await runQueue(rows, false);
    expect(rows).toEqual({ failed: { ...failed, error: 'download failed', failureCount } });
  }
  const next = { title: 'next', url: 'https://example.com/next' };
  expect(await runQueue({ ...rows, next }, false)).toEqual(rows);
});

test('applies a configured limit and counts legacy errors as one previous failure', async () => {
  const failed = { title: 'fails', url: 'https://example.com/fail', error: 'legacy error' };
  const options = { maxFailures: '2' };
  const rows = await runQueue({ failed }, false, options);
  expect(rows).toEqual({ failed: { ...failed, error: 'download failed', failureCount: 2 } });
  expect(await runQueue(rows, false, options)).toEqual(rows);
});

test('rejects an invalid failure limit without touching the queue', async () => {
  const rows = { watched: { title: 'watched', watched: true } };
  expect(await runQueue(rows, false, { maxFailures: '0', expectedExitCode: 1 })).toEqual(rows);
});
