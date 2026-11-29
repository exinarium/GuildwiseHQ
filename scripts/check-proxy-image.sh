#!/usr/bin/env bash
# Live check of the HTTPS proxy image (docker-compose.prod.yml service `caddy`, media/Dockerfile target proxy):
#   1. deploy/Caddyfile (and each extra Caddyfile given) passes `caddy validate`;
#   2. it serves the app over HTTPS with the internal CA (AOM_DOMAIN=localhost, what check-prod-compose.sh uses);
#   3. it obtains a certificate over ACME and renews it (a local Pebble test CA, 2-minute certificates);
#   4. each extra Caddyfile (for example the UAT edge one) serves the app too, with AOM_DOMAIN=localhost:4443.
#   scripts/check-proxy-image.sh [image] [extra Caddyfile ...]      (default image: aom-proxy:latest)
# Uses its own network and containers (no bind mounts; ports bound to 127.0.0.1 only) and removes them at the end.
# Exit 0 = all checks passed.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="${1:-aom-proxy:latest}"
shift || true
EXTRA=("$@")
PEBBLE="ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef" # v2.10.3
P="gw-proxy-check-$$"
WORK="$(mktemp -d)"
cleanup() {
  docker rm -f "$P-app" "$P-pebble" "$P-internal" "$P-acme" "$P-extra" >/dev/null 2>&1 || true
  docker network rm "$P" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

docker network create "$P" >/dev/null
# The upstream stand-in for `app` and `video-worker`: a plain HTTP responder (the proxy image itself).
printf ':4600 {\n\trespond /api/health "ok" 200\n\trespond "app ok" 200\n}\n' > "$WORK/app.Caddyfile"
docker create --name "$P-app" --network "$P" --network-alias app --network-alias video-worker "$IMAGE" >/dev/null
docker cp "$WORK/app.Caddyfile" "$P-app:/etc/caddy/Caddyfile"
docker start "$P-app" >/dev/null

# 1. validate
validate() { # file domain
  docker run --rm -i -e AOM_DOMAIN="$2" --entrypoint sh "$IMAGE" -c \
    'cat > /tmp/Caddyfile && caddy validate --config /tmp/Caddyfile --adapter caddyfile' < "$1" > "$WORK/validate.log" 2>&1 ||
    { cat "$WORK/validate.log" >&2; fail "caddy validate $1 (AOM_DOMAIN=$2)"; }
  ok "caddy validate $1 (AOM_DOMAIN=$2)"
}
validate deploy/Caddyfile localhost
validate deploy/Caddyfile guildwise.example.com
for f in "${EXTRA[@]}"; do validate "$f" localhost:4443; done

# Starts a proxy container with a Caddyfile; prints the host port that maps to $4.
start_proxy() { # name caddyfile domain container-port
  docker create --name "$1" --network "$P" -e AOM_DOMAIN="$3" -p "127.0.0.1::$4" "$IMAGE" >/dev/null
  docker cp "$2" "$1:/etc/caddy/Caddyfile"
}
wait_https() { # host port path expect
  for _ in $(seq 1 60); do
    body="$(curl -ksS --max-time 3 --resolve "$1:$2:127.0.0.1" "https://$1:$2$3" 2>/dev/null || true)"
    [ "$body" = "$4" ] && return 0
    sleep 1
  done
  return 1
}

# 2. internal CA, deploy/Caddyfile as shipped
start_proxy "$P-internal" deploy/Caddyfile localhost 443
docker start "$P-internal" >/dev/null
PORT="$(docker port "$P-internal" 443/tcp | head -1 | sed 's/.*://')"
wait_https localhost "$PORT" / "app ok" || { docker logs "$P-internal" 2>&1 | tail -20 >&2; fail "internal CA: no app response"; }
ISSUER="$(curl -ksv --resolve "localhost:$PORT:127.0.0.1" "https://localhost:$PORT/api/health" 2>&1 >/dev/null | grep -i 'issuer:' | head -1)"
case "$ISSUER" in *"Caddy Local Authority"*) ;; *) fail "internal CA: unexpected issuer: $ISSUER" ;; esac
ok "deploy/Caddyfile serves the app over HTTPS with the internal CA ($ISSUER)"

