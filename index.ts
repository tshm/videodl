import { initializeApp } from 'firebase/app';
import { getDatabase, ref, set, get, remove, child, update } from 'firebase/database';
import proc from 'process';
import sanitize from 'sanitize-filename';
import { fileURLToPath } from 'node:url';

const log = {
  level: 'debug',
  debug: (txt: string) => console.debug(txt),
  info: (txt: string) => console.info(txt),
  error: (txt: string) => console.error(txt),
  warn: (txt: string) => console.warn(txt),
};
const DRY_RUN = process.env.DRY_RUN || false;
log.level = DRY_RUN ? 'debug' : 'info';
if (DRY_RUN) log.debug('run as DRY_RUN');

const LIMIT = +(process.env.LIMIT || 99);
const MAX_FAILURES = Number(process.env.MAX_FAILURES ?? 3);

function processArguments() {
  if (proc.argv.length > 2) {
    log.info(`change dir to "${proc.argv[2]}"`);
    const cwd = proc.argv[2];
    const cmd = [
      process.env.YTDLP || 'yt-dlp',
      '--config-locations',
      `${cwd}/.yt-dlp.conf`,
      '--plugin-dirs',
      fileURLToPath(new URL('./.yt-dlp-plugins', import.meta.url)),
    ];
    return { cmd, cwd };
  }
  log.error('need folder path as an argument');
  return null;
}

type RunResult = {
  success: boolean;
  msg: string;
};

/** run external command */
function run(cmds: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const ret = Bun.spawnSync(cmds, { cwd, env: process.env });
    const result = {
      success: ret.success,
      msg: ret.stdout.toString() + ret.stderr.toString(),
    };
    if (ret.success) {
      log.info(`running ${cmds} success ${result.msg}`);
      resolve(result);
    } else {
      log.error(`running ${cmds} failed ${result.msg}`);
      reject(result.msg);
    }
  });
}

/** sanitize filename */
function getSafeBasename(basename: string) {
  const str = basename.replace(/%/g, '％');
  return sanitize(
    Buffer.byteLength(str, 'utf8') > 200 ? str.substring(0, 50) : str,
  );
}

type AudioFormat = {
  language?: string;
  format_note?: string;
  vcodec?: string;
  acodec?: string;
  language_preference?: number;
};

