#!/bin/bash
# A fake docker for the own-script wrapper: every compose service has its own running image id in $FAKE_ROOT/state-own/running-<service>.
echo "docker $*" >> "$FAKE_ROOT/calls.log"
S="$FAKE_ROOT/state-own"; mkdir -p "$S"
args=("$@")
case "$*" in
  *" down"*|*" rm "*|*" stop"*|*" kill"*|*" -v"*|*"--remove-orphans"*|*"prune"*) echo "docker $*" >> "$FAKE_ROOT/forbidden.log" ;;
esac
if [ "$1" = compose ]; then
  rb=""
  for ((i=0;i<${#args[@]};i++)); do
    if [ "${args[$i]}" = "-f" ]; then
      f="${args[$((i+1))]}"
      [ -f "$S/first-file" ] || echo "$f" > "$S/first-file"
      case "$f" in */rollback.yml) rb="$f"; cp "$f" "$FAKE_ROOT/rollback.yml" ;; esac
    fi
  done
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      -p|-f|--profile) shift 2 ;;
      *) break ;;
    esac
  done
  case "$1" in
    version) echo 2.40.0 ;;
    config) printf 'postgres\napp\nvideo-worker\n' ;;
    ps) [ "${2:-}" = -q ] && [ -f "$S/running-$3" ] && echo "cid-$3" ;;
    exec) cat >/dev/null; head -c 4000 /dev/zero | tr '\0' 'x' ;;
    up)
      [ -f "$FAKE_ROOT/up-fails" ] && { echo "up failed" >&2; exit 1; }
      echo "$*" >> "$FAKE_ROOT/up.log"
      shift
      for s in "$@"; do
        case "$s" in
          -*) ;;
          *)
            img=""
            [ -n "$rb" ] && img=$(awk -v want="  $s:" '$0 == want { getline; sub(/^ *image: "/, ""); sub(/"$/, ""); print }' "$rb")
            echo "$img" > "$S/running-$s"
            echo "$s=$img" >> "$FAKE_ROOT/up-images.log" ;;
        esac
      done ;;
  esac
  exit 0
fi
case "$1" in
  version) echo 29.1.2 ;;
  info) exit 0 ;;
  inspect)
    case "$*" in
      *Labels*) f=$(cat "$S/first-file" 2>/dev/null); echo "$f|$(dirname -- "$f")||" ;;
      *) id="${*: -1}"; cat "$S/running-${id#cid-}" 2>/dev/null ;;
    esac ;;
  tag) echo "$2 $3" >> "$FAKE_ROOT/tags.log" ;;
esac
exit 0
