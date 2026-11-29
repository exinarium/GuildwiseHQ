#!/usr/bin/env bash
# Builds the media image (help videos) labelled with the content hash of media/videos and the hash of its recipe
# (every other file in media/: Dockerfile, Caddyfile, caddy/ module, build-manifest.mjs).
#   scripts/media-build.sh [image-tag]        (default tag: aom-media:latest)
# --no-cache-filter media reruns the final stage (its `apk upgrade`) on every build, so new Alpine fixes are picked up.
set -euo pipefail
cd "$(dirname "$0")/.."
TAG="${1:-aom-media:latest}"
HASH="$(node media/build-manifest.mjs media/videos --hash)"
RECIPE="$(node media/build-manifest.mjs media --recipe-hash)"
docker build --no-cache-filter media --build-arg "MEDIA_HASH=$HASH" --build-arg "MEDIA_RECIPE=$RECIPE" -t "$TAG" media/
echo "built $TAG (media hash $HASH, recipe $RECIPE)"