# 3. ACME against Pebble: issuance, then renewal of a 2-minute certificate
cat > "$WORK/pebble.json" <<'JSON'
{"pebble":{"listenAddress":"0.0.0.0:14000","managementListenAddress":"0.0.0.0:15000",
"certificate":"test/certs/localhost/cert.pem","privateKey":"test/certs/localhost/key.pem",
"httpPort":5002,"tlsPort":5001,"ocspResponderURL":"","externalAccountBindingRequired":false,
"retryAfter":{"authz":1,"order":1},"keyAlgorithm":"ecdsa",
"profiles":{"default":{"description":"2-minute certificates for the renewal check","validityPeriod":120}}}}
JSON
docker create --name "$P-pebble" --network "$P" --network-alias pebble -e PEBBLE_VA_ALWAYS_VALID=1 -e PEBBLE_VA_NOSLEEP=1 \
  "$PEBBLE" -config /test/config/gw.json >/dev/null
docker cp "$WORK/pebble.json" "$P-pebble:/test/config/gw.json"
docker start "$P-pebble" >/dev/null
docker cp "$P-pebble:/test/certs/pebble.minica.pem" "$WORK/pebble.minica.pem"
# deploy/Caddyfile with the test CA added to its global options block (the first line that is only "{").
awk '!done && /^\{$/ {print; print "\tacme_ca https://pebble:14000/dir"; print "\tacme_ca_root /etc/caddy/pebble.minica.pem"; print "\trenew_interval 10s"; done=1; next} {print}' deploy/Caddyfile > "$WORK/acme.Caddyfile"
grep -q 'acme_ca https://pebble' "$WORK/acme.Caddyfile" || fail "could not add the test CA to deploy/Caddyfile"
start_proxy "$P-acme" "$WORK/acme.Caddyfile" proxy.test 443
docker cp "$WORK/pebble.minica.pem" "$P-acme:/etc/caddy/pebble.minica.pem"
docker start "$P-acme" >/dev/null
PORT="$(docker port "$P-acme" 443/tcp | head -1 | sed 's/.*://')"
wait_https proxy.test "$PORT" / "app ok" || { docker logs "$P-acme" 2>&1 | tail -30 >&2; fail "ACME: no app response"; }
ISSUER="$(curl -ksv --resolve "proxy.test:$PORT:127.0.0.1" "https://proxy.test:$PORT/" 2>&1 >/dev/null | grep -i 'issuer:' | head -1)"
case "$ISSUER" in *Pebble*) ;; *) fail "ACME: unexpected issuer: $ISSUER" ;; esac
docker logs "$P-acme" 2>&1 | grep -q '"certificate obtained successfully"' || fail "ACME: no 'certificate obtained successfully' in the log"
ok "ACME: certificate for proxy.test obtained from the test CA ($ISSUER)"
for _ in $(seq 1 180); do
  docker logs "$P-acme" 2>&1 | grep -q '"certificate renewed successfully"' && break
  sleep 1
done
docker logs "$P-acme" 2>&1 | grep -q '"certificate renewed successfully"' || { docker logs "$P-acme" 2>&1 | tail -30 >&2; fail "ACME: no renewal within 3 minutes"; }
wait_https proxy.test "$PORT" / "app ok" || fail "ACME: no app response after the renewal"
ok "ACME: certificate renewed, app still served"

# 4. extra Caddyfiles (the UAT edge listens on 4443)
for f in "${EXTRA[@]}"; do
  docker rm -f "$P-extra" >/dev/null 2>&1 || true
  start_proxy "$P-extra" "$f" localhost:4443 4443
  docker start "$P-extra" >/dev/null
  PORT="$(docker port "$P-extra" 4443/tcp | head -1 | sed 's/.*://')"
  wait_https localhost "$PORT" /api/health ok || { docker logs "$P-extra" 2>&1 | tail -20 >&2; fail "$f: no app response"; }
  ok "$f serves the app over HTTPS on 4443"
done
echo "all proxy checks passed ($IMAGE: $(docker run --rm "$IMAGE" caddy version))"
