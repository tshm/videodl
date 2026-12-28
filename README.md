# videodl

A project for downloading videos from various sources using `yt-dlp`. It leverages Firebase Realtime Database to manage a queue of video URLs for background downloading.

## Prerequisites

Before you begin, ensure you have the following installed:

- Bun
- Devbox (for a consistent development environment)
- yt-dlp (2025.05.22 or newer), ffmpeg
- Docker with Compose (for automatic YouTube PO Token generation)

You will also need a Firebase project with the Realtime Database enabled.

## Setup

**Clone the repository** and navigate into the directory.

## Installation

Install Dependencies

```bash
bun install
```

Configure Environment

- Create a `.env` file in the project root.
- Add your Firebase project configuration credentials to the `.env` file. You can find these in your Firebase project settings.
- Use [`rule.json`](rule.json) as a template for UID-restricted Realtime
  Database rules. Replace `REPLACE_WITH_WORKER_UID` with the authenticated
  downloader's Firebase Authentication UID and `REPLACE_WITH_LIKES_WRITER_UID`
  with the likes poller's Firebase Authentication UID. The template gives the
  downloader read/write access and the poller write access. The bundled
  downloader does not sign in to Firebase by itself; it cannot access a queue
  protected by these rules without separate authentication setup.

### YouTube PO Tokens

The worker lets yt-dlp select its current default YouTube clients rather than
forcing `mweb`. This allows yt-dlp's client selection to track YouTube changes.
The [bgutil provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)
is available when a selected client needs PO Tokens; see the
[yt-dlp PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide).
Install the plugin and start its local token server once:

```bash
bash setup-pot.sh
```

This downloads the version 2.0.2 plugin into `.yt-dlp-plugins/` and starts the
matching Docker image. The unauthenticated server is published only at
`127.0.0.1:4416`; do not expose it publicly. Keep Docker running when downloading.
The worker loads the plugin for both metadata lookup and downloads, independently
of the target directory. `YTDLP` overrides must support yt-dlp plugins.

Verify with a public YouTube URL (no download or Firebase access):

```bash
yt-dlp --ignore-config --plugin-dirs "$PWD/.yt-dlp-plugins" \
  -v --simulate \
  'https://www.youtube.com/watch?v=NFw-FrYmAEw'
```

Look for `PO Token Providers: bgutil:http-2.0.2` to confirm plugin discovery.
If a selected client needs a token, also expect a `Generating a ... PO Token`
line. Default clients may not request one. Simulation verifies extraction, not
media access: even `--check-formats` can succeed before a full download gets 403.

Manage the server with `docker compose logs pot-provider` or
`docker compose down`. To upgrade, change the version in both `setup-pot.sh`
and `compose.yaml`, then rerun setup.

### YouTube HTTP 403 or unexpected sign-in errors

The worker reads `<TARGET>/.yt-dlp.conf`, not just this repository's sample
configuration. That file can still force a client after a worker code change.
To use yt-dlp's defaults, remove `youtube:player_client=...` or
`youtube:player-client=...` overrides from the target configuration.
In particular, `web_creator` requires account cookies and can cause
`Please sign in` for public videos when no cookies are supplied.

If token generation and JavaScript solving succeed but media requests return
403, do not assume the token provider is missing. Forcing `mweb` can still fail.
Verify with the actual target configuration and a full download, rather than
`--ignore-config` or the sample configuration. Keep yt-dlp up to date (`dl.sh`
runs `yt-dlp -U`).

