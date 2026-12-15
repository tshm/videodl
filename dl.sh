#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1

export PATH="${PATH}:${HOME}/.local/bin:${PWD}/.devbox/nix/profile/default/bin"
# Bun loads .env itself. Never export the empty credentials in .env.sample.
set -a
source ./.env.default || exit 1
if [[ -f .env.local ]]; then
  source ./.env.local || exit 1
fi
set +a

: "${TARGET:?Set TARGET to the download directory}"
likes_status=0
bun run liked-videos.ts || likes_status=$?
if (( likes_status != 0 )); then
  echo 'YouTube likes import failed; continuing with the existing queue.' >&2
fi

yt-dlp -U
bun run index.ts "$TARGET" || exit $?
exit "$likes_status"

