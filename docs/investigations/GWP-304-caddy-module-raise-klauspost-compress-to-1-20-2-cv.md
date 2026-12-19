# Caddy module: raise klauspost/compress to 1.20.2 (CVE-2026-116591)

## Question

Three image scans (aom-media, core-proxy, and the Cloud compose `caddy` profile) report one HIGH finding in
`/usr/bin/caddy`: `github.com/klauspost/compress` v1.20.1 has a flaw in its zstd decoder, CVE-2026-116591, which is
fixed in v1.20.2. What is the smallest change that removes the finding from both images built from `media/Dockerfile`,
and how do we prove it?

## Findings

- **Single bump point.** The header of `media/Dockerfile` (lines 5-7) names `media/caddy/go.mod` and `go.sum` as the
  only place to bump Caddy dependencies for both images. The `caddy` stage (line 19) copies go.mod and go.sum, then
  runs `go mod download && go mod verify` with `GOTOOLCHAIN=local GOFLAGS=-mod=readonly` and builds `/out/caddy`.
  The `caddy-proxy` stage (line 29) is `FROM caddy` and builds `./proxy` against the same module graph. So one
  go.mod/go.sum change fixes both binaries. `proxy` (line 35) and `media` (line 41) copy them to `/usr/bin/caddy`.
- **Current state.**
  - `media/caddy/go.mod:70`: `github.com/klauspost/compress v1.20.1 // indirect`.
  - `media/caddy/go.sum:221-223`:
    - a stale `v1.12.3/go.mod` line, which comes from an older module's go.mod in the graph and is harmless;
    - the `v1.20.1` h1 line;
    - the `v1.20.1/go.mod` line.
  - Module versions: Caddy `v2.11.9`, `go 1.27.4`. Build image: `golang:1.27.5-alpine3.24` (digest-pinned).
- **The dependency is indirect.** Caddy and its plugins (encode/zstd, gzip) pull it in. No first-party code imports it,
  so `main.go` and `proxy/main.go` need no change.
- **Precedent.** Commit `86865b6d5` (x/net v0.63.0 → v0.64.0) used the same pattern: only go.mod and go.sum lines
  moved, plus x/crypto, which x/net required. It also edited `apps/server/test/media-image.test.ts` (the `MINIMUMS`
  table) and the Dockerfile comment. That was a wider change than this card allows (see below).
- **Guard test.** `apps/server/test/media-image.test.ts:100-140` parses `media/caddy/go.mod`. It requires minimum
  versions for Caddy, x/net, x/crypto and otel, and checks that go.sum contains the Caddy h1 line. Moving compress to
  v1.20.2 cannot break any of these assertions. The test is a plain file-content unit test (vitest) and needs no
  Docker.
- **Scanner and ignore lists.** The repository has no `.trivyignore` or other scanner ignore file, and none must be
  added. The scan is not run in CI. `guildwise-cloud/docs/DEPLOY-OPERATOR.md:683-700` describes it: a digest-pinned
  `aquasec/trivy` reads the result of `docker save` with
  `--ignore-unfixed --exit-code 1 --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL`.
  Trivy reads the Go buildinfo; the Dockerfile keeps `-s -w` only, so buildinfo survives.
- **Environment (checked from the design sandbox).**
  - There is no `go` binary on the host, and the sandbox cannot reach the Docker socket.
  - The module proxy (`proxy.golang.org`) is not on the sandbox allowlist, so I could not confirm here that v1.20.2
    exists or read its go.mod.
  - The builder has to do both of these through a golang container started by DevOps (see the build steps).

## Options

1. **`go get github.com/klauspost/compress@v1.20.2` + `go mod tidy` in `media/caddy` (recommended).** The change is
   minimal and reproducible, and it is exactly what the card asks for. The result is one line changed in go.mod, and in
   go.sum the two v1.20.1 lines are replaced by two v1.20.2 lines. tidy decides whether the v1.12.3/go.mod line stays;
   either way is fine.
2. **Bump Caddy itself to a release that already needs compress ≥ v1.20.2.** This is ruled out by the card's
   constraints: it touches a direct dependency and changes `CADDY_BASE` and behaviour.
3. **Add a Trivy ignore entry.** Ruled out: the constraints say the CVE must be fixed, not suppressed.

## Recommendation and design

Option 1.

### Files changed

- `media/caddy/go.mod`: line 70 becomes `github.com/klauspost/compress v1.20.2 // indirect`.
- `media/caddy/go.sum`: drop the v1.20.1 h1 and /go.mod lines and add the v1.20.2 ones that `go mod tidy` writes.
- Nothing else changes:
  - not the Dockerfile (its line 18 comment "patched dependencies (x/net, x/crypto, otel)" can stay; it is not
    exhaustive);
  - not `main.go` or `proxy/main.go`;
  - not the Caddy or Go versions;
  - not the test file;
  - not CHANGELOG. The prior bump did not touch it either. The release changelog is written at release time.