/** original audio language from video metadata; null when unknown */
function detectOriginalLang(url: string, cmd: string[], cwd: string): Promise<string | null> {
  const ret = Bun.spawnSync(
    [...cmd, '--dump-single-json', '--skip-download', '--no-write-subs', '--no-warnings', '--no-playlist', '--no-progress', '--', url],
    { cwd, env: process.env }
  );
  if (!ret.success) return Promise.resolve(null);
  try {
    const info = JSON.parse(ret.stdout.toString()) as { formats?: AudioFormat[] };
    const fmts = info.formats ?? [];
    const orig = fmts.find((f) => f.format_note?.includes('original') && f.language);
    if (orig?.language) return Promise.resolve(orig.language.split('-')[0]);
    const audios = fmts.filter((f) => f.vcodec === 'none' && f.acodec !== 'none' && f.language);
    const uniq = [...new Set(audios.map((f) => (f.language as string).split('-')[0]))];
    if (uniq.length === 1) return Promise.resolve(uniq[0]);
    if (audios.length > 0) {
      const best = audios.reduce((a, b) => (b.language_preference ?? 0) > (a.language_preference ?? 0) ? b : a);
      return Promise.resolve((best.language as string).split('-')[0]);
    }
    return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
}

function execDl({ cmd, cwd }: { cmd: string[]; cwd: string }) {
  return async ({ title, url }: { title: string; url: string }) => {
    log.info(`calling ytdl "${title}" (${url})`);
    let prefix: string | null = null;
    if (!DRY_RUN) {
      try {
        prefix = await detectOriginalLang(url, cmd, cwd);
      } catch (e) {
        log.warn(`lang detect failed for ${url}: ${e}`);
      }
    }
    if (!prefix) {
      prefix = /[㐀-䶿一-鿿豈-﫿぀-ヿｦ-ﾟ]/.test(title) ? 'ja' : 'en';
    }
    const basename = getSafeBasename(`${prefix}_${title}`);
    if (DRY_RUN) {
      log.warn(`DRYRUN: basename:\n-> "${basename}"`);
      return true;
    }
    // prefer original audio; fallback covers single-audio videos without the marker
    const format = 'bv[height<=480]+ba[format_note*=original]/bv[height<=480]+ba/b[height<=480]';
    const dlcmd = [
      ...cmd,
      '--no-progress',
      '--output',
      `${basename}.%(ext)s`,
      '-f',
      format,
      '--',
      url,
    ];
    const { success, msg } = await run(dlcmd, cwd);
    log.info(`download result ${url}: ${success} - ${msg}`);
    return success;
  };
}

type Video = {
  title: string;
  url: string;
  error?: string;
  failureCount?: number;
  watched?: boolean;
};

function getFailureCount({ error, failureCount }: Video) {
  return failureCount ?? (error === undefined ? 0 : 1);
}

function VideoDb() {
  return {
    getDatabaseInstance() {
      const config = {
        apiKey: process.env.apiKey,
        authDomain: process.env.authDomain,
        databaseURL: process.env.databaseURL,
        storageBucket: process.env.storageBucket,
      };
      // if (DRY_RUN) log.debug(`config: ${JSON.stringify(config)}`);
      const app = initializeApp(config);
      return getDatabase(app);
    },

    async forEach(
      action: (arg: { title: string; url: string }) => Promise<boolean>,
    ) {
      const database = this.getDatabaseInstance();
      const snapshot = await get(child(ref(database), 'videos'));
      const obj: Record<string, Video> | null = snapshot.val();
      if (!obj) {
        log.info('empty list');
        return false;
      }
      let downloads = 0;
      const tasks = Object.entries(obj)
        .filter(([, video]) => {
          if (video.watched === true) return true;
          if (
            !video.url ||
            downloads >= LIMIT ||
            getFailureCount(video) >= MAX_FAILURES
          ) return false;
          downloads += 1;
          return true;
        })
        .map(([videoId, video]) => ({
          video,
          videoRef: ref(database, `/videos/${videoId}`),
        }))
        .map(async ({ video, videoRef }) => {
          const { title, url, watched } = video;
          if (watched === true) {
            log.info(`deleting pre-marked item: ${title}`);
            await remove(videoRef);
            return true;
          }
          try {
            await action({ title, url });
          } catch (e) {
            const error = String(e);
            const failureCount = getFailureCount(video) + 1;
            log.error(`videodl: download failed (${failureCount}/${MAX_FAILURES}): ${title} (${error})`);
            if (!DRY_RUN) await update(videoRef, { error, failureCount });
            return false;
          }
          if (DRY_RUN) return true;
          await set(child(videoRef, 'watched'), true);
          await remove(videoRef);
          return true;
        });
      const results = await Promise.allSettled(tasks);
      let success = true;
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        success = success && result.value;
      }
      return success;
    },
  };
}

/** main procedure */
async function main() {
  log.info('starting application ...');
  if (!Number.isSafeInteger(MAX_FAILURES) || MAX_FAILURES < 1) {
    log.error('MAX_FAILURES must be a positive integer');
    return 1;
  }
  const args = processArguments();
  if (!args) return 1;
  try {
    const db = VideoDb();
    const v = await db.forEach(execDl(args));
    log.info(`exiting: ${v}`);
    return 0;
  } catch (e) {
    log.error(`caught exception. exiting: ${e}`);
    return 1;
  }
}

const ret = await main();
log.info('ending....');
process.exit(ret);
