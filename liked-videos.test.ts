import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('queues unseen likes without overwriting entries and retries failed writes', () => {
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
          const id = /^\\/videos\\/youtube-like-(\\w+)\\.json$/.exec(url.pathname)?.[1];
          if (!expected.includes(id) || init.method !== 'PUT' ||
              init.headers['If-Match'] !== 'null_etag' ||
              url.searchParams.get('auth') !== 'firebase-token') return badRequest();
          if (process.env.FAIL_WRITE === id) return new Response(null, { status: 503 });
          const rows = JSON.parse(readFileSync('queue.json', 'utf8'));
          if (id in rows) return Response.json(rows[id], { status: 412 });
          rows[id] = JSON.parse(init.body);
          writeFileSync('queue.json', JSON.stringify(rows));
          return new Response(null, { status: 204 });
        }
        if (url.pathname !== '/youtube/v3/videos' ||
            init.headers.Authorization !== 'Bearer token') return badRequest();
        const params = url.searchParams;
        if (params.get('part') === 'snippet' && params.has('id')) {
          const ids = params.get('id').split(',');
          if (!ids.every(id => allowed.delete(id))) return badRequest();
          return Response.json({ items: ids.map(id => ({ id, snippet: { title: titles[id] } })) });
        }
        if (params.get('part') !== 'id' || params.get('myRating') !== 'like') return badRequest();
        return Response.json(params.get('pageToken') === 'next'
          ? { items: [{ id: process.env.NEW_LIKE ? 'c' : 'b' }] }
          : { items: [{ id: 'a' }], nextPageToken: 'next' });
      };
    `,
    );
    function run(expectedDetails = '', newLike = '', failWrite = ''): string {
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
          NEW_LIKE: newLike,
          EXPECT_DETAILS: expectedDetails,
        },
      });
      expect(result.stderr.toString()).toBe(
        failWrite
          ? `Firebase queue write failed for ${failWrite}: HTTP 503\n`
          : '',
      );
      expect(result.exitCode).toBe(failWrite ? 1 : 0);
      return result.stdout.toString();
    }
    expect(run('a,b', '', 'b')).toBe(
      '{"url":"https://www.youtube.com/watch?v=a","title":"First"}\n',
    );
    expect(run('b')).toBe(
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
    expect(run('c', '1')).toBe('');
    expect(run('', '1')).toBe('');
    expect(JSON.parse(readFileSync(queue, 'utf8'))).toEqual(rows);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