The card limits the diff to go.mod and go.sum, so do **not** add a `['github.com/klauspost/compress', 'v1.20.2']` row
to `MINIMUMS` in `media-image.test.ts` in this card. That row would be a useful regression guard. I am proposing it as
a separate backlog suggestion so the owner can decide.

### Build steps (builder)

There is no Go on the host, so run Go in the same pinned image the Dockerfile uses. Ask DevOps
(`aom devops "..."`) to run it in the worktree, because the sandbox has no Docker socket:

```bash
docker run --rm -v "$PWD/media/caddy:/src" -w /src -e GOTOOLCHAIN=local -e CGO_ENABLED=0 \
  golang:1.27.5-alpine3.24@sha256:b06f2e2c1335c73a9a528db388690cf5190e2d93d1352bfe962ddd2cfc21b968 \
  sh -c 'go get github.com/klauspost/compress@v1.20.2 && go mod tidy && go mod verify && go build ./... && git diff --stat 2>/dev/null; grep -n klauspost/compress go.mod go.sum'
```

(The container writes go.mod and go.sum as root. Ask DevOps to `chown` them back, or let DevOps commit the files if
that is easier.)

### Stop conditions (do not widen the change; report instead)

- `go get` raises the `go` directive above 1.27.5 or adds a `toolchain` line. That would mean compress v1.20.2
  requires a newer Go than the build image has.
- `go mod tidy` moves any other module. A moved **indirect** module is acceptable if v1.20.2 requires it, but it must
  be listed in the PR description. A moved **direct** dependency (Caddy) is not acceptable: stop.
- v1.20.2 is not on the module proxy (`go get` fails with "unknown revision").

### Image verification (DevOps runs Docker)

```bash
scripts/media-build.sh aom-media:gwp304
docker build --target proxy -t aom-proxy:gwp304 media/
for i in aom-media:gwp304 aom-proxy:gwp304; do
  docker run --rm "$i" caddy version                       # exit 0
  docker run --rm "$i" caddy build-info | grep klauspost/compress   # must show v1.20.2
done
scripts/check-proxy-image.sh aom-proxy:gwp304              # validate + HTTPS + ACME, exit 0
docker run -d --name m304 -p 127.0.0.1:8099:80 aom-media:gwp304   # then curl http://127.0.0.1:8099/healthz and a /videos/ file; check logs; rm -f
```

Both stages also run `caddy version` at build time (Dockerfile lines 25 and 31), so a successful build is a first
proof. `caddy build-info` prints the same Go buildinfo that `go version -m` reads, so the runtime image does not need
Go.

### Scan (DevOps)

Use the Trivy run from the operator guide: `docker save` each image, then run a digest-pinned `aquasec/trivy` with
`image --input /img.tar --ignore-unfixed --exit-code 1 --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL`. The result must
have no CVE-2026-116591 and no klauspost/compress finding. If Trivy fails on something unrelated, such as an Alpine
package that has a fix, record it in the handoff; it is not in scope for this card.

## Acceptance criteria mapping

| Criterion | How it is met |
| --- | --- |
| go.mod requires v1.20.2, no v1.20.1 in go.mod/go.sum, `go mod verify` + `go build ./...` pass | `go get` + `tidy` in the golang:1.27.5 container; `grep` of both files; the verify and build commands above |
| buildinfo shows v1.20.2 in both images | `caddy build-info` (or `go version -m` on the binary copied out) in aom-media and aom-proxy |
| Both images build, `caddy version` exits 0, both start normally | Dockerfile build-time `caddy version` plus the explicit `docker run ... caddy version`; `check-proxy-image.sh`; media `/healthz` and a video request |
| Trivy finds no HIGH/CRITICAL for the CVE | The operator-guide Trivy run on both saved tars |
| No new ignore entries | No ignore file exists; the diff touches only go.mod and go.sum |
| Diff is only go.mod + go.sum (plus listed indirect bumps) | Scope rule above; `git diff --stat` before commit |
| Cloud follow-on scans pass | Out of scope: done after merge, when Cloud moves its core pin |

## Risks

- **Low.** compress patch releases are drop-in API-compatible. Caddy uses only the encoder/decoder API.
- **The media image id and recipe hash change.** The card says this is expected.
- **Environment.** Docker and Go need DevOps. This is the main schedule risk, not a code risk.
- **Unrelated scan failures.** Trivy may report a different fixable finding, for example an Alpine package. The
  Dockerfile's `apk upgrade` normally handles those. Report any such finding; do not fix it here.
