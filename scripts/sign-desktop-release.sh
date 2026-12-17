#!/usr/bin/env bash
# Signs a desktop app release manifest with minisign. Run it ONLY on the machine that holds the secret key (the owner's
# laptop, ideally offline): never on a server or in CI.
#
#   scripts/sign-desktop-release.sh <desktop-manifest.json> [--key <secret key>] [--pub <public key>]
#
# Same key as the runner release (default ~/.minisign/guildwise-runner-release.key); the trusted comment
# "guildwise-desktop <version>" keeps a desktop signature apart from a runner one. Writes
# <desktop-manifest.json>.minisig and verifies it with --pub when that file exists. Upload the .minisig to the draft
# release `desktop-v<version>` and publish it.
set -euo pipefail
MANIFEST="${1:-}"
[ -n "$MANIFEST" ] && [ -f "$MANIFEST" ] || { echo "usage: $0 <desktop-manifest.json> [--key <secret key>] [--pub <public key>]" >&2; exit 2; }
shift
KEY="$HOME/.minisign/guildwise-runner-release.key"
PUB="$HOME/guildwise-runner-release.pub"
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="${2:?--key needs a file}"; shift 2 ;;
    --pub) PUB="${2:?--pub needs a file}"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
command -v minisign >/dev/null || { echo "minisign is not installed (sudo apt install minisign, or brew install minisign)" >&2; exit 1; }
[ -f "$KEY" ] || { echo "no secret key at $KEY (give --key)" >&2; exit 1; }
read -r PRODUCT VERSION < <(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(`${m.product||""} ${m.version||""}`)' "$MANIFEST")
[ "$PRODUCT" = guildwise-desktop ] && [ -n "$VERSION" ] || { echo "$MANIFEST is not a desktop app release manifest" >&2; exit 1; }
minisign -S -s "$KEY" -m "$MANIFEST" -x "$MANIFEST.minisig" -t "guildwise-desktop $VERSION"
if [ -f "$PUB" ]; then
  minisign -V -p "$PUB" -m "$MANIFEST" -x "$MANIFEST.minisig"
else
  echo "signed; verify it yourself: minisign -V -p <your .pub> -m $MANIFEST -x $MANIFEST.minisig" >&2
fi
echo "wrote $MANIFEST.minisig (guildwise-desktop $VERSION)"
