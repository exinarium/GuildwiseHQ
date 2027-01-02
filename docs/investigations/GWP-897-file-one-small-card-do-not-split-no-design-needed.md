# Caddy module: raise the OpenTelemetry set to 1.48.0

## Question

The image scans of aom-media and core-proxy (and later the Cloud `caddy` profile) fail with 19 MEDIUM findings in
`/usr/bin/caddy`. They all come from the OpenTelemetry modules at 1.47.0 / 0.23.0 and all have a fix in the 1.48.0
release (3 December 2026), among them CVE-2026-162186, CVE-2026-162188 and CVE-2026-162195. Which exact versions make
up the 1.48.0 set for the modules in `media/caddy/go.mod`? What else does Go move with them? How do we prove the fix?

## Findings

### Where the change lives

- `media/Dockerfile` (lines 5-7) names `media/caddy/go.mod` + `go.sum` as the only bump point for the Caddy
  dependencies of both images.
  - Stage `caddy` (line 19) runs `go mod download && go mod verify` with `GOTOOLCHAIN=local GOFLAGS=-mod=readonly`,
    then builds `main.go`. That file imports `modules/standard`, which includes Caddy's tracing module, so otelhttp,
    autoexport and autoprop are compiled in.
  - `caddy-proxy` (line 29) is `FROM caddy` and builds `./proxy` against the same module graph.
  - So one go.mod/go.sum change fixes both binaries.
- Every OpenTelemetry module is `// indirect`. Caddy v2.11.9 pulls them in. No first-party source changes.
- Build image: `golang:1.27.5-alpine3.24` (digest-pinned). go.mod says `go 1.27.4`. Every module in the new set
  declares `go 1.26.0` or lower, so the `go` directive and the toolchain do not move.

### The real 1.48.0 release set (read from proxy.golang.org on 2026-12-30)

The module proxy can be reached from the design sandbox, so the versions below were read directly (`@latest`, `.mod`)
and are not guesses. The core repository (opentelemetry-go, commit `5c813623d675`) was tagged on 2026-12-03. Contrib
(commit `185cae79f4b9`) was tagged on 2026-12-05 and requires exactly otel v1.48.0.

| Module (go.opentelemetry.io/…) | Before | After |
| --- | --- | --- |
| otel | v1.47.0 | v1.48.0 |
| otel/sdk | v1.47.0 | v1.48.0 |
| otel/sdk/metric | v1.47.0 | v1.48.0 |
| otel/sdk/log | v1.47.0 | v1.48.0 |
| otel/trace | v1.47.0 | v1.48.0 |
| otel/metric | v1.47.0 | v1.48.0 |
| otel/log | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlptrace | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlptrace/otlptracegrpc | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlptrace/otlptracehttp | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlpmetric/otlpmetricgrpc | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlpmetric/otlpmetrichttp | v1.47.0 | v1.48.0 |
| otel/exporters/otlp/otlplog/otlploggrpc | v0.23.0 | **v0.24.0** |
| otel/exporters/otlp/otlplog/otlploghttp | v0.23.0 | **v0.24.0** |
| otel/exporters/stdout/stdoutlog | v0.23.0 | **v1.48.0** (see below) |
| otel/exporters/stdout/stdoutmetric | v1.47.0 | v1.48.0 |
| otel/exporters/stdout/stdouttrace | v1.47.0 | v1.48.0 |
| otel/exporters/prometheus | v0.69.0 | v0.70.0 |
| contrib/instrumentation/net/http/otelhttp | v0.72.0 | v0.73.0 |
| contrib/exporters/autoexport | v0.72.0 | v0.73.0 |
| contrib/bridges/prometheus | v0.72.0 | v0.73.0 |
| contrib/propagators/autoprop | v0.72.0 | v0.73.0 |
| contrib/propagators/aws | v1.47.0 | v1.48.0 |
| contrib/propagators/b3 | v1.47.0 | v1.48.0 |
| contrib/propagators/jaeger | v1.47.0 | v1.48.0 |
| contrib/propagators/ot | v1.47.0 | v1.48.0 |

### Two corrections to the card's version wording

1. **otel/log and otel/sdk/log are already stable.** go.mod has them at v1.47.0, not at a 0.23.0 version. The test
   file agrees (lines 116-117). They therefore move to **v1.48.0**. "v0.24.0" would be a downgrade.
