import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';

type LikedPage = {
  items: { id: string }[];
  nextPageToken?: string;
};
type Video = { id: string; snippet: { title: string } };

async function request<T>(url: string | URL, init: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const detail =
      error?.error?.message ?? error?.error_description ?? response.statusText;
    throw new Error(
      `${new URL(url).hostname}: HTTP ${response.status} ${detail}`,
    );
  }
  return (await response.json()) as T;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running this script`);
  return value;
}

type QueueVideo = { url: string; title: string };
type Enqueue = (id: string, video: QueueVideo) => Promise<boolean>;

async function firebaseQueue(): Promise<Enqueue> {
  const database = new URL(requiredEnv('databaseURL'));
  if (database.protocol !== 'https:')
    throw new Error('databaseURL must use HTTPS');

  let idToken: string | undefined;
  if (process.env.FIREBASE_EMAIL || process.env.FIREBASE_PASSWORD) {
    const signIn = new URL(
      'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword',
    );
    signIn.searchParams.set('key', requiredEnv('apiKey'));
    ({ idToken } = await request<{ idToken: string }>(signIn, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: requiredEnv('FIREBASE_EMAIL'),
        password: requiredEnv('FIREBASE_PASSWORD'),
        returnSecureToken: true,
      }),
    }));
  }

  return async (id, video) => {
    if (!/^[\w-]+$/.test(id))
      throw new Error(`Invalid YouTube video ID: ${id}`);
    const url = new URL(`/videos/youtube-like-${id}.json`, database);
    url.searchParams.set('print', 'silent');
    if (idToken) url.searchParams.set('auth', idToken);

    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': 'null_etag' },
      body: JSON.stringify({ ...video, mark: 'youtube-like' }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new Error(
        `Firebase queue write failed for ${id}: network error or timeout`,
      );
    });
    await response.body?.cancel();
    if (response.status === 412) return false; // Already queued; preserve worker state.
    if (!response.ok) {
      throw new Error(
        `Firebase queue write failed for ${id}: HTTP ${response.status}`,
      );
    }
    return true;
  };
}

async function main(): Promise<void> {
  const { access_token } = await request<{ access_token: string }>(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      body: new URLSearchParams({
        client_id: requiredEnv('YOUTUBE_CLIENT_ID'),
        client_secret: requiredEnv('YOUTUBE_CLIENT_SECRET'),
        refresh_token: requiredEnv('YOUTUBE_REFRESH_TOKEN'),
        grant_type: 'refresh_token',
      }),
    },
  );

  const db = new Database(
    process.env.YOUTUBE_LIKES_DB ?? '.youtube-likes.sqlite',
  );
  db.run('PRAGMA busy_timeout = 5000');
  db.run('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY NOT NULL)');
  const insert = db.query(
    'INSERT INTO seen (id) VALUES (?) ON CONFLICT(id) DO NOTHING',
  );
  const seen = db.query('SELECT 1 FROM seen WHERE id = ?');
  let enqueue: Enqueue | undefined;

  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  const detailsUrl = new URL(url);
  detailsUrl.searchParams.set('part', 'snippet');
  detailsUrl.searchParams.set('fields', 'items(id,snippet(title))');
  url.search = new URLSearchParams({
    part: 'id',
    myRating: 'like',
    maxResults: '50',
    fields: 'nextPageToken,items(id)',
  }).toString();
  const auth = { headers: { Authorization: `Bearer ${access_token}` } };
  while (true) {
    const page = await request<LikedPage>(url, auth);
    const unseen = page.items.filter(({ id }) => !seen.get(id));
    if (unseen.length) {
      detailsUrl.searchParams.set('id', unseen.map(({ id }) => id).join(','));
      const { items } = await request<{ items: Video[] }>(detailsUrl, auth);
      for (const { id, snippet } of items) {
        if (seen.get(id)) continue;
        enqueue ??= await firebaseQueue();
        const video = {
          url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
          title: snippet.title,
        };
        const created = await enqueue(id, video);
        // A failed write must leave this ID eligible for the next run.
        if (insert.run(id).changes && created) {
          writeFileSync(1, JSON.stringify(video) + '\n');
        }
      }
    }
    // ponytail: scan every available page; a seen ID does not establish a time cutoff.
    if (!page.nextPageToken) break;
    url.searchParams.set('pageToken', page.nextPageToken);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
