#!/bin/sh
# Makes the OpenPGP fixtures of the aom fetch-pinned tests: two throwaway keys (A and B, no passphrase), detached signatures
# of file.txt by each, and a SHA256SUMS file signed by A. Only public keys and signatures are kept; the private keys live in
# a temporary home that is removed at the end. Run it where gpg-agent can start (not inside an agent sandbox):
#   sh apps/runner/test/fixtures/fetch-pinned/make-fixtures.sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
home=$(mktemp -d)
chmod 700 "$home"
cleanup() {
  gpgconf --homedir "$home" --kill all >/dev/null 2>&1 || true
  rm -rf "$home"
}
trap cleanup EXIT
g() { gpg --homedir "$home" --batch --pinentry-mode loopback --passphrase '' "$@"; }

g --quick-generate-key 'Fixture Key A <a@fixture.test>' ed25519 sign never
g --quick-generate-key 'Fixture Key B <b@fixture.test>' ed25519 sign never
fpr() { g --with-colons --list-keys "$1" | awk -F: '/^fpr/ { print $10; exit }'; }
a=$(fpr a@fixture.test)
b=$(fpr b@fixture.test)

g --armor --export "$a" >"$dir/pgp-a.pub.asc"
g --armor --export "$b" >"$dir/pgp-b.pub.asc"
printf '%s\n' "$a" >"$dir/pgp-a.fpr"
printf '%s\n' "$b" >"$dir/pgp-b.fpr"

rm -f "$dir/file.txt.asc" "$dir/file.txt.b.asc" "$dir/SHA256SUMS" "$dir/SHA256SUMS.asc"
g --local-user "$a" --armor --detach-sign --output "$dir/file.txt.asc" "$dir/file.txt"
g --local-user "$b" --armor --detach-sign --output "$dir/file.txt.b.asc" "$dir/file.txt"
(cd "$dir" && sha256sum file.txt >SHA256SUMS)
g --local-user "$a" --armor --detach-sign --output "$dir/SHA256SUMS.asc" "$dir/SHA256SUMS"
echo "fixtures written to $dir (key A $a, key B $b)"