PO Tokens and default clients cannot guarantee avoiding YouTube's IP/account
restrictions; see the [provider's warning](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)
and [YouTube troubleshooting guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#youtube).
Use cookies only when needed: the latter documents account-ban risks.

After fixing the download issue, clear both `failureCount` and `error` on the
affected `/videos/{id}` row to give it a fresh set of attempts.

## Usage

For cron, run `./dl.sh` with `TARGET` set in `.env.local` or the environment.
It imports new YouTube likes before updating yt-dlp and processing the queue.
If the import fails, the downloader still runs and the script exits nonzero.

To start the background downloader process:

```bash
bun run index.ts /path/to/downloads
```

Successful downloads are marked `watched=true` and then removed from `/videos`.
Each run also deletes any existing `watched=true` rows, including rows with an
error or no URL. `LIMIT` caps eligible downloads, not completed-row cleanup.
Dry runs skip download writes but still delete existing watched rows.

A failed download stores the latest `error` and increments `failureCount` in
Firebase. The worker makes at most one attempt per item per run. Once the count
reaches `MAX_FAILURES`, later runs leave the item in the queue without attempting
it. The default is `3`; set `MAX_FAILURES` to a positive integer in `.env.local`
(for `dl.sh`) or in the environment. An older row with only `error` counts as
one prior failure.

Run the isolated queue regression checks without Firebase access or downloads:

```bash
bun test ./index.test.ts
```

### Queue newly seen YouTube likes

#### 1. Create an OAuth client

1. Sign in to the [Personal mode setup page](https://console.cloud.google.com/auth/overview/personal)
   with the Google account whose YouTube likes you want to read. Select or
   create a Personal mode project. An existing External project cannot be
   converted to Personal mode; create a separate project instead.
2. Choose **Web application** because OAuth Playground handles the browser
   callback. Add `https://developers.google.com/oauthplayground` (no trailing
   slash) under **Authorized redirect URIs**.
3. Create the client and save its **Client ID** and **Client secret** from the
   creation dialog. In the same project, enable
   [YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com).

[Personal mode](https://support.google.com/cloud/answer/15549945#user-type-personal)
is limited to the account that created the app, requires no OAuth verification,
and avoids the seven-day refresh token expiration of **External / Testing**
for this scope.

#### 2. Get a refresh token

1. Open [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/).
   In the gear menu, enable **Use your own OAuth credentials**, enter the
   client ID and secret, set **Access type** to **Offline** and **Force prompt**
   to **Consent Screen**.
2. In **Step 1**, enter `https://www.googleapis.com/auth/youtube.readonly`,
   select **Authorize APIs**, and grant access as the account whose likes you
   want to read.
3. In **Step 2**, select **Exchange authorization code for tokens** and save
   the **Refresh token**, not the **Access token**. Step 3 is not needed.

#### 3. Configure and run

Add the `YOUTUBE_` entries from [`.env.sample`](.env.sample) to your local `.env`
without overwriting any existing settings. Fill in `YOUTUBE_CLIENT_ID` and
`YOUTUBE_CLIENT_SECRET` from the client creation dialog and
`YOUTUBE_REFRESH_TOKEN` from Playground. Do not commit or share those values.
The script exchanges the refresh token for an access token on each run, so
browser authorization is not needed for scheduled runs.

Use the worker's `databaseURL` for Firebase Realtime Database. Before enabling
**Email/Password** in Firebase Authentication, make sure the deployed rules
deny queue access to non-allowlisted users, including on ancestor paths.
Do not use `auth !== null` alone: anyone who signs up could otherwise access
the queue. Once the provider is enabled, create a dedicated poller user in
Firebase Authentication and add its UID to the deployed rules as
`REPLACE_WITH_LIKES_WRITER_UID`. Set `apiKey`, `FIREBASE_EMAIL`, and
`FIREBASE_PASSWORD` in `.env`. Use the Firebase project's API key, not a
YouTube API key.

```bash
chmod 600 .env
bun run liked-videos.ts
```

The first run with this version sets a permanent start time in the SQLite
file, including when upgrading an existing file. Only videos added to your
Liked videos playlist after that time are eligible. The video's original
upload date does not matter. Previously processed IDs stay excluded, even
if you unlike and re-like a video.
Queue entries use `/videos/youtube-like-<id>` and contain `url`, `title`, and
`mark: "youtube-like"`. Existing entries at that key are not overwritten.
Each newly created entry is also printed as one `{"url":"…","title":"…"}` JSON
line. A failed Firebase write leaves the ID unseen so it can be retried.
The first poll after installation or upgrade reads the entire
[likes playlist](https://developers.google.com/youtube/v3/docs/playlistItems).
Subsequent polls read through the page containing the previous successful
poll's first playlist item, normally just one page (up to 50 likes). If that
item is gone, polling continues to the end. The first poll at least 24 hours
after the last full scan checks all pages again for delayed or reordered likes.
Titles are fetched only for eligible IDs. Videos liked and unliked between
polls may be missed.

Keep `.youtube-likes.sqlite` between runs. For cron, use the same working
directory or set `YOUTUBE_LIKES_DB` to an absolute path. Use a separate database
per account. IDs saved by earlier versions remain seen and are not backfilled.
The script only queues videos; the downloader handles downloading separately.

## Dependencies

The project uses the following dependencies:

- TypeScript
- Devbox
- Bun

---
