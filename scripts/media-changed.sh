#!/usr/bin/env bash
# Tells whether media/ changed since the media image was built (so a deploy can skip the media rebuild).
#   scripts/media-changed.sh [image-tag]      (default tag: aom-media:latest)
# Compares both labels: the content hash of media/videos and the recipe hash (every other file in media/).
# Exit 0 = changed (or no image / a label missing): rebuild with scripts/media-build.sh.
# Exit 1 = unchanged: skip the rebuild.  Exit 2 = error.   Prints "changed" or "unchanged" and the hashes.
set -uo pipefail
cd "$(dirname "$0")/.."
TAG="${1:-aom-media:latest}"
CURRENT="$(node media/build-manifest.mjs media/videos --hash)" || { echo "cannot hash media/videos" >&2; exit 2; }
RECIPE="$(node media/build-manifest.mjs media --recipe-hash)" || { echo "cannot hash media/" >&2; exit 2; }
BUILT="$(docker image inspect --format '{{ index .Config.Labels "org.guildwise.media-hash" }}' "$TAG" 2>/dev/null || true)"
BUILT_RECIPE="$(docker image inspect --format '{{ index .Config.Labels "org.guildwise.media-recipe" }}' "$TAG" 2>/dev/null || true)"
echo "current: $CURRENT recipe $RECIPE"
echo "image:   ${BUILT:-(none)} recipe ${BUILT_RECIPE:-(none)}"
if [ -n "$BUILT" ] && [ "$BUILT" = "$CURRENT" ] && [ -n "$BUILT_RECIPE" ] && [ "$BUILT_RECIPE" = "$RECIPE" ]; then
  echo unchanged
  exit 1
fi
echo changed
exit 0