2. **stdoutlog graduated to v1 in this release.** Its version list ends `v0.22.0, v0.23.0, v1.48.0`. There is no
   v0.24.0: `@v/v0.24.0.info` answers "unknown revision". The released successor of v0.23.0 is **v1.48.0**. autoexport
   v0.73.0 requires exactly that version, so MVS would select it anyway.

Only the two OTLP log exporters (otlploggrpc, otlploghttp) are at v0.24.0. This still meets the intent of the
acceptance criteria: the 1.48.0 set is used everywhere, and no module is left on 1.47.0 or 0.23.0. The handoff has to
state the two corrections.

### What MVS will move with the set (predicted from the published go.mod files)

The `require` blocks of the new versions force the following modules up. Before → after:

| Module | Before | After (minimum forced) | Required by |
| --- | --- | --- | --- |
| go.opentelemetry.io/auto/sdk | v1.2.1 | v1.2.2 | otel v1.48.0 and all others |
| google.golang.org/grpc | v1.84.0 | v1.85.0 | otlp*grpc v1.48.0 / v0.24.0 |
| google.golang.org/genproto/googleapis/rpc | v0.0.0-20260928230214-8a89bd6388cc | v0.0.0-20261202194610-22e8acf14972 | otlp*grpc |
| google.golang.org/genproto/googleapis/api | v0.0.0-20260928230214-8a89bd6388cc | v0.0.0-20261202194610-22e8acf14972 | otlp*grpc |
| github.com/grpc-ecosystem/grpc-gateway/v2 | v2.31.0 | v2.34.0 | otlp exporters |
| github.com/prometheus/client_golang | v1.24.1 | v1.25.0 | exporters/prometheus v0.70.0, bridges/prometheus v0.73.0 |
| github.com/prometheus/common | v0.72.0 | v0.74.0 | same |
| github.com/prometheus/procfs | v0.22.0 | v0.23.0 | same |
| golang.org/x/oauth2 | v0.37.0 | v0.38.0 | prometheus/common v0.74.0 |
| go.yaml.in/yaml/v3 | v3.0.5 | v3.0.6 | otel sdk v1.48.0 |
| github.com/cenkalti/backoff/v7 | (new) | v7.0.3 | the otlp exporters switched from backoff/v5 |
| github.com/pandatix/go-abnf | (new) | v0.5.5 | prometheus exporter / bridge |
| go.opentelemetry.io/proto/slim/otlp | (new, maybe) | v1.11.1 | autoexport v0.73.0 |

- `go.opentelemetry.io/proto/otlp` stays at **v1.11.1**. The set requires v1.11.0 or v1.11.1. v1.12.0 exists, but
  nothing forces it, so do not request it.
- `github.com/cenkalti/backoff/v5` may stay or be removed by `tidy`, depending on whether anything else still imports
  it.
- None of these modules raises the `go` directive above 1.27.4:
  - grpc, prometheus, oauth2, genproto: `go 1.26.0`
  - backoff/v7: `go 1.23`
- No forced module goes below its current version.
- x/net, x/crypto and klauspost/compress stay where they are. Their current versions are already above anything the
  new set requires: x/net v0.64.0 against at most v0.63.0, compress v1.20.2 against v1.20.1.

The table is a prediction from the published go.mod files. `go mod tidy` has the final say. The builder lists the
**actual** before/after of every module line that changed (`git diff media/caddy/go.mod`) in the handoff, with the reason
"MVS: required by <module>@<version>".

### Guard test

`apps/server/test/media-image.test.ts:106-129` (`MINIMUMS`) is a `>=` check against go.mod.
- It lists otel, sdk, sdk/metric, trace, metric, log, sdk/log, otlploggrpc, otlploghttp, stdoutlog, the four contrib
  0.x modules and the four propagators.
- It does **not** list the OTLP trace/metric exporters, the stdout metric/trace exporters or the prometheus exporter.
  CVE-2026-162186 is in the OTLP exporters, so today nothing would catch a downgrade of exactly the modules that carry
  the CVE.
- The precedent for editing `MINIMUMS` is commit `86865b6d5` (x/net), which updated the rows in place. GWP-304
  (`1aad68095`) changed only go.mod and go.sum and left the test alone.
- No other file in the repository references these module versions. I grepped `*.ts`, `*.sh`, `*.mjs` and `*.yml`.

### Scan flags

The hosted `image-scan.yml` is not in any checkout I can read. The Trivy invocation documented for releases
(`guildwise-cloud/docs/DEPLOY-OPERATOR.md:683-700`, also used by GWP-304) is:
`image --input /img.tar --ignore-unfixed --exit-code 1 --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL`
on a `docker save` tar with a digest-pinned `aquasec/trivy`. DevOps should run it with the hosted workflow's exact
flags if they differ. Never add an ignore file: there is none today.

