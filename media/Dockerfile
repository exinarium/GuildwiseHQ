# syntax=docker/dockerfile:1
# Guildwise HQ help videos: a small static server (Caddy: HTTP Range, correct MIME types, no directory listing).
# Build context is this folder:  docker build -t aom-media media/   (scripts/media-build.sh also labels the image)
# The app server forwards /videos/* to this service (AOM_MEDIA_URL=http://media:80).
# Every FROM is pinned by digest; Caddy is built from the committed module in caddy/ (go.sum locks every dependency).
# The one bump point for Caddy, Go and the Caddy dependencies of both images: caddy/go.mod + go.sum and the golang and
# CADDY_BASE lines below.  Targets: the default (last stage) is the help-video server; --target proxy is the HTTPS proxy.

# The runtime base of both images (upstream Caddy image: CA certificates, mailcap, XDG dirs, CMD).
ARG CADDY_BASE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM node:26.13-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS manifest
WORKDIR /videos
COPY videos/ /videos/
COPY build-manifest.mjs /build-manifest.mjs
RUN node /build-manifest.mjs /videos

# Caddy v2.11.9 with patched dependencies (x/net, x/crypto, otel) and Go 1.27.4. -s -w only: Trivy reads the buildinfo.
FROM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS caddy
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly
WORKDIR /src
COPY caddy/go.mod caddy/go.sum ./
RUN go mod download && go mod verify
COPY caddy/main.go ./
RUN go build -trimpath -ldflags='-s -w' -o /out/caddy . && /out/caddy version

# The HTTPS front proxy (docker-compose.prod.yml service `caddy`): the same module, only the modules deploy/Caddyfile
# uses (caddy/proxy/main.go). Built only for --target proxy; the media build skips these two stages.
FROM caddy AS caddy-proxy
COPY caddy/proxy/main.go ./proxy/
RUN go build -trimpath -ldflags='-s -w' -o /out/caddy-proxy ./proxy && /out/caddy-proxy version

FROM ${CADDY_BASE} AS proxy
RUN apk upgrade --no-cache
COPY --from=caddy-proxy /out/caddy-proxy /usr/bin/caddy

FROM ${CADDY_BASE} AS media
# Alpine security fixes. BuildKit caches this layer: scripts/media-build.sh passes --no-cache-filter media so it reruns
# on every build (by hand: docker build --no-cache-filter media ...).
RUN apk upgrade --no-cache
COPY --from=caddy /out/caddy /usr/bin/caddy
# The content hash of media/videos (scripts/media-build.sh passes it): scripts/media-changed.sh compares it.
ARG MEDIA_HASH=""
LABEL org.guildwise.media-hash="${MEDIA_HASH}"
# The hash of the image recipe (every file in media/ except videos/): a Dockerfile or caddy/ change also rebuilds.
ARG MEDIA_RECIPE=""
LABEL org.guildwise.media-recipe="${MEDIA_RECIPE}"
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=manifest /videos/ /srv/videos/
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1
