import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('skips historical likes, queues new likes once and retries failed writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'liked-videos-'));
  try {
    const preload = join(dir, 'api.ts');
    const queue = join(dir, 'queue.json');
    writeFileSync(queue, '{}');
    writeFileSync(
      preload,
      `
      import { readFileSync, writeFileSync } from 'node:fs';
      const expected = process.env.EXPECT_DETAILS.split(',').filter(Boolean);
      const allowed = new Set(expected);
      const titles = { a: 'First', b: 'Second', c: '新着' };
      Date.now = () => Date.parse(process.env.POLL_TIME);
      let pages = 0;
      process.on('exit', () => writeFileSync('poll.json', JSON.stringify({ pages, missing: [...allowed] })));
      const like = (videoId, publishedAt) => ({ id: 'item-' + videoId, snippet: { resourceId: { videoId }, publishedAt } });
      globalThis.fetch = async (input, init) => {
        const url = new URL(input);
        if (url.hostname === 'oauth2.googleapis.com' &&
            init.body.get('grant_type') === 'refresh_token') {
          return Response.json({ access_token: 'token' });
        }
        const badRequest = () => new Response(null, { status: 400 });
        if (url.hostname === 'identitytoolkit.googleapis.com') {
          const body = JSON.parse(init.body);
          return url.pathname === '/v1/accounts:signInWithPassword' &&
              url.searchParams.get('key') === 'firebase-key' &&
              body.email === 'queue@example.test' && body.password === 'password' &&
              body.returnSecureToken === true
            ? Response.json({ idToken: 'firebase-token' }) : badRequest();
        }
        if (url.hostname === 'test.firebaseio.com') {
          // Firebase rejects silent responses for conditional writes.
          if (url.searchParams.get('print') === 'silent' && init.headers['If-Match']) {
            return badRequest();
          }
          const id = /^\\/videos\\/youtube-like-(\\w+)\\.json$/.exec(url.pathname)?.[1];
          if (!expected.includes(id) || init.method !== 'PUT' ||
              init.headers['If-Match'] !== 'null_etag' ||
              url.searchParams.get('auth') !== 'firebase-token') return badRequest();
          if (process.env.FAIL_WRITE === id) return new Response(null, { status: 503 });
          const rows = JSON.parse(readFileSync('queue.json', 'utf8'));
          if (id in rows) return Response.json(rows[id], { status: 412 });
          rows[id] = JSON.parse(init.body);
          writeFileSync('queue.json', JSON.stringify(rows));
          return Response.json(rows[id]);
        }
        if (init.headers.Authorization !== 'Bearer token') return badRequest();
        const params = url.searchParams;
        if (url.pathname === '/youtube/v3/channels' && params.get('mine') === 'true') {
          return Response.json({ items: [{ contentDetails: { relatedPlaylists: { likes: 'LL' } } }] });
        }
        if (url.pathname === '/youtube/v3/videos' && params.has('id')) {
          const ids = params.get('id').split(',');
          if (!ids.every(id => allowed.delete(id))) return badRequest();
          return Response.json({ items: ids.map(id => ({ id, snippet: { title: titles[id] } })) });
        }
        if (url.pathname !== '/youtube/v3/playlistItems' || params.get('playlistId') !== 'LL') return badRequest();
        pages++;
        const old = like('old', '2025-01-01T00:00:00Z');
        const boundary = like('boundary', '2025-01-02T00:00:00Z');
        if (process.env.INITIAL) return Response.json({ items: [old, boundary] });
        return Response.json(params.get('pageToken') === 'next'
          ? { items: [like(process.env.NEW_LIKE ? 'c' : 'b', '2025-01-02T01:00:00Z'), old] }
          : { items: [like('a', '2025-01-02T01:00:00Z'), like('resurfaced', '2024-01-01T00:00:00Z')], nextPageToken: 'next' });
      };
    `,
    );
    function run(
      expectedDetails = '',
      {
        newLike = false,
        failWrite = '',
        initial = false,
        pages = 1,
        time = '2025-01-02T02:00:00Z',
      } = {},
    ): string {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--preload',
          preload,
          join(import.meta.dir, 'liked-videos.ts'),
        ],
        cwd: dir,
        env: {
          ...process.env,
          YOUTUBE_CLIENT_ID: 'id',
          YOUTUBE_CLIENT_SECRET: 'secret',
          YOUTUBE_REFRESH_TOKEN: 'refresh',
          YOUTUBE_LIKES_DB: join(dir, 'seen.sqlite'),
          databaseURL: 'https://test.firebaseio.com',
          apiKey: 'firebase-key',
          FIREBASE_EMAIL: 'queue@example.test',
          FIREBASE_PASSWORD: 'password',
          FAIL_WRITE: failWrite,
          NEW_LIKE: newLike ? 'yes' : '',
          EXPECT_DETAILS: expectedDetails,
          INITIAL: initial ? 'yes' : '',
          POLL_TIME: initial ? '2025-01-02T00:00:00Z' : time,
        },
      });
      expect(result.stderr.toString()).toBe(
        failWrite
          ? `Firebase queue write failed for ${failWrite}: HTTP 503\n`
          : '',
      );
      expect(result.exitCode).toBe(failWrite ? 1 : 0);
      expect(JSON.parse(readFileSync(join(dir, 'poll.json'), 'utf8'))).toEqual({
        pages,
        missing: [],
      });
      return result.stdout.toString();
    }
    expect(run('', { initial: true })).toBe('');
    expect(JSON.parse(readFileSync(queue, 'utf8'))).toEqual({});
    expect(run('a,b', { failWrite: 'b', pages: 2 })).toBe(
      '{"url":"https://www.youtube.com/watch?v=a","title":"First"}\n',
    );
    expect(run('b', { pages: 2 })).toBe(
      '{"url":"https://www.youtube.com/watch?v=b","title":"Second"}\n',
    );
    expect(run()).toBe('');
    const rows = JSON.parse(readFileSync(queue, 'utf8'));
    expect(rows).toEqual({
      a: {
        url: 'https://www.youtube.com/watch?v=a',
        title: 'First',
        mark: 'youtube-like',
      },
      b: {
        url: 'https://www.youtube.com/watch?v=b',
        title: 'Second',
        mark: 'youtube-like',
      },
    });
    rows.c = {
      url: 'https://www.youtube.com/watch?v=c',
      title: 'Existing title',
      mark: 'youtube-like',
      error: 'previous download failed',
    };
    writeFileSync(queue, JSON.stringify(rows));
    // A late addition behind the previous head is picked up on the daily scan.
    expect(run('', { newLike: true, time: '2025-01-03T01:59:59Z' })).toBe('');
    const daily = { newLike: true, time: '2025-01-03T02:00:00Z' };
    expect(run('c', { ...daily, pages: 2 })).toBe('');
    expect(run('', daily)).toBe('');
    expect(run('', { newLike: true, pages: 2, time: '2025-01-04T02:00:00Z' })).toBe('');
    expect(JSON.parse(readFileSync(queue, 'utf8'))).toEqual(rows);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