## Options

1. **One `go get` listing the whole set at the versions above, then `go mod tidy` (recommended).** The set is coherent
   by construction, and the versions are the real 1.48.0 / contrib 0.73.0 tags. MVS moves only what the set requires.
2. `go get -u go.opentelemetry.io/...`. Rejected: `-u` also raises unrelated dependencies, for example proto/otlp
   v1.12.0 and other latest versions, which goes beyond "only what Go forces".
3. Bump only otel core and let MVS drag the rest. Rejected: the contrib and exporter modules would stay on 0.72.0 /
   1.47.0, because MVS never raises a module that nothing requires at a higher version. That leaves a 1.47/1.48 mix and
   the OTLP exporter CVE unfixed.

## Design

### Files changed

1. `media/caddy/go.mod` and `media/caddy/go.sum`. Produce them only with the commands below. Do not edit go.sum by
   hand, and add no replace or exclude directives.
2. `apps/server/test/media-image.test.ts`, the `MINIMUMS` block:
   - otel, sdk, sdk/metric, trace, metric, log, sdk/log: `v1.47.0` → `v1.48.0`
   - otlploggrpc, otlploghttp: `v0.23.0` → `v0.24.0`
   - stdoutlog: `v0.23.0` → `v1.48.0`
   - otelhttp, autoexport, bridges/prometheus, autoprop: `v0.72.0` → `v0.73.0`
   - propagators aws, b3, jaeger, ot: `v1.47.0` → `v1.48.0`
   - **Add** rows so the CVE-carrying exporters are guarded too:
     - `otel/exporters/otlp/otlptrace`, `…/otlptracegrpc`, `…/otlptracehttp`, `…/otlpmetric/otlpmetricgrpc`,
       `…/otlpmetric/otlpmetrichttp`, `otel/exporters/stdout/stdoutmetric`, `otel/exporters/stdout/stdouttrace` at
       `v1.48.0`
     - `otel/exporters/prometheus` at `v0.70.0`

     All of these are in go.mod, so the `toBeDefined()` check holds.
   - Optionally reword the comment on line 106 so it also names the December 2026 OpenTelemetry fix. Keep the same
     style.
   - Leave the caddy, x/net and x/crypto rows untouched.
3. Nothing else changes: no Dockerfile, `main.go`, `proxy/main.go`, Caddyfile, CHANGELOG, Trivy flags or ignore file.
   The comment on Dockerfile line 18 already names "otel".

### Commands (DevOps runs them in the worktree; the builder asks with `--topic environment`)

The host has no Go and the sandbox has no Docker socket. Use the same pinned Go image as the Dockerfile:

```bash
docker run --rm -v "$PWD/media/caddy:/src" -w /src -e GOTOOLCHAIN=local -e CGO_ENABLED=0 \
  golang:1.27.5-alpine3.24@sha256:b06f2e2c1335c73a9a528db388690cf5190e2d93d1352bfe962ddd2cfc21b968 \
  sh -c 'go get \
    go.opentelemetry.io/otel@v1.48.0 \
    go.opentelemetry.io/otel/sdk@v1.48.0 \
    go.opentelemetry.io/otel/sdk/metric@v1.48.0 \
    go.opentelemetry.io/otel/sdk/log@v1.48.0 \
    go.opentelemetry.io/otel/trace@v1.48.0 \
    go.opentelemetry.io/otel/metric@v1.48.0 \
    go.opentelemetry.io/otel/log@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlptrace@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp@v1.48.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc@v0.24.0 \
    go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp@v0.24.0 \
    go.opentelemetry.io/otel/exporters/stdout/stdoutlog@v1.48.0 \
    go.opentelemetry.io/otel/exporters/stdout/stdoutmetric@v1.48.0 \
    go.opentelemetry.io/otel/exporters/stdout/stdouttrace@v1.48.0 \
    go.opentelemetry.io/otel/exporters/prometheus@v0.70.0 \
    go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp@v0.73.0 \
    go.opentelemetry.io/contrib/exporters/autoexport@v0.73.0 \
    go.opentelemetry.io/contrib/bridges/prometheus@v0.73.0 \
    go.opentelemetry.io/contrib/propagators/autoprop@v0.73.0 \
    go.opentelemetry.io/contrib/propagators/aws@v1.48.0 \
    go.opentelemetry.io/contrib/propagators/b3@v1.48.0 \
    go.opentelemetry.io/contrib/propagators/jaeger@v1.48.0 \
    go.opentelemetry.io/contrib/propagators/ot@v1.48.0 \
  && go mod tidy && go mod verify && go build ./... \
  && grep -n "caddyserver/caddy/v2 \|^go \|^toolchain" go.mod \
  && grep -n "go.opentelemetry.io" go.mod'
```

Afterwards, `chown` the two files back to the worktree user, or let DevOps commit them.

### Stop conditions (report, do not widen)

- `go get` or `tidy` changes the `go` directive, adds a `toolchain` line, or moves `github.com/caddyserver/caddy/v2`
  off v2.11.9.
- `go build ./...` fails. That would mean the tracing module of Caddy v2.11.9 is not API-compatible with contrib
  v0.73.0. Do not patch the source; ask on the Desk.
- Any OpenTelemetry line in go.mod is still on 1.47.0, 0.23.0, 0.69.0 or 0.72.0 after `tidy`.
- A module moves that is not in the MVS table above. That is acceptable only if it is indirect and forced. List it
  with the module that requires it.

### Image build and checks (DevOps)

```bash
scripts/media-build.sh aom-media:gwp897
docker build --target proxy -t aom-proxy:gwp897 media/
for i in aom-media:gwp897 aom-proxy:gwp897; do
  docker run --rm "$i" caddy version
  docker run --rm "$i" caddy build-info | grep -E 'go.opentelemetry.io/(otel |otel/exporters/otlp|contrib/instrumentation)'
done
scripts/check-proxy-image.sh aom-proxy:gwp897
```

### Scan (DevOps)

```bash
docker save -o /tmp/m.tar aom-media:gwp897
docker save -o /tmp/p.tar aom-proxy:gwp897
docker run --rm -v /tmp/m.tar:/img.tar:ro "$TRIVY" image --input /img.tar --ignore-unfixed --exit-code 1 --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL
docker run --rm -v /tmp/p.tar:/img.tar:ro "$TRIVY" image --input /img.tar --ignore-unfixed --exit-code 1 --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL
```

`$TRIVY` is a digest-pinned `aquasec/trivy`. Use the hosted image-scan workflow's flags if they differ. Both runs must
exit 0, and CVE-2026-162186, CVE-2026-162188 and CVE-2026-162195 must not appear. If an unrelated fixable finding
appears (for example an Alpine package), record it in the handoff; it is out of scope here.

### Tests (builder, unit only)

`pnpm --filter @aom/server exec vitest run test/media-image.test.ts test/media-proxy.test.ts`. Both are file-content tests and need neither
Docker nor a network.

## Acceptance criteria mapping

| Criterion | How it is met |
| --- | --- |
| otel core at v1.48.0, log modules at the 1.48 release, exporters/prometheus/contrib at the matching versions, nothing left on 1.47.0/0.23.0 | The `go get` list above. otel/log and sdk/log are at v1.48.0 because they are already v1. The otlplog exporters are at v0.24.0. stdoutlog is at v1.48.0 because no v0.24.0 exists. Checked with `grep go.opentelemetry.io go.mod` and by the extended `MINIMUMS` |
| Caddy still v2.11.9, other changes listed with reason | Stop condition plus `git diff media/caddy/go.mod`. Forced moves are listed against the MVS table |
| `go mod verify` passes, go.sum came from `go get` + `tidy` | The single container command. No hand edits |
| Both images build | `media-build.sh` and `docker build --target proxy`. Both stages also run `caddy version` at build time |
| Trivy clean of fixable findings on both, three CVEs gone | The scan step, with the hosted workflow's flags |
| `media-image.test.ts` expects the new versions and passes | Updated and extended `MINIMUMS`. vitest run |
| Handoff lists every changed module before/after plus Trivy for both images | The builder copies the go.mod diff into the handoff (the tables above are the expected result), together with both Trivy summaries |

## Risks

- **Low code risk.** These are minor releases inside one coherent set. Caddy's tracing code uses only stable API.
  `go build ./...` in the container is the early proof.
- **Wider indirect movement than a patch bump:** grpc 1.85, prometheus client 1.25, oauth2 0.38, genproto, and the new
  backoff/v7. All of it is forced by the set and has to be listed.
- **Media image id and recipe hash change.** This is expected: `media-changed.sh` will rebuild the image.
- **Environment.** Go and Docker are only available through DevOps. This is the schedule risk.
