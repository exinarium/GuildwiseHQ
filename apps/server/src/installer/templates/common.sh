# ---------------------------------------------------------------------------------------------------------------------
# Shared helpers (screen output, progress reports, questions, downloads, the runner itself).
# Everything below runs as your own user. Administrator rights (sudo) are used to install system packages and, for the
# dedicated runner user, to run the root-owned tool guildwise-admin, copied from the verified runner release.
# ---------------------------------------------------------------------------------------------------------------------
# Everything this installer creates (the runner tree above all) is writable by its owner only: the runner's start-up check
# refuses a runner whose files another user can change, and a stock Ubuntu account has umask 0002 (UAT R25 F3). Only the
# group and other write bits are added: a stricter umask (077) stays as strict.
umask "$(printf '%04o' $(( 8#$(umask) | 8#022 )))"
STEP_N=0
STEP_TOTAL=0
WARNINGS=()
FAILED=0
SERVICE_MODE=""
# Where a runner installed for your own user lives (and where every runner before 1.10.0 lived).
H_RUNNER_ROOT="${HOME}/.local/share/guildwise/runner"
H_BIN_DIR="${HOME}/.local/bin"
H_DATA_DIR="${AOM_RUNNER_HOME:-${HOME}/.aom-runner}"
# Where the runner of this install lives: the paths above, or the same paths in the dedicated user's home.
RUNNER_ROOT="${H_RUNNER_ROOT}"
BIN_DIR="${H_BIN_DIR}"
DATA_DIR="${H_DATA_DIR}"
CHOOSE_FOLDERS="${GUILDWISE_CHOOSE_FOLDERS:-${EXPERT_MODE:-0}}"
export PATH="${BIN_DIR}:${PATH}"

# The account the runner runs as (R20): "dedicated" (the guildwise-runner system user) or "current" (you).
RUNNER_MODE=""
RUNNER_AS=""
RUNNER_NAME="$(id -un)"
RUNNER_HOME="${HOME}"
DEDICATED_USER="guildwise-runner"
# --instance <name>: a named runner (two runners on one machine, say one paired with UAT and one with production). It gets
# its own user guildwise-runner-<name>, service, CA copy and rootless Docker; every guildwise-admin call
# below carries --instance <name> (run_admin). Without it: the single guildwise-runner, as before.
# shellcheck disable=SC2034 # used by linux.sh (macOS names its LaunchDaemon from the instance instead)
DEDICATED_SERVICE="guildwise-runner"
INSTANCE_ARGS=()
# Root-owned, read-only tools (guildwise-admin, the rootless Docker binaries) and the pinned Node they run on. The runner can never
# change them; they change only when you run this installer again.
ADMIN_DIR="/usr/local/lib/guildwise"
ADMIN="${ADMIN_DIR}/guildwise-admin"
# The admin command as printed in hints (with --instance <name> for a named runner).
ADMIN_HINT="${ADMIN}"
BUNDLED_NODE_BIN="${ADMIN_DIR}/node/bin"
ADMIN_TOOLS_READY=0
# One authorization (DESIGN deps-without-sudo §2): `sudo -v` once, a keepalive, then only `sudo -n`.
AUTHORIZED=0
SUDO_KEEPALIVE_PID=""
# What detect_docker saw (rootful|desktop|own|shared|none) and the socket it names.
DOCKER_FOUND=none
DOCKER_SOCKET=""
# Where a root daemon's socket lives (tests point these into their own folder).
DOCKER_SOCKET_PATHS=(/var/run/docker.sock /run/docker.sock)
# The first signed runner release: an install below it, or one this installer did not verify, is an "older runner".
SIGNED_RUNNER_FLOOR="1.10.0"
LEGACY_RESULT=none
QUARANTINE_DIR=""
# The short command of this runner once it is in place (guildwise-runner[-<name>] in /usr/local/bin): install_short_command.
SHORT_COMMAND=""

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_RESET=$'\033[0m'
else
  C_BOLD=''; C_DIM=''; C_GREEN=''; C_YELLOW=''; C_RED=''; C_RESET=''
fi

have() { command -v "$1" >/dev/null 2>&1; }

json_escape() {
  # Escapes backslashes, quotes and newlines; drops other control characters.
  printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk 'BEGIN { ORS = "\\n" } { print }' | sed -e 's/\\n$//'
}

# report <step> <status: start|ok|warn|fail|info|done|waiting|skipped|off> [detail] [limitSeconds]: tells the Add a
# workstation page how far we are. limitSeconds (the longest a wait lasts) goes along only with waiting.
report() {
  app_report "$@"
  [ -n "${SESSION_TOKEN}" ] || return 0
  have curl || return 0
  local detail="${3:-}" limit=""
  detail="${detail:0:400}"
  if [ "$2" = waiting ] && [[ "${4:-}" =~ ^[1-9][0-9]{0,4}$ ]] && [ "${4}" -le 86400 ]; then limit=",\"limitSeconds\":${4}"; fi
  server_curl -fsS -m 6 -X POST -H 'content-type: application/json' \
    --data "{\"step\":\"$(json_escape "$1")\",\"status\":\"$2\",\"detail\":\"$(json_escape "${detail}")\"${limit}}" \
    "${SERVER_URL}/install/${SESSION_TOKEN}/progress" >/dev/null 2>&1 || true
}

say() { printf '%s\n' "$*"; }
note() { printf '    %s%s%s\n' "${C_DIM}" "$*" "${C_RESET}"; }
good() { printf '    %s[ok]%s %s\n' "${C_GREEN}" "${C_RESET}" "$*"; }
warn() { printf '    %s[!]%s  %s\n' "${C_YELLOW}" "${C_RESET}" "$*"; WARNINGS+=("$*"); }

step() {
  STEP_N=$((STEP_N + 1))
  CURRENT_STEP="$1"
  printf '\n%s[%d/%d] %s%s\n' "${C_BOLD}" "${STEP_N}" "${STEP_TOTAL}" "$1" "${C_RESET}"
  report "$1" start
}
step_ok() { good "$1"; report "${CURRENT_STEP}" ok "$1"; }
step_warn() { warn "$1"; report "${CURRENT_STEP}" warn "$1"; }

help_footer() {
  say ""
  say "  Help:        ${SERVER_URL}/help#install-troubleshooting"
  say "  Contact us:  ${SERVER_URL}/contact?from=installer"
}

# die <what went wrong> [what to do about it]
die() {
  FAILED=1
  printf '\n%s[x] %s%s\n' "${C_RED}" "$1" "${C_RESET}" >&2
  [ -n "${2:-}" ] && printf '    %s\n' "$2" >&2
  report "${CURRENT_STEP:-installer}" fail "$1"
  report "summary" "done" "failed: $1"
  printf '\n%s%s did not finish.%s Nothing is broken: run the same command again and it carries on where it stopped.\n' "${C_BOLD}" "${APP_NAME}" "${C_RESET}" >&2
  help_footer >&2
  exit 1
}

# ---- questions. Without a keyboard (or with GUILDWISE_YES=1) the default answer is used. ---------------------------------
interactive() { [ "${GUILDWISE_YES:-}" != 1 ] && [ -r /dev/tty ] && (: </dev/tty) 2>/dev/null; }

# ---- waits: what it waits for, the longest it waits, and the key that skips it ----------------------------------------
# A skip (S) and a time limit both end the wait and the installer goes on; the summary lists the step with how to finish
# it. Ctrl+C still stops the whole installation.
SKIPPED=()
WAIT_RESULT=""
WAIT_RC=0

# human_secs 30 -> "30 seconds"; 60 -> "1 minute"; 300 -> "5 minutes"
human_secs() {
  local n="$1"
  if [ "${n}" -ge 60 ] && [ $((n % 60)) = 0 ]; then
    n=$((n / 60))
    if [ "${n}" = 1 ]; then printf '1 minute'; else printf '%s minutes' "${n}"; fi
  elif [ "${n}" = 1 ]; then printf '1 second'
  else printf '%s seconds' "${n}"; fi
}

# read_skip_key: 0 when S was pressed within about one second. Without a keyboard it only waits the second. Ctrl+C stays
# a signal (no raw mode). Tests replace it, like wait_enter and read_answer.
read_skip_key() {
  local k=""
  if interactive; then
    read -r -s -n 1 -t 1 k </dev/tty 2>/dev/null || true
    case "${k}" in s|S) return 0 ;; esac
    return 1
  fi
  sleep 1
  return 1
}

# wait_line <what> <seconds>: the line every wait starts with, and the `waiting` report.
wait_line() {
  say "    Waiting for $1 (at most $(human_secs "$2")). Press S to skip."
  report "${CURRENT_STEP:-installer}" waiting "$1" "$2"
}

# step_skipped <why> <how to finish later>: a step (or part of one) that did not happen; the installer goes on.
step_skipped() {
  printf '    %s[-]%s  %s\n' "${C_YELLOW}" "${C_RESET}" "Skipped ($1). Later: $2"
  SKIPPED+=("${CURRENT_STEP:-installer}: $2")
  report "${CURRENT_STEP:-installer}" skipped "$1"
}

# step_off <why>: a step the person switched off with a flag or a setting.
step_off() { note "Off: $1"; report "${CURRENT_STEP:-installer}" off "$1"; }

# wait_until <what> <seconds> <later> <check...>: runs the check about once a second until it passes (0), S is pressed
# (1, WAIT_RESULT=skipped) or the time runs out (1, WAIT_RESULT=timeout). Counts both the rounds and SECONDS, so a
# stubbed sleep cannot make it endless and a slow check cannot make it longer than the limit. With <later> set, a skip or
# a time-out is listed in the summary.
wait_until() {
  local what="$1" limit="$2" later="$3" wait_n=0 wait_end
  wait_end=$((SECONDS + limit))
  shift 3
  wait_line "${what}" "${limit}"
  while [ "${wait_n}" -lt "${limit}" ] && [ "${SECONDS}" -lt "${wait_end}" ]; do
    if "$@"; then WAIT_RESULT="done"; return 0; fi
    if read_skip_key; then
      WAIT_RESULT=skipped
      [ -z "${later}" ] || step_skipped "you pressed S" "${later}"
      return 1
    fi
    wait_n=$((wait_n + 1))
  done
  if "$@"; then WAIT_RESULT="done"; return 0; fi
  WAIT_RESULT=timeout
  [ -z "${later}" ] || step_skipped "nothing came within $(human_secs "${limit}")" "${later}"
  return 1
}

# wait_required <what> <seconds> <check...>: a wait the install cannot go on without (the old runner stopping, the Mac
# Command Line Tools). It names what, the limit, that it cannot be skipped and that Ctrl+C stops the install; there is no
# skip key. 0 when the check passed, 1 when the time ran out (the caller stops the install with how to finish it).
wait_required() {
  local what="$1" limit="$2" wait_n=0 wait_end
  wait_end=$((SECONDS + limit))
  shift 2
  say "    Waiting for ${what} (at most $(human_secs "${limit}")). This step cannot be skipped; Ctrl+C stops the install."
  report "${CURRENT_STEP:-installer}" waiting "${what}" "${limit}"
  while [ "${wait_n}" -lt "${limit}" ] && [ "${SECONDS}" -lt "${wait_end}" ]; do
    if "$@"; then WAIT_RESULT="done"; return 0; fi
    sleep 1
    wait_n=$((wait_n + 1))
  done
  if "$@"; then WAIT_RESULT="done"; return 0; fi
  WAIT_RESULT=timeout
  return 1
}

# wait_program <what> <seconds> <outfile> <command...>: runs a program that waits by itself in the background and stops
# it on S or at the limit. Its output goes to <outfile>, its exit code to WAIT_RC (0 when it was stopped).
wait_program() {
  local what="$1" limit="$2" outfile="$3" wait_pid wait_n=0 wait_end
  wait_end=$((SECONDS + limit))
  shift 3
  WAIT_RC=0
  wait_line "${what}" "${limit}"
  "$@" >"${outfile}" 2>&1 &
  wait_pid=$!
  while kill -0 "${wait_pid}" 2>/dev/null; do
    if read_skip_key; then WAIT_RESULT=skipped; kill "${wait_pid}" 2>/dev/null || true; wait "${wait_pid}" 2>/dev/null || true; return 1; fi
    wait_n=$((wait_n + 1))
    if [ "${wait_n}" -ge "${limit}" ] || [ "${SECONDS}" -ge "${wait_end}" ]; then
      WAIT_RESULT=timeout; kill "${wait_pid}" 2>/dev/null || true; wait "${wait_pid}" 2>/dev/null || true; return 1
    fi
  done
  wait "${wait_pid}" || WAIT_RC=$?
  WAIT_RESULT="done"
  return 0
}

# ask_yn <question> <default y|n> [env override name]; returns 0 for yes
ask_yn() {
  local q="$1" def="$2" envname="${3:-}" ans=""
  if [ -n "${envname}" ] && [ -n "${!envname:-}" ]; then
    case "${!envname}" in 1|y|Y|yes|true) return 0 ;; *) return 1 ;; esac
  fi
  if ! interactive; then [ "${def}" = y ]; return; fi
  local hint="[y/N]"; [ "${def}" = y ] && hint="[Y/n]"
  read -r -p "    ${q} ${hint} " ans </dev/tty || ans=""
  [ -z "${ans}" ] && ans="${def}"
  case "${ans}" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

# ask_typed_yes <question>: true only when a person at the keyboard types "yes". Never answered by --yes, GUILDWISE_YES or a
# missing terminal (those all mean no): for choices that must not happen unattended.
ask_typed_yes() {
  local ans=""
  { [ -r /dev/tty ] && (: </dev/tty) 2>/dev/null; } || return 1
  read -r -p "    $1 " ans </dev/tty || return 1
  [ "${ans}" = yes ]
}

# ask_text <question> <default> -> prints the answer
ask_text() {
  local q="$1" def="$2" ans=""
  if ! interactive; then printf '%s' "${def}"; return; fi
  read -r -p "    ${q} [${def}] " ans </dev/tty || ans=""
  printf '%s' "${ans:-${def}}"
}

ask_secret() {
  local q="$1" ans=""
  interactive || return 1
  read -r -s -p "    ${q} " ans </dev/tty || return 1
  printf '\n' >&2
  printf '%s' "${ans}"
}

# ---- flags (R20 "Non-interactive"). Each one also has a GUILDWISE_* variable. Nothing here comes from the server: the
# installer passes them on to guildwise-runner setup and guildwise-admin, which ask for anything not given. ----------------
OPT_YES="${GUILDWISE_YES:-0}"
OPT_RUNNER_USER="${GUILDWISE_RUNNER_USER:-}"
OPT_LEGACY="${GUILDWISE_LEGACY:-}"
OPT_LEGACY_ONLY=0
OPT_ACCEPT_ROOT_EQ="${GUILDWISE_ACCEPT_ROOT_EQUIVALENT:-0}"
OPT_DEVOPS_ORGS="${GUILDWISE_DEVOPS_ORGS:-}"
OPT_DOCKER="${GUILDWISE_DOCKER:-}"
OPT_DOCKER_SOCKET="${GUILDWISE_DOCKER_SOCKET:-}"
OPT_ACCEPT_SHARED="${GUILDWISE_ACCEPT_SHARED_DAEMON:-0}"
# --skip-baseline: this host manages its packages itself; missing core tools stop the install, the rest are warnings.
OPT_SKIP_BASELINE="${GUILDWISE_SKIP_BASELINE:-0}"
OPT_DEPLOY="${GUILDWISE_DEPLOY:-}"
OPT_DEPLOY_PIN_COMMIT="${GUILDWISE_DEPLOY_PIN_COMMIT:-0}"
OPT_ALLOW_UNSIGNED_FROM="${GUILDWISE_ALLOW_UNSIGNED_FROM:-}"
OPT_FROM_FILE="${GUILDWISE_FROM_FILE:-}"
# A private certificate authority (PEM) the runner service trusts besides the system ones, for a server with its own CA
# (Caddy `tls internal`, a company CA): Node's NODE_EXTRA_CA_CERTS. TLS checks stay on.
OPT_CA_FILE="${GUILDWISE_CA_FILE:-}"
RUNNER_CA=""
OPT_INSTANCE="${GUILDWISE_INSTANCE:-}"
# The one screen of guildwise-runner setup (easy-runner-setup): item 2, item 5 and item 6, and the WSL distro (Windows).
OPT_DEVOPS_REQUESTS="${GUILDWISE_DEVOPS_REQUESTS:-}"
OPT_ALLOW_SCRIPTS="${GUILDWISE_ALLOW_SCRIPTS:-}"
OPT_WITH_YTDLP="${GUILDWISE_WITH_YTDLP:-}"
# item 11: the end-to-end test browser now (opt-in; empty leaves setup's default No)
OPT_WITH_PLAYWRIGHT_BROWSER="${GUILDWISE_WITH_PLAYWRIGHT_BROWSER:-}"
OPT_WSL_DISTRO_NAME="${GUILDWISE_WSL_DISTRO_NAME:-}"
# --new-workstation: the person's yes, given up front, to a NEW workstation when the link cannot re-link the one this
# computer is paired as (another account, or it was unlinked). --yes never gives it (UAT 1.10.0 finding 5).
OPT_NEW_WORKSTATION="${GUILDWISE_NEW_WORKSTATION:-0}"
# --app: run by the desktop app as root, behind the one system prompt the person approved, for the person in --for-user.
# Never asks a question; progress goes to a root-created file the app reads. Without --app nothing below changes.
OPT_APP=0
# A6: set when this run found no policy.json before setup (a new computer): its first app link allows one safety choice
FRESH_POLICY=0
OPT_FOR_USER=""
OPT_PROGRESS_FILE=""
OPT_PAIRING_CODE=""
OPT_SERVER=""
APP_PROGRESS_DIR="/var/run/guildwise-app"
APP_PROGRESS=""
# The app's own copy of the installer (/install/app/...) is the only one rendered with no pairing code and no session token:
# the desktop app runs it with --app, and the Windows script it runs copies it into the runner's own distribution and runs
# it there without --app. Either way the person connects this computer from the app afterwards, so it never pairs without
# a code, asks no questions and does not end with exit 2 for the checks that fail only because it is not connected yet.
APP_SCRIPT=0
if [ -z "${PAIRING_CODE}" ] && [ -z "${SESSION_TOKEN}" ]; then APP_SCRIPT=1; fi

# An install the desktop app started: --app, or the app's own copy run inside the runner's Windows distribution.
app_install() { [ "${OPT_APP}" = 1 ] || [ "${APP_SCRIPT}" = 1 ]; }

# The one list of options, one per line: printed by --help and named after an invalid flag.
OPTIONS_HELP="--help, -h
--yes
--runner-user dedicated|current
--legacy quarantine|remove
--accept-root-equivalent
--devops-orgs none|<name-or-id,...>
--devops-requests ask|auto
--allow-scripts <repo,...>
--with-ytdlp
--no-ytdlp
--with-playwright-browser
--no-playwright-browser
--wsl-distro-name <name>
--docker rootless|host|shared|none
--accept-shared-daemon
--docker-socket <path>
--skip-baseline
--deploy ask|off
--deploy-pin-commit
--allow-unsigned-from <origin>
--from-file <folder>
--ca-file <pem file>
--instance <name>
--new-workstation
--choose-folders"

bad_flag() {
  die "$1" "Options: ${OPTIONS_HELP//$'\n'/, }."
}

set_flag() {
  case "$1" in
    --runner-user) OPT_RUNNER_USER="$2" ;;
    --legacy) OPT_LEGACY="$2" ;;
    --devops-orgs) OPT_DEVOPS_ORGS="$2" ;;
    --docker) OPT_DOCKER="$2" ;;
    --docker-socket) OPT_DOCKER_SOCKET="$2" ;;
    --deploy) OPT_DEPLOY="$2" ;;
    --allow-unsigned-from) OPT_ALLOW_UNSIGNED_FROM="$2" ;;
    --from-file) OPT_FROM_FILE="$2" ;;
    --ca-file) OPT_CA_FILE="$2" ;;
    --instance) OPT_INSTANCE="$2" ;;
    --devops-requests) OPT_DEVOPS_REQUESTS="$2" ;;
    --allow-scripts) OPT_ALLOW_SCRIPTS="$2" ;;
    --wsl-distro-name) OPT_WSL_DISTRO_NAME="$2" ;;
    --for-user) OPT_FOR_USER="$2" ;;
    --progress-file) OPT_PROGRESS_FILE="$2" ;;
    --pairing-code) OPT_PAIRING_CODE="$2" ;;
    --server) OPT_SERVER="$2" ;;
    *) bad_flag "Unknown option: $1" ;;
  esac
}

# --help / -h: the options, then exit 0 before anything is installed (release-readiness O6).
print_help() {
  printf '%s setup. Usage: install.sh [options]\n\nOptions:\n' "${APP_NAME}"
  printf '  %s\n' "${OPTIONS_HELP//$'\n'/$'\n'  }"
  printf '\nRun without options to answer the questions one by one instead.\n'
}

is_uuid() { [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; }

parse_flags() {
  local a
  while [ "$#" -gt 0 ]; do
    a="$1"; shift
    case "${a}" in
      --help|-h) print_help; exit 0 ;;
      --yes|-y) OPT_YES=1 ;;
      --choose-folders) CHOOSE_FOLDERS=1 ;;
      --legacy-only) OPT_LEGACY_ONLY=1 ;;
      --accept-root-equivalent) OPT_ACCEPT_ROOT_EQ=1 ;;
      --deploy-pin-commit) OPT_DEPLOY_PIN_COMMIT=1 ;;
      --accept-shared-daemon) OPT_ACCEPT_SHARED=1 ;;
      --skip-baseline) OPT_SKIP_BASELINE=1 ;;
      --new-workstation) OPT_NEW_WORKSTATION=1 ;;
      --with-ytdlp) OPT_WITH_YTDLP=1 ;;
      --no-ytdlp) OPT_WITH_YTDLP=0 ;;
      --with-playwright-browser) OPT_WITH_PLAYWRIGHT_BROWSER=1 ;;
      --no-playwright-browser) OPT_WITH_PLAYWRIGHT_BROWSER=0 ;;
      --app) OPT_APP=1 ;;
      --runner-user|--legacy|--devops-orgs|--docker|--docker-socket|--deploy|--allow-unsigned-from|--from-file|--ca-file|--instance|--devops-requests|--allow-scripts|--wsl-distro-name|--for-user|--progress-file|--pairing-code|--server)
        [ "$#" -gt 0 ] || bad_flag "${a} needs a value."
        set_flag "${a}" "$1"; shift ;;
      --*=*) set_flag "${a%%=*}" "${a#*=}" ;;
      *) bad_flag "Unknown option: ${a}" ;;
    esac
  done
  validate_flags
}

validate_flags() {
  validate_app_flags
  case "${OPT_YES}" in 1|y|yes|true) OPT_YES=1; export GUILDWISE_YES=1 ;; *) OPT_YES=0 ;; esac
  case "${OPT_ACCEPT_ROOT_EQ}" in 1|y|yes|true) OPT_ACCEPT_ROOT_EQ=1 ;; *) OPT_ACCEPT_ROOT_EQ=0 ;; esac
  case "${OPT_DEPLOY_PIN_COMMIT}" in 1|y|yes|true) OPT_DEPLOY_PIN_COMMIT=1 ;; *) OPT_DEPLOY_PIN_COMMIT=0 ;; esac
  case "${OPT_RUNNER_USER}" in ''|dedicated|current) ;; *) bad_flag "--runner-user is dedicated or current (got ${OPT_RUNNER_USER})." ;; esac
  case "${OPT_LEGACY}" in ''|quarantine|remove) ;; *) bad_flag "--legacy is quarantine or remove (got ${OPT_LEGACY})." ;; esac
  case "${OPT_ACCEPT_SHARED}" in 1|y|yes|true) OPT_ACCEPT_SHARED=1 ;; *) OPT_ACCEPT_SHARED=0 ;; esac
  case "${OPT_NEW_WORKSTATION}" in 1|y|yes|true) OPT_NEW_WORKSTATION=1 ;; *) OPT_NEW_WORKSTATION=0 ;; esac
  case "${OPT_SKIP_BASELINE}" in 1|y|yes|true) OPT_SKIP_BASELINE=1; export GUILDWISE_SKIP_BASELINE=1 ;; *) OPT_SKIP_BASELINE=0 ;; esac
  case "${OPT_DOCKER}" in ''|rootless|host|shared|none) ;; *) bad_flag "--docker is rootless, host, shared or none (got ${OPT_DOCKER})." ;; esac
  case "${OPT_DEPLOY}" in ''|ask|off) ;; *) bad_flag "--deploy is ask or off (got ${OPT_DEPLOY})." ;; esac
  if [ "${OPT_DOCKER}" = host ] && [ "${OPT_ACCEPT_ROOT_EQ}" != 1 ]; then
    bad_flag "--docker host makes the Guildwise app root-equivalent: it needs --accept-root-equivalent as well."
  fi
  if [ "${OPT_DOCKER}" = shared ]; then
    [ "${OPT_ACCEPT_SHARED}" = 1 ] || bad_flag "--docker shared lets the Guildwise app control every container on that daemon: it needs --accept-shared-daemon as well."
    [[ "${OPT_DOCKER_SOCKET}" =~ ^/(var/)?run/[A-Za-z0-9_-][A-Za-z0-9._-]*/docker\.sock$ ]] || bad_flag "--docker shared needs --docker-socket /run/<name>/docker.sock (got ${OPT_DOCKER_SOCKET:-nothing})."
  fi
  if [ -n "${OPT_DEVOPS_ORGS}" ] && [ "${OPT_DEVOPS_ORGS}" != none ]; then
    local id ids
    IFS=, read -r -a ids <<<"${OPT_DEVOPS_ORGS}"
    for id in "${ids[@]}"; do
      # names or ids; guildwise-runner setup checks each against the server's offers (no shortcuts such as "owned")
      case "${id}" in ''|owned|all|any|'*') bad_flag "--devops-orgs is none or organization names or ids separated by commas (got ${id:-an empty name})." ;; esac
      [[ "${id}" =~ [[:cntrl:]] ]] && bad_flag "--devops-orgs holds a control character."
    done
  fi
  if [ "${GUILDWISE_AI:-}" = gateway ]; then
    [ -n "${GUILDWISE_GATEWAY_URL:-}" ] || bad_flag "GUILDWISE_AI=gateway needs GUILDWISE_GATEWAY_URL (the gateway or model server URL)."
    [ -n "${GUILDWISE_GATEWAY_MODEL:-}" ] || bad_flag "GUILDWISE_AI=gateway needs GUILDWISE_GATEWAY_MODEL (the model the agents run on)."
  fi
  case "${OPT_DEVOPS_REQUESTS}" in ''|ask|auto) ;; *) bad_flag "--devops-requests is ask or auto (got ${OPT_DEVOPS_REQUESTS})." ;; esac
  case "${OPT_WITH_YTDLP}" in ''|1|y|Y|yes|true) [ -n "${OPT_WITH_YTDLP}" ] && OPT_WITH_YTDLP=1 ;; 0|n|N|no|false) OPT_WITH_YTDLP=0 ;; *) bad_flag "GUILDWISE_WITH_YTDLP is 1 or 0 (got ${OPT_WITH_YTDLP})." ;; esac
  case "${OPT_WITH_PLAYWRIGHT_BROWSER}" in ''|1|y|Y|yes|true) [ -n "${OPT_WITH_PLAYWRIGHT_BROWSER}" ] && OPT_WITH_PLAYWRIGHT_BROWSER=1 ;; 0|n|N|no|false) OPT_WITH_PLAYWRIGHT_BROWSER=0 ;; *) bad_flag "GUILDWISE_WITH_PLAYWRIGHT_BROWSER is 1 or 0 (got ${OPT_WITH_PLAYWRIGHT_BROWSER})." ;; esac
  [[ "${OPT_ALLOW_SCRIPTS}" =~ [[:cntrl:][:space:]] ]] && bad_flag "--allow-scripts is repository URLs or names separated by commas, without spaces."
  if [ -n "${OPT_WSL_DISTRO_NAME}" ] && ! [[ "${OPT_WSL_DISTRO_NAME}" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
    bad_flag "--wsl-distro-name takes letters, digits, dots, dashes and underscores (got ${OPT_WSL_DISTRO_NAME})."
  fi
  if [ -n "${OPT_ALLOW_UNSIGNED_FROM}" ] && ! [[ "${OPT_ALLOW_UNSIGNED_FROM}" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]]; then
    bad_flag "--allow-unsigned-from is an exact origin such as https://hq.example.com (got ${OPT_ALLOW_UNSIGNED_FROM})."
  fi
  if [ -n "${OPT_FROM_FILE}" ] && [ ! -f "${OPT_FROM_FILE}/manifest.json" ]; then
    bad_flag "--from-file is a folder holding manifest.json, manifest.json.minisig and the aom-runner-<version>.tgz of the Guildwise app (no manifest.json in ${OPT_FROM_FILE})."
  fi
  if [ -n "${OPT_CA_FILE}" ]; then
    if [ ! -f "${OPT_CA_FILE}" ] || [ ! -r "${OPT_CA_FILE}" ]; then
      bad_flag "--ca-file is a readable PEM certificate file (cannot read ${OPT_CA_FILE})."
    fi
    grep -q -- '-----BEGIN CERTIFICATE-----' "${OPT_CA_FILE}" || bad_flag "--ca-file holds no PEM certificate (-----BEGIN CERTIFICATE-----): ${OPT_CA_FILE}."
  fi
  if [ -n "${OPT_INSTANCE}" ]; then
    [[ "${OPT_INSTANCE}" =~ ^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$ ]] ||
      bad_flag "--instance is a short name of lowercase letters, digits and inner dashes, at most 15 (got ${OPT_INSTANCE})."
    case "${OPT_INSTANCE}" in node|guildwise-admin|deploy-compose|docker) bad_flag "--instance ${OPT_INSTANCE} is a reserved name; pick another." ;; esac
    [ "${OPT_RUNNER_USER}" = current ] && bad_flag "--instance gives the Guildwise app a private space of its own: it cannot go with --runner-user current."
    OPT_RUNNER_USER=dedicated
    DEDICATED_USER="guildwise-runner-${OPT_INSTANCE}"
    # shellcheck disable=SC2034 # used by linux.sh
    DEDICATED_SERVICE="${DEDICATED_USER}"
    INSTANCE_ARGS=(--instance "${OPT_INSTANCE}")
    # Its own root-owned tools, from this server's verified release: another instance's install never replaces them,
    # and this one never replaces theirs (or the single runner's in the top-level folder).
    ADMIN_DIR="${ADMIN_DIR}/${OPT_INSTANCE}"
    ADMIN="${ADMIN_DIR}/guildwise-admin"
    BUNDLED_NODE_BIN="${ADMIN_DIR}/node/bin"
    ADMIN_HINT="${ADMIN} --instance ${OPT_INSTANCE}"
  fi
}

# ---- app mode (--app): the desktop app's one elevated install ------------------------------------------------------------
validate_app_flags() {
  if [ "${OPT_APP}" != 1 ]; then
    [ -n "${OPT_FOR_USER}${OPT_PROGRESS_FILE}${OPT_PAIRING_CODE}${OPT_SERVER}" ] &&
      bad_flag "--for-user, --progress-file, --pairing-code and --server go with --app only."
    # the app's copy inside the runner's Windows distribution: no one to answer questions there
    [ "${APP_SCRIPT}" = 1 ] && OPT_YES=1
    return 0
  fi
  [ "$(id -u)" -eq 0 ] || bad_flag "--app runs as root (the desktop app starts it behind the system prompt)."
  [[ "${OPT_FOR_USER}" =~ ^[a-z_][a-z0-9_.-]{0,31}$ ]] || bad_flag "--app needs --for-user <name>: the person whose app asked (got ${OPT_FOR_USER:-nothing})."
  local uid
  uid="$(id -u "${OPT_FOR_USER}" 2>/dev/null)" || bad_flag "--for-user ${OPT_FOR_USER} is not an account on this computer."
  [ "${uid}" != 0 ] || bad_flag "--for-user must be a person, not root."
  if [ -n "${OPT_PROGRESS_FILE}" ] && ! [[ "${OPT_PROGRESS_FILE}" =~ ^[a-z0-9]{16,40}$ ]]; then
    bad_flag "--progress-file is 16 to 40 of a-z and 0-9."
  fi
  if [ -n "${OPT_PAIRING_CODE}" ] && ! [[ "${OPT_PAIRING_CODE}" =~ ^[A-Za-z0-9-]{4,20}$ ]]; then
    bad_flag "--pairing-code is the code from the Computers page."
  fi
  if [ -n "${OPT_SERVER}" ] && [ "${OPT_SERVER%/}" != "${SERVER_URL}" ]; then
    bad_flag "--server ${OPT_SERVER} is not the server this setup command came from (${SERVER_URL})."
  fi
  [ "${OPT_RUNNER_USER}" = current ] && bad_flag "--app always gives the Guildwise app a private space of its own: it cannot go with --runner-user current."
  OPT_RUNNER_USER=dedicated
  OPT_YES=1
  [ -n "${OPT_PAIRING_CODE}" ] && PAIRING_CODE="${OPT_PAIRING_CODE}"
  app_progress_open
}

# The progress file: root creates the folder (root-owned, 0755) and a new file in it (0644, never an existing one or a link),
# so root never writes to a path the person chose. Without --progress-file there is none.
app_progress_open() {
  [ -n "${OPT_PROGRESS_FILE}" ] || return 0
  local f="${APP_PROGRESS_DIR}/${OPT_PROGRESS_FILE}.jsonl"
  if [ -L "${APP_PROGRESS_DIR}" ]; then die "${APP_PROGRESS_DIR} is a link; not writing progress there."; fi
  if ! mkdir -p "${APP_PROGRESS_DIR}" || ! chmod 755 "${APP_PROGRESS_DIR}"; then die "Could not create ${APP_PROGRESS_DIR}."; fi
  if [ ! -d "${APP_PROGRESS_DIR}" ] || [ ! -O "${APP_PROGRESS_DIR}" ]; then die "${APP_PROGRESS_DIR} is not a folder owned by root."; fi
  ( set -o noclobber; : >"${f}" ) 2>/dev/null || die "The progress file ${f} already exists."
  chmod 644 "${f}"
  APP_PROGRESS="${f}"
}

# The installer's step titles → the names the app moves its six lines by (anything else passes through).
app_step_key() {
  case "$1" in
    "Checking this"*) printf 'system' ;;
    "Installing the baseline"|"Installing Node"*|"Xcode"*|"Homebrew"|"Checking Docker") printf 'tools' ;;
    "Administrator rights"*) printf 'admin' ;;
    "Downloading the Guildwise app"|"Installing the Guildwise app"|"Installing Claude Code"|"Installing the PDF renderer") printf 'download' ;;
    "Looking for an older Guildwise app"|"Private space") printf 'user' ;;
    "Pairing with"*|Paired|Connected) printf 'pair' ;;
    "Setting local permissions") printf 'policy' ;;
    "Starting the Guildwise app"*) printf 'service' ;;
    *) printf '%s' "$1" ;;
  esac
}

# app_report <step> <status> [detail]: one JSON line in the progress file (statuses as the app reads them).
app_report() {
  [ -n "${APP_PROGRESS}" ] || return 0
  local status="$2"
  case "${status}" in fail) status=failed ;; start|waiting) status=running ;; skipped|off) status=ok ;; esac
  printf '{"step":"%s","status":"%s","detail":"%s"}\n' "$(json_escape "$(app_step_key "$1")")" "$(json_escape "${status}")" \
    "$(json_escape "${3:-}")" >>"${APP_PROGRESS}" 2>/dev/null || true
}

# The end of an app install: a fresh app link for the person, then the administrator fixes the checks still need.
app_finish() {
  [ "${OPT_APP}" = 1 ] || return 0
  report "app-link" start
  # only a new computer gets the one safety choice in the app; a repair or re-run changes it with the passkey
  local first=""
  [ "${FRESH_POLICY}" = 1 ] && first="--first-choice"
  if run_admin app-link --for-user "${OPT_FOR_USER}" ${first}; then report "app-link" ok "the app can reach this computer"
  else die "Could not link the Guildwise app to this computer." "Press the button in the app again."; fi
  run_admin fix --needed >/dev/null 2>&1 || warn "Some administrator fixes did not finish; the app lists them."
}

# ---- running things as root (guildwise-admin only) and as the runner's account -------------------------------------------
as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; return; fi
  if [ "${AUTHORIZED}" = 1 ]; then
    local rc=0
    sudo -n "$@" || rc=$?
    # a lapsed authorization is not a failed command: stop with a clear message instead
    if [ "${rc}" != 0 ] && ! sudo -n true 2>/dev/null; then
      die "The administrator authorization of this install ran out." "Run the command again."
    fi
    return "${rc}"
  fi
  if have sudo; then sudo "$@"; else return 127; fi
}

# The root actions of an install, listed before the one authorization.
ROOT_ACTIONS=(
  "install the baseline packages (build tools, git, curl, unzip, the Playwright/Chromium libraries, fonts, rootless Docker prerequisites)"
  "install the root-owned tools and the rootless Docker binaries in ${ADMIN_DIR}"
  "create the Guildwise app's private space (a user account of its own) and its service; remove what 1.10.0 dropped (sudoers rules, a sealed sudo password)"
  "set up the Docker of the private space (a subordinate id range, an AppArmor profile where needed, lingering)"
  "place the short command of the Guildwise app in /usr/local/bin (owned by root; it runs the Guildwise app in its private space)"
)

# A runner already lives on this computer: the dedicated user, its system service or LaunchDaemon, or files of a runner
# kept for your own user.
runner_installed_here() {
  id -u "${DEDICATED_USER}" >/dev/null 2>&1 && return 0
  compgen -G "/etc/systemd/system/${DEDICATED_SERVICE}*.service" >/dev/null 2>&1 && return 0
  compgen -G "/Library/LaunchDaemons/com.guildwisehq.runner*.plist" >/dev/null 2>&1 && return 0
  [ -n "$(legacy_paths)" ]
}

# A used install link on a computer with no runner cannot connect anything: stop before any change (before sudo), so
# nothing is half-installed. A re-run on a computer that is already connected still repairs it, as before.
link_preflight() {
  [ "${PAIRING_CODE}" = USED-CODE ] || return 0
  runner_installed_here && return 0
  printf '%s\n' 'This install link has expired or was already used.' >&2
  printf '%s\n' "Make a new one: ${SERVER_URL}/settings/computers > Add a computer, then run the new command." >&2
  report "connected" fail "install link already used"
  exit 1
}

# "Administrator rights (once)": one `sudo -v`, kept alive in the background until the installer exits; every later root
# step uses `sudo -n` and never asks again (owner 2026-11-21: "the user is busy authorizing everything once").
authorize_once() {
  if [ "$(id -u)" -eq 0 ]; then AUTHORIZED=1; step_ok "Running as root: no separate authorization"; return; fi
  have sudo || die "Administrator rights are needed once, and sudo is not installed." "Install sudo, or run the setup command as root, then run the command again."
  say "    These steps need administrator rights, asked for once now:"
  local a; for a in "${ROOT_ACTIONS[@]}"; do say "      - ${a}"; done
  sudo -v || die "Administrator rights were not given." "Run the command again and enter your password when asked."
  # F3: a host that keeps no sudo timestamp (timestamp_timeout=0) would ask at every step
  sudo -n true 2>/dev/null ||
    die "sudo keeps no authorization on this computer: run the setup command as root (sudo bash <installer>)." "Run it as root this once; nothing else changes."
  AUTHORIZED=1
  ( while kill -0 "$$" 2>/dev/null; do sleep 50; sudo -n -v >/dev/null 2>&1 || exit 0; done ) >/dev/null 2>&1 &
  SUDO_KEEPALIVE_PID=$!
  trap 'stop_keepalive' EXIT
  step_ok "Administrator rights given once for this install"
}

stop_keepalive() {
  [ -n "${SUDO_KEEPALIVE_PID}" ] && kill "${SUDO_KEEPALIVE_PID}" 2>/dev/null; SUDO_KEEPALIVE_PID=""
  # the installer's one-time pairing link file, if an aborted run left it
  [ -n "${PAIR_OPEN_DIR:-}" ] && rm -rf "${PAIR_OPEN_DIR}"; PAIR_OPEN_DIR=""
  return 0
}

# run_admin <args...>: guildwise-admin as root, for this install's runner (with --instance <name> for a named one).
run_admin() { as_root "${ADMIN}" ${INSTANCE_ARGS[@]+"${INSTANCE_ARGS[@]}"} "$@"; }

runner_path() { printf '%s' "${RUNNER_HOME}/.local/bin:${BUNDLED_NODE_BIN}:/usr/local/bin:/usr/bin:/bin"; }

# as_runner <command...>: runs it as the runner's account (yourself in "current" mode), in its home, with its PATH.
# shellcheck disable=SC2016 # the inner sh expands $HOME and $@ itself
as_runner() {
  if [ -z "${RUNNER_AS}" ]; then
    if [ -n "${RUNNER_CA}" ]; then NODE_EXTRA_CA_CERTS="${RUNNER_CA}" "$@"; else "$@"; fi
    return
  fi
  if [ "$(id -u)" -eq 0 ] && have runuser; then
    runuser -u "${RUNNER_AS}" -- env HOME="${RUNNER_HOME}" PATH="$(runner_path)" ${RUNNER_CA:+NODE_EXTRA_CA_CERTS="${RUNNER_CA}"} sh -c 'cd "${HOME}" 2>/dev/null || cd /; exec "$@"' guildwise "$@"
  elif [ "${AUTHORIZED}" = 1 ]; then
    sudo -n -u "${RUNNER_AS}" -H env HOME="${RUNNER_HOME}" PATH="$(runner_path)" ${RUNNER_CA:+NODE_EXTRA_CA_CERTS="${RUNNER_CA}"} sh -c 'cd "${HOME}" 2>/dev/null || cd /; exec "$@"' guildwise "$@"
  else
    sudo -u "${RUNNER_AS}" -H env HOME="${RUNNER_HOME}" PATH="$(runner_path)" ${RUNNER_CA:+NODE_EXTRA_CA_CERTS="${RUNNER_CA}"} sh -c 'cd "${HOME}" 2>/dev/null || cd /; exec "$@"' guildwise "$@"
  fi
}

# write_as_runner <file>: standard input into that file, owned by the runner's account.
# shellcheck disable=SC2016
write_as_runner() { as_runner sh -c 'cat >"$1.tmp" && mv -f "$1.tmp" "$1"' guildwise "$1"; }

# ---- the runner release ------------------------------------------------------------------------------------------------
sha256_of() {
  if have sha256sum; then sha256sum "$1" | awk '{print $1}'
  elif have shasum; then shasum -a 256 "$1" | awk '{print $1}'
  else return 1; fi
}

# verify_minisig <public key line> <file> <signature file>: checks a minisign signature (Ed25519, plain or pre-hashed with
# BLAKE2b) and its signed trusted comment, with Node's own crypto. Prints the trusted comment.
verify_minisig() {
  have node || { printf 'node is needed to check the signature\n' >&2; return 2; }
  GW_PUB="$1" GW_FILE="$2" GW_SIG="$3" node -e '
const fs = require("fs"), crypto = require("crypto");
const fail = (m) => { process.stderr.write(m + "\n"); process.exit(1); };
const pk = Buffer.from(String(process.env.GW_PUB).trim(), "base64");
if (pk.length !== 42 || pk[0] !== 0x45 || pk[1] !== 0x64) fail("the release key is not a minisign public key");
const lines = fs.readFileSync(process.env.GW_SIG, "utf8").split(/\r?\n/);
if (!/^untrusted comment:/.test(lines[0] || "") || !/^trusted comment: /.test(lines[2] || "")) fail("not a minisign signature file");
const sig = Buffer.from(lines[1] || "", "base64");
if (sig.length !== 74) fail("not a minisign signature");
const alg = sig.subarray(0, 2).toString("latin1");
if (alg !== "Ed" && alg !== "ED") fail("unknown signature algorithm");
if (!sig.subarray(2, 10).equals(pk.subarray(2, 10))) fail("signed by another key than the one this server trusts");
const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pk.subarray(10)]), format: "der", type: "spki" });
let msg = fs.readFileSync(process.env.GW_FILE);
if (alg === "ED") msg = crypto.createHash("blake2b512").update(msg).digest();
if (!crypto.verify(null, msg, key, sig.subarray(10))) fail("the signature does not match the file");
const comment = lines[2].slice("trusted comment: ".length);
const global = Buffer.from(lines[3] || "", "base64");
if (global.length !== 64 || !crypto.verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment, "utf8")]), key, global)) fail("the trusted comment was changed");
process.stdout.write(comment + "\n");'
}

# manifest_get <manifest.json> <version|floor|sha256|file|node:<platform>|docker:<linux-x64|linux-arm64>:<docker|extras|compose>>:
# one checked value (fails on anything else).
manifest_get() {
  have node || return 2
  GW_FILE="$1" GW_FIELD="$2" node -e '
const fs = require("fs");
let m;
try { m = JSON.parse(fs.readFileSync(process.env.GW_FILE, "utf8")); } catch (e) { process.exit(1); }
const f = process.env.GW_FIELD, sha = /^[0-9a-f]{64}$/, ver = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
const ok = (v, re) => typeof v === "string" && re.test(v);
let out = null;
if (f === "version" || f === "floor") out = ok(m[f], ver) ? m[f] : null;
else if (f === "sha256") out = ok(m.sha256, sha) ? m.sha256 : null;
else if (f === "file") out = ok(m.file, /^aom-runner-[0-9A-Za-z.+-]+\.tgz$/) ? m.file : null;
else if (f.startsWith("node:")) {
  const r = (m.nodeRuntime || {})[f.slice(5)];
  out = r && ok(r.url, /^https:\/\/[^\s"]+$/) && ok(r.sha256, sha) ? r.url + " " + r.sha256 : null;
} else if (/^docker:linux-(x64|arm64):(docker|extras|compose)$/.test(f)) {
  const [, plat, part] = f.split(":");
  const r = ((m.dockerRootless || {})[plat] || {})[part];
  out = r && ok(r.url, /^https:\/\/[^\s"]+$/) && ok(r.sha256, sha) ? r.url + " " + r.sha256 : null;
}
if (!out) process.exit(1);
process.stdout.write(out + "\n");'
}

# The version of the runner installed in RUNNER_ROOT (empty: none), from the folder `current` points at
# (<root>/<version>/aom-runner). The installed runner is never executed for this: an old one may not be trusted (R21).
existing_runner_version() {
  local target v
  target="$(as_runner readlink "${RUNNER_ROOT}/current" 2>/dev/null)" || return 0
  v="$(basename "$(dirname "${target}")")"
  [[ "${v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] && printf '%s' "${v}"
  return 0
}

# 0 when version $1 is newer than version $2 (plain dotted numbers, optional suffix after a dash).
version_newer() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]
}

# The layout the runner updates itself in (docs/RUNNER.md "Updates"), the same for a fresh install and for an upgrade of a
# 0.1.0 install (which already has <root>/<version>/aom-runner and <root>/current):
#   <root>/<version>/aom-runner   one unpacked release each
#   <root>/current  -> <version>/aom-runner   what the service starts
#   <root>/previous -> <version>/aom-runner   what an automatic rollback goes back to
#   <root>/manifest.json(.minisig)            the verified release manifest and its signature (the signed-release proof)
# switch_current <new package dir>: points `current` at it, remembers the old one as `previous`, clears the self-update
# markers (this is a deliberate install, so an earlier rolled-back version may be tried again) and removes every other
# unpacked version and half-finished download.
switch_current() {
  local new="$1" old=""
  [ -L "${RUNNER_ROOT}/current" ] && old="$(readlink "${RUNNER_ROOT}/current" 2>/dev/null || true)"
  if [ -n "${old}" ] && [ "${old}" != "${new}" ] && [ -d "${old}" ]; then
    ln -sfn "${old}" "${RUNNER_ROOT}/previous"
  fi
  ln -sfn "${new}" "${RUNNER_ROOT}/current"
  rm -f "${RUNNER_ROOT}/update-pending" "${RUNNER_ROOT}/update-failed"
  rm -rf "${RUNNER_ROOT}"/.update-* 2>/dev/null || true
  local keep_prev="" d
  [ -L "${RUNNER_ROOT}/previous" ] && keep_prev="$(readlink "${RUNNER_ROOT}/previous" 2>/dev/null || true)"
  for d in "${RUNNER_ROOT}"/*/aom-runner; do
    [ -d "${d}" ] || continue
    [ "${d}" = "${new}" ] && continue
    [ "${d}" = "${keep_prev}" ] && continue
    rm -rf "$(dirname "${d}")"
  done
}

# Tells the runner how it is kept running, so a self-update knows how to restart it (systemd | launchd | background; the
# dedicated user's system service and LaunchDaemon restart the same way as the user ones, so they are systemd and launchd).
record_service_mode() {
  printf '%s\n' "$1" | write_as_runner "${RUNNER_ROOT}/service-mode" 2>/dev/null || true
}

# ---- an older runner (R21) -------------------------------------------------------------------------------------------
# Where runners before 1.10.0 (and 1.10.0 runners installed for your own user) keep their files.
legacy_paths() {
  local p
  for p in "${H_RUNNER_ROOT}" "${H_DATA_DIR}" "${HOME}/.config/aom-runner" "${H_BIN_DIR}/guildwise-runner" \
    "${H_BIN_DIR}/aom-runner" "${H_BIN_DIR}/aom" "${HOME}/.config/systemd/user/aom-runner.service" \
    "${HOME}/Library/LaunchAgents/com.guildwisehq.runner.plist"; do
    if [ "${p}" = "${H_DATA_DIR}" ] && [ "${p}" != "${HOME}/.aom-runner" ]; then
      # A custom AOM_RUNNER_HOME is only taken when it looks like runner data and does not hold your home folder.
      case "${HOME}/" in "${p%/}/"*) continue ;; esac
      if [ -e "${p}/config.json" ] || [ -d "${p}/pairings" ]; then printf '%s\n' "${p}"; fi
      continue
    fi
    if [ "${p}" = "${H_BIN_DIR}/aom" ]; then
      # ~/.local/bin/aom is only ours when it points into the runner.
      if [ -L "${p}" ]; then case "$(readlink "${p}")" in *guildwise/runner/*) printf '%s\n' "${p}" ;; esac; fi
      continue
    fi
    if [ -e "${p}" ] || [ -L "${p}" ]; then printf '%s\n' "${p}"; fi
  done
}

# The process ids of an old runner of this user that is still running (one per line).
legacy_pids() {
  have pgrep || return 0
  { pgrep -u "$(id -u)" -f "${H_RUNNER_ROOT}/" 2>/dev/null; pgrep -u "$(id -u)" -f 'aom-runner start' 2>/dev/null; } | grep -vx "$$" | sort -u
}

# 0 when the runner installed for your user is one this installer verified: 1.10.0 or newer, with a kept manifest and
# signature that verify with this server's key and match the installed version and tarball.
existing_install_trusted() {
  local root="${H_RUNNER_ROOT}" v mv msha
  [ -n "${RELEASE_PUBKEY}" ] || return 1
  [ -x "${root}/current/aom-runner" ] && [ -s "${root}/manifest.json" ] && [ -s "${root}/manifest.json.minisig" ] || return 1
  verify_minisig "${RELEASE_PUBKEY}" "${root}/manifest.json" "${root}/manifest.json.minisig" >/dev/null 2>&1 || return 1
  v="$(RUNNER_ROOT="${root}" existing_runner_version)"
  mv="$(manifest_get "${root}/manifest.json" version)" || return 1
  msha="$(manifest_get "${root}/manifest.json" sha256)" || return 1
  [ -n "${v}" ] && [ "${v}" = "${mv}" ] || return 1
  [ "$(cat "${root}/${v}/.sha256" 2>/dev/null)" = "${msha}" ] || return 1
  ! version_newer "${SIGNED_RUNNER_FLOOR}" "${v}"
}

no_legacy_pids() { [ -z "$(legacy_pids)" ]; }

# Stops the old runner (service first, then any process left). The installer never goes on while one still runs.
stop_legacy_runner() {
  stop_legacy_services
  local pids
  pids="$(legacy_pids)"
  [ -n "${pids}" ] || return 0
  note "Stopping the old Guildwise app (process $(printf '%s' "${pids}" | tr '\n' ' ')) ..."
  # shellcheck disable=SC2086 # one process id per word
  kill ${pids} 2>/dev/null || true
  # The install cannot go on while the old runner runs: no skip key, and the check below stops the install if it still runs.
  wait_required "the old Guildwise app to stop" 10 no_legacy_pids && return 0
  pids="$(legacy_pids)"
  [ -n "${pids}" ] || return 0
  # shellcheck disable=SC2086
  kill -9 ${pids} 2>/dev/null || true
  sleep 1
  pids="$(legacy_pids)"
  [ -z "${pids}" ] || die "The old Guildwise app is still running (process $(printf '%s' "${pids}" | tr '\n' ' ')) after 10 seconds; setup cannot go on while it runs." "Stop the old Guildwise app yourself (or restart the computer), then run the command again."
}

# write_quarantine_manifest <out file> <paths...>: every file and link with its size and sha256.
write_quarantine_manifest() {
  local out="$1" p f
  shift
  {
    printf '# Old files of the Guildwise app, quarantined %s by the %s setup from %s.\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${APP_NAME}" "${SERVER_URL}"
    printf '# Nothing in old-runner.tgz was read or reused. Columns: type, size in bytes, sha256, path.\n'
    for p in "$@"; do
      find "${p}" \( -type f -o -type l \) -print 2>/dev/null | while IFS= read -r f; do
        if [ -L "${f}" ]; then printf 'link\t-\t-\t%s -> %s\n' "${f}" "$(readlink "${f}")"
        else printf 'file\t%s\t%s\t%s\n' "$(wc -c <"${f}" 2>/dev/null | tr -d ' ')" "$(sha256_of "${f}" 2>/dev/null || echo '?')" "${f}"; fi
      done
    done
  } >"${out}"
}

# quarantine_paths <quarantine|remove> <paths...>: one tar under ~/.guildwise-quarantine/<UTC time>/ (folder 700, files
# 600, execute bits stripped) with a MANIFEST.txt, then the originals are removed. "remove" deletes them without a copy.
quarantine_paths() {
  local mode="$1" p
  shift
  for p in "$@"; do
    case "${p}" in ""|/|"${HOME}"|"${HOME}/") die "Refusing to move ${p:-an empty path} away as an old Guildwise app folder." "Check AOM_RUNNER_HOME, then run the command again." ;; esac
  done
  if [ "${mode}" = remove ]; then
    rm -rf -- "$@" || die "Could not remove the old Guildwise app files." "Remove them yourself: $*"
    good "Removed the old Guildwise app: $*"
    return
  fi
  local base="${HOME}/.guildwise-quarantine" dir rel=() tar_mode=()
  dir="${base}/$(date -u +%Y%m%dT%H%M%SZ)"
  (umask 077 && mkdir -p "${dir}") || die "Could not create ${dir}." "Free some disk space, then run the command again."
  chmod 700 "${base}" "${dir}"
  (umask 077 && write_quarantine_manifest "${dir}/MANIFEST.txt" "$@")
  for p in "$@"; do rel+=("${p#/}"); done
  # GNU tar strips the execute bits and the group/other bits inside the archive (bsdtar on macOS cannot; the archive and
  # its folder are still readable only by you).
  if tar --version 2>/dev/null | grep -q 'GNU tar'; then tar_mode=(--mode='a-x,go-rwx'); fi
  (umask 077 && tar -C / -czf "${dir}/old-runner.tgz" ${tar_mode[@]+"${tar_mode[@]}"} -- "${rel[@]}") ||
    die "Could not pack the old Guildwise app into ${dir}." "Nothing was removed. Free some disk space, then run the command again."
  chmod 600 "${dir}/old-runner.tgz" "${dir}/MANIFEST.txt"
  rm -rf -- "$@" || die "The old Guildwise app was packed into ${dir}, but the originals could not be removed." "Remove them yourself: $*"
  QUARANTINE_DIR="${dir}"
  good "The old Guildwise app was moved to ${dir} (old-runner.tgz and MANIFEST.txt, readable only by you)"
  note "Nothing from it is read or reused: no token, key, sealed sudo password, policy or clone. Delete the folder after you have looked at it."
}

# "Looking for an older runner": keeps it where the server does not require signed runners (the self-hosted default) and
# the user did not ask otherwise; stops and quarantines it where it is not a runner this installer verified and the server
# requires signed runners, or when --legacy quarantine|remove asks for it. Sets LEGACY_RESULT: none|kept|quarantined|removed.
handle_legacy() {
  local found=() p pids v what mode="${OPT_LEGACY}"
  while IFS= read -r p; do [ -n "${p}" ] && found+=("${p}"); done < <(legacy_paths)
  pids="$(legacy_pids)"
  if [ "${#found[@]}" -eq 0 ] && [ -z "${pids}" ]; then
    LEGACY_RESULT=none
    step_ok "No older Guildwise app on this computer"
    return
  fi
  v="$(existing_runner_version)"
  what="Guildwise app files"; [ -n "${v}" ] && what="Guildwise app ${v}"
  if [ -z "${mode}" ]; then
    if [ "${REQUIRE_SIGNED_RUNNERS}" != 1 ]; then
      LEGACY_RESULT=kept
      step_ok "Found an existing ${what}: keeping it and its settings (to replace it instead, run the setup command with --legacy quarantine)"
      return
    fi
    if existing_install_trusted; then
      LEGACY_RESULT=kept
      step_ok "Found the signed Guildwise app ${v} that this setup installed: keeping it (upgrading it if this server offers a newer one)"
      return
    fi
    mode=quarantine
    note "This server accepts only signed releases of the Guildwise app (${SIGNED_RUNNER_FLOOR} or newer, installed by this setup). The ${what} found here cannot be trusted, so it is stopped and replaced; nothing from it is reused."
  else
    note "You asked to ${mode} the ${what} found here."
  fi
  stop_legacy_runner
  [ "${#found[@]}" -gt 0 ] && quarantine_paths "${mode}" "${found[@]}"
  if [ "${mode}" = remove ]; then LEGACY_RESULT=removed; else LEGACY_RESULT=quarantined; fi
  warn "If sudo was granted to the old Guildwise app, change this user's password now: its sealed sudo password may be known."
  step_ok "The old Guildwise app is stopped and ${LEGACY_RESULT}"
}

# ---- the runner's account (R20) ------------------------------------------------------------------------------------------
root_equivalent_user() {
  { have sudo && sudo -n true 2>/dev/null; } || id -nG 2>/dev/null | tr ' ' '\n' | grep -qx docker
}

# Picks dedicated or current, without asking: --runner-user decides; otherwise a runner kept for your user stays yours (an
# upgrade changes nothing), and a new install gets the dedicated user. Inside the dedicated WSL distro (root) it is always
# the dedicated user.
choose_runner_user() {
  local mode="${OPT_RUNNER_USER}" kept_mine=0
  [ "${LEGACY_RESULT}" = kept ] && [ -n "$(existing_runner_version)" ] && kept_mine=1
  if [ "$(id -u)" -eq 0 ]; then
    [ "${mode}" = current ] && die "The Guildwise app cannot run as root." "Run the setup command as your normal user, or use --runner-user dedicated."
    mode=dedicated
  elif [ -z "${mode}" ]; then
    if [ "${kept_mine}" = 1 ]; then mode=current; else mode=dedicated; fi
  fi
  if [ "${mode}" = dedicated ] && [ "${kept_mine}" = 1 ]; then
    die "The Guildwise app is already installed for your own user (${H_RUNNER_ROOT})." "Keep it: run the setup command with --runner-user current. Move it into a private space: sudo ${ADMIN_HINT} migrate-user. Replace it: run the setup command with --legacy quarantine."
  fi
  if [ "${mode}" = dedicated ]; then
    dedicated_supported
    note "The Guildwise app gets a private space: its own user account ${DEDICATED_USER}, with no sudo, not in the docker group, and its own clones of your repositories. Your folders stay yours; its work reaches you through git."
  else
    note "The Guildwise app runs as you ($(id -un)). To give it a private space instead: sudo ${ADMIN} migrate-user (after this install)."
    if root_equivalent_user; then
      warn "Your user can become root without a password (sudo without a password, or the docker group). A Guildwise app of version 1.10.0 or newer refuses to start as such a user unless you accept it in the Guildwise app setup; the safer choice is --runner-user dedicated."
    fi
  fi
  RUNNER_MODE="${mode}"
}

node_platform() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) echo linux-x64 ;;
    Linux-aarch64|Linux-arm64) echo linux-arm64 ;;
    Darwin-x86_64) echo darwin-x64 ;;
    Darwin-arm64) echo darwin-arm64 ;;
    *) return 1 ;;
  esac
}

# Copies the root-owned tools from the verified release into /usr/local/lib/guildwise (root:root, 0755): guildwise-admin
# and the pinned Node build it runs on (URL and sha256 from the signed manifest) [rv7-12]. Only from a
# signed release, or from an unsigned one when this server was allowed with --allow-unsigned-from (test machines).
install_admin_tools() {
  [ "${ADMIN_TOOLS_READY}" = 1 ] && return 0
  if [ "${STAGE_SIGNED}" != 1 ] && [ "${OPT_ALLOW_UNSIGNED_FROM}" != "${SERVER_URL}" ]; then
    die "The root-owned tool guildwise-admin is installed only from a signed release of the Guildwise app, and this server's release is not signed." "Use --runner-user current, or on a test machine allow this server with --allow-unsigned-from ${SERVER_URL}."
  fi
  as_root true || die "Administrator rights (sudo) are needed to install the root-owned tools in ${ADMIN_DIR}." "Ask an administrator, or use --runner-user current."
  local plat entry url sha f t ext src
  plat="$(node_platform)" || die "There is no Node runtime for $(uname -s) $(uname -m)." "Use --runner-user current."
  entry="$(manifest_get "${STAGE_MANIFEST}" "node:${plat}")" ||
    die "The Guildwise app release lists no Node runtime for ${plat}." "Ask your administrator to publish a release with one, or use --runner-user current."
  url="${entry% *}"; sha="${entry##* }"
  if [ "$(cat "${ADMIN_DIR}/node/.sha256" 2>/dev/null)" != "${sha}" ]; then
    f="${STAGE_DIR}/node-runtime"
    note "Downloading the Node runtime for the root-owned tools ..."
    curl -fsSL --retry 3 -o "${f}" "${url}" || die "Could not download the Node runtime (${url})." "Check this computer can reach it, then run the command again."
    [ "$(sha256_of "${f}")" = "${sha}" ] || die "The Node runtime did not match its checksum in the signed release manifest." "Try again; if it repeats, contact us."
    # an instance's folder sits in the top-level one, which must be root-owned 0755 as well
    { { [ -z "${OPT_INSTANCE}" ] || { as_root mkdir -p "${ADMIN_DIR%/*}" && as_root chown 0:0 "${ADMIN_DIR%/*}" && as_root chmod 755 "${ADMIN_DIR%/*}"; }; } &&
      as_root mkdir -p "${ADMIN_DIR}" && as_root chown 0:0 "${ADMIN_DIR}" && as_root chmod 755 "${ADMIN_DIR}" &&
      as_root rm -rf "${ADMIN_DIR}/node.new" && as_root mkdir "${ADMIN_DIR}/node.new" &&
      as_root tar -xf "${f}" -C "${ADMIN_DIR}/node.new" --strip-components=1 --no-same-owner &&
      as_root chown -R 0:0 "${ADMIN_DIR}/node.new" && as_root chmod -R go-w "${ADMIN_DIR}/node.new" &&
      printf '%s\n' "${sha}" | as_root tee "${ADMIN_DIR}/node.new/.sha256" >/dev/null &&
      as_root rm -rf "${ADMIN_DIR}/node.old" &&
      { ! as_root test -d "${ADMIN_DIR}/node" || as_root mv "${ADMIN_DIR}/node" "${ADMIN_DIR}/node.old"; } &&
      as_root mv "${ADMIN_DIR}/node.new" "${ADMIN_DIR}/node" && as_root rm -rf "${ADMIN_DIR}/node.old"; } ||
      die "Could not install the Node runtime into ${ADMIN_DIR}/node." "Run the command again."
  fi
  t=guildwise-admin
  {
    src=""
    for ext in mjs cjs js sh; do
      if [ -f "${STAGE_PKG}/aom-runner/admin/${t}.${ext}" ]; then src="${STAGE_PKG}/aom-runner/admin/${t}.${ext}"; break; fi
    done
    [ -n "${src}" ] || die "The Guildwise app release has no ${t}." "Ask your administrator to publish a complete ${SIGNED_RUNNER_FLOOR} (or newer) release."

    if [ -n "${OPT_INSTANCE}" ]; then
      # An instance's copy runs under its own Node: only the interpreter line changes (from the top-level Node).
      [ "$(head -n 1 "${src}")" = "#!/usr/local/lib/guildwise/node/bin/node" ] ||
        die "The ${t} of the Guildwise app release does not start with the bundled Node line." "Ask your administrator to publish a complete release."
      { printf '#!%s/node/bin/node\n' "${ADMIN_DIR}"; tail -n +2 "${src}"; } >"${STAGE_DIR}/${t}.instance" ||
        die "Could not prepare ${t} for instance ${OPT_INSTANCE}." "Run the command again."
      src="${STAGE_DIR}/${t}.instance"
    fi
    as_root install -o 0 -g 0 -m 0755 "${src}" "${ADMIN_DIR}/${t}" || die "Could not install ${ADMIN_DIR}/${t}." "Run the command again."
  }
  ADMIN_TOOLS_READY=1
  good "Root-owned tools installed in ${ADMIN_DIR} (guildwise-admin and its Node), from the verified release"
}

# The "Runner user" step: in dedicated mode guildwise-admin creates the user with its home and workspace (its service is
# written later, by `guildwise-admin service install`, once the runner is in place).
setup_runner_user() {
  if [ "${RUNNER_MODE}" = current ]; then
    step_ok "The Guildwise app runs as you ($(id -un))"
    return
  fi
  install_admin_tools
  local home
  run_admin user create || die "guildwise-admin could not set up the ${DEDICATED_USER} user." "Run: sudo ${ADMIN_HINT} user create   to see why, then run the command again."
  home="$(user_home "${DEDICATED_USER}")"
  case "${home}" in ""|/) die "The ${DEDICATED_USER} user has no home folder." "Run: sudo ${ADMIN_HINT} user create" ;; esac
  RUNNER_AS="${DEDICATED_USER}"
  RUNNER_NAME="${DEDICATED_USER}"
  RUNNER_HOME="${home}"
  RUNNER_ROOT="${home}/.local/share/guildwise/runner"
  BIN_DIR="${home}/.local/bin"
  DATA_DIR="${home}/.aom-runner"
  step_ok "The private space is ready (user ${DEDICATED_USER}, home ${home})"
}

# ---- download and verify (R18-U, R21): the 1.10.0 release paths, signature before anything is unpacked ------------------
STAGE_DIR=""
STAGE_PKG=""
STAGE_TGZ=""
STAGE_MANIFEST=""
STAGE_SIG=""
STAGE_VERSION=""
STAGE_SHA=""
STAGE_SIGNED=0

release_url() { printf '%s/api/runner/releases/%s' "${SERVER_URL}" "$1"; }

# curl to this server: with --ca-file its private certificate authority is trusted (TLS verification stays on).
server_curl() {
  if [ -n "${OPT_CA_FILE:-}" ]; then curl --cacert "${OPT_CA_FILE}" "$@"; else curl "$@"; fi
}

# What a curl exit code means for a download from this server (22 is an HTTP error answer, e.g. 404: the file is not there).
curl_reason() {
  case "$1" in
    6) printf 'the server name does not resolve' ;;
    7) printf 'the server cannot be reached' ;;
    28) printf 'the connection timed out' ;;
    35) printf 'the TLS handshake failed' ;;
    51|58|59|60|77|83|90|91) printf 'the server certificate is not trusted (a private certificate authority? pass --ca-file <pem file>)' ;;
    *) printf 'curl exit %s' "$1" ;;
  esac
}

# Fetches manifest.json and manifest.json.minisig, verifies the signature with this server's release key, then downloads
# the tarball, checks its sha256 against the manifest and unpacks it into a private staging folder. A server that requires
# signed runners gets a signed release or nothing. With "Only signed runners" off an unsigned release is accepted (checked
# by its sha256 from the manifest). Only the 1.10.0 paths (/api/runner/releases/...) are used, never the old download
# path, which answers 410 where signed runners are required.
stage_runner_release() {
  STAGE_DIR="$(mktemp -d)"
  STAGE_MANIFEST="${STAGE_DIR}/manifest.json"
  STAGE_SIG="${STAGE_DIR}/manifest.json.minisig"
  local m="${STAGE_MANIFEST}" s="${STAGE_SIG}" tgz_url file tc got
  if [ -n "${OPT_FROM_FILE}" ]; then
    note "Using the release files in ${OPT_FROM_FILE} (offline install)."
    cp "${OPT_FROM_FILE}/manifest.json" "${m}" || die "Could not read ${OPT_FROM_FILE}/manifest.json."
    [ -f "${OPT_FROM_FILE}/manifest.json.minisig" ] && { cp "${OPT_FROM_FILE}/manifest.json.minisig" "${s}" || die "Could not read the signature in ${OPT_FROM_FILE}."; }
  else
    note "Fetching the Guildwise app release manifest from ${SERVER_URL} ..."
    local rc=0
    server_curl -fsSL --retry 3 -o "${m}" "$(release_url manifest.json)" || rc=$?
    if [ "${rc}" != 0 ]; then
      rm -f "${m}"
      # only an HTTP error answer means the server has no manifest; anything else is a connection or certificate problem
      [ "${rc}" = 22 ] ||
        die "Could not fetch the Guildwise app release manifest from ${SERVER_URL}: $(curl_reason "${rc}")." "Check that this computer can reach ${SERVER_URL} (and pass --ca-file for a private certificate authority), then run the command again."
      if [ "${REQUIRE_SIGNED_RUNNERS}" = 1 ]; then
        die "This server requires signed releases of the Guildwise app but offers no release manifest." "Ask your administrator to publish a signed release of the Guildwise app, then create a new install command."
      fi
      die "This ${APP_NAME} server offers no ${SIGNED_RUNNER_FLOOR} release of the Guildwise app (no release manifest)." "Ask your administrator to publish the Guildwise app release, then create a new install command."
    elif ! server_curl -fsSL --retry 3 -o "${s}" "$(release_url manifest.json.minisig)"; then
      rm -f "${s}"
    fi
  fi
  if [ -s "${s}" ] && [ -z "${RELEASE_PUBKEY}" ]; then
    [ "${REQUIRE_SIGNED_RUNNERS}" = 1 ] && die "This server requires signed releases of the Guildwise app but names no key to check them with." "Ask your administrator to set the release key of the Guildwise app, then create a new install command."
    warn "The Guildwise app release is signed, but this server names no key to check the signature with; it is checked by its checksum only."
    rm -f "${s}"
  fi
  if [ -s "${s}" ]; then
    tc="$(verify_minisig "${RELEASE_PUBKEY}" "${m}" "${s}" 2>"${STAGE_DIR}/verify.err")" ||
      die "The signature of the Guildwise app release did not verify: $(head -n1 "${STAGE_DIR}/verify.err")." "Do not install it. Tell your administrator: the release may have been changed."
    STAGE_SIGNED=1
    good "Release signature verified (\"${tc}\")"
  elif [ "${REQUIRE_SIGNED_RUNNERS}" = 1 ]; then
    die "This server requires signed releases of the Guildwise app, but its release is not signed." "Ask your administrator to sign the Guildwise app release, then create a new install command."
  else
    warn "This server's release of the Guildwise app is not signed. That is accepted because this server does not require signed releases; the download is checked by its checksum only."
  fi
  STAGE_VERSION="$(manifest_get "${m}" version)" || die "The Guildwise app release manifest is not valid (no version)." "Tell your administrator."
  STAGE_SHA="$(manifest_get "${m}" sha256)" || die "The Guildwise app release manifest is not valid (no sha256)." "Tell your administrator."
  file="$(manifest_get "${m}" file)" || die "The Guildwise app release manifest is not valid (no file)." "Tell your administrator."
  [ "${file}" = "aom-runner-${STAGE_VERSION}.tgz" ] || die "The Guildwise app release manifest names an unexpected file (${file})." "Tell your administrator."
  if [ -n "${RELEASE_VERSION}" ] && [ "${RELEASE_VERSION}" != "${STAGE_VERSION}" ]; then
    note "This server now offers Guildwise app ${STAGE_VERSION} (the command was made for ${RELEASE_VERSION})."
  fi
  tgz_url="$(release_url "${file}")"
  STAGE_TGZ="${STAGE_DIR}/${file}"
  if [ -n "${OPT_FROM_FILE}" ]; then
    cp "${OPT_FROM_FILE}/${file}" "${STAGE_TGZ}" || die "${OPT_FROM_FILE} has no ${file}." "Put the release .tgz next to manifest.json, then run the command again."
  else
    note "Downloading Guildwise app ${STAGE_VERSION} from ${SERVER_URL} ..."
    server_curl -fsSL --retry 3 -o "${STAGE_TGZ}" "${tgz_url}" ||
      die "Could not download the Guildwise app from ${SERVER_URL}." "Check that this computer can reach ${SERVER_URL} in a browser, then run the command again."
  fi
  got="$(sha256_of "${STAGE_TGZ}")" || die "No sha256sum or shasum found to check the download." "Install coreutils, then run the command again."
  [ "${got}" = "${STAGE_SHA}" ] ||
    die "The downloaded Guildwise app did not match its checksum (expected ${STAGE_SHA:0:12}..., got ${got:0:12}...)." "The download was damaged or changed on the way. Try again; if it repeats, contact us."
  good "Checksum verified (${STAGE_SHA:0:12}...)"
  STAGE_PKG="${STAGE_DIR}/pkg"
  mkdir -p "${STAGE_PKG}"
  tar -xzf "${STAGE_TGZ}" -C "${STAGE_PKG}" || die "The Guildwise app archive could not be unpacked." "Run the command again."
  if [ "${STAGE_SIGNED}" = 1 ]; then step_ok "Guildwise app ${STAGE_VERSION} downloaded and verified (signature and checksum)"
  else step_ok "Guildwise app ${STAGE_VERSION} downloaded (checksum verified)"; fi
}

link_runner_commands() {
  as_runner mkdir -p "${BIN_DIR}"
  as_runner ln -sfn "${RUNNER_ROOT}/current/aom-runner" "${BIN_DIR}/aom-runner"
  # `guildwise-runner` is the name people type; `aom-runner` stays as an alias (the launcher resolves symlinks)
  as_runner ln -sfn "${RUNNER_ROOT}/current/aom-runner" "${BIN_DIR}/guildwise-runner"
  as_runner ln -sfn "${RUNNER_ROOT}/current/dist/aom.mjs" "${BIN_DIR}/aom" 2>/dev/null || true
}

# The root-owned /usr/local/bin/<runner user> command (guildwise-admin command install): one short command per runner that
# runs it as its own user. Placed on every run (install, repair, update), so an existing installation gets it too. Never
# fatal: without it the texts show the full form. Not for your own user (its ~/.local/bin is on your PATH) or inside WSL.
install_short_command() {
  [ -n "${RUNNER_AS}" ] || return 0
  [ "${IN_WSL:-0}" = 1 ] && return 0
  local rc=0
  run_admin command install >/dev/null 2>&1 || rc=$?
  case "${rc}" in
    0) SHORT_COMMAND="${RUNNER_NAME}"; good "Command ${SHORT_COMMAND} runs the Guildwise app as ${RUNNER_NAME} (in /usr/local/bin, owned by root)" ;;
    3) warn "/usr/local/bin/${RUNNER_NAME} is not a Guildwise command and was left as it is; use: sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner <command>" ;;
    *) warn "Could not place the command /usr/local/bin/${RUNNER_NAME} (run: sudo ${ADMIN_HINT} command install   to see why); use: sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner <command>" ;;
  esac
  return 0
}

# The command a person types for this runner: the short one once install_short_command placed it, else the full form
# (sudo's secure_path never finds a bare guildwise-runner, so the path is absolute).
runner_cmd() {
  if [ -n "${SHORT_COMMAND}" ]; then printf '%s' "${SHORT_COMMAND}"
  elif [ -n "${RUNNER_AS}" ]; then printf 'sudo -u %s -H %s/guildwise-runner' "${RUNNER_NAME}" "${BIN_DIR}"
  else printf '%s/guildwise-runner' "${BIN_DIR}"; fi
}

# The signed-release proof the runner sends at pairing and in hello: the verified manifest and its signature, kept in the
# runner root. An unsigned release leaves none (an old proof would not match it).
keep_release_proof() {
  if [ "${STAGE_SIGNED}" = 1 ]; then
    if ! { write_as_runner "${RUNNER_ROOT}/manifest.json" <"${STAGE_MANIFEST}" &&
      write_as_runner "${RUNNER_ROOT}/manifest.json.minisig" <"${STAGE_SIG}" &&
      as_runner chmod 644 "${RUNNER_ROOT}/manifest.json" "${RUNNER_ROOT}/manifest.json.minisig"; }; then
      die "Could not keep the release signature in ${RUNNER_ROOT}." "Run the command again."
    fi
  else
    as_runner rm -f "${RUNNER_ROOT}/manifest.json" "${RUNNER_ROOT}/manifest.json.minisig"
  fi
}

# "Installing the runner": unpacks the verified release into the runner's own root (a kept runner is upgraded in place).
place_runner_release() {
  local before target
  before="$(existing_runner_version)"
  if [ -n "${before}" ]; then
    note "Guildwise app ${before} is already installed here: keeping it and its settings (upgrading only if this server offers a newer one)."
    report "Guildwise app" info "existing Guildwise app ${before}"
    if version_newer "${before}" "${STAGE_VERSION}"; then
      step_ok "The installed Guildwise app ${before} is newer than this server's ${STAGE_VERSION}: kept as it is"
      install_runner_ca
      repair_runner_tree
      link_runner_commands
      return
    fi
  fi
  target="${RUNNER_ROOT}/${STAGE_VERSION}"
  if as_runner test -x "${target}/aom-runner/aom-runner" && [ "$(as_runner cat "${target}/.sha256" 2>/dev/null)" = "${STAGE_SHA}" ]; then
    step_ok "Guildwise app ${STAGE_VERSION} is already installed here and unchanged"
  else
    as_runner rm -rf "${target}"
    as_runner mkdir -p "${target}" || die "Could not create ${target}." "Run the command again."
    as_runner tar -xzf - -C "${target}" <"${STAGE_TGZ}" || die "The Guildwise app archive could not be unpacked." "Run the command again."
    printf '%s' "${STAGE_SHA}" | write_as_runner "${target}/.sha256"
    if [ -n "${before}" ] && [ "${before}" != "${STAGE_VERSION}" ]; then step_ok "Guildwise app upgraded from ${before} to ${STAGE_VERSION}"
    else step_ok "Guildwise app ${STAGE_VERSION} installed"; fi
  fi
  keep_release_proof
  install_runner_ca
  repair_runner_tree
  as_runner env RUNNER_ROOT="${RUNNER_ROOT}" bash -c "$(declare -f switch_current); switch_current \"\$1\"" guildwise "${target}/aom-runner" ||
    die "Could not switch to Guildwise app ${STAGE_VERSION}." "Run the command again."
  link_runner_commands
}

runner() { as_runner "${RUNNER_ROOT}/current/aom-runner" "$@"; }

# runner_fresh <args...>: the runner CLI in a fresh login of the runner's account, so a group guildwise-admin just joined
# counts (installer-policy-seal). The dedicated user: as_runner (runuser and sudo -u load its groups anew). Your own
# account ("current"): `sudo -n -u <you>`, passing on the runner's own folders (AOM_RUNNER_HOME, AOM_RUNNER_POLICY_DIR)
# when they are set, so it reads the store setup wrote. Returns 3 when sudo cannot do that (no new login).
runner_fresh() {
  if [ "${RUNNER_MODE}" = dedicated ] || [ -n "${RUNNER_AS}" ]; then runner "$@"; return; fi
  local me; me="$(id -un)"
  sudo -n -u "${me}" -H true 2>/dev/null || return 3
  sudo -n -u "${me}" -H env HOME="${RUNNER_HOME}" PATH="$(runner_path)" ${RUNNER_CA:+NODE_EXTRA_CA_CERTS="${RUNNER_CA}"} \
    ${AOM_RUNNER_HOME:+AOM_RUNNER_HOME="${AOM_RUNNER_HOME}"} ${AOM_RUNNER_POLICY_DIR:+AOM_RUNNER_POLICY_DIR="${AOM_RUNNER_POLICY_DIR}"} \
    "${RUNNER_ROOT}/current/aom-runner" "$@"
}

# A tree made by an earlier installer under umask 0002 is repaired: no group or other write anywhere in it (UAT R25 F3).
repair_runner_tree() {
  as_runner chmod -R go-w "${RUNNER_ROOT}" ||
    die "Could not remove group and other write access from ${RUNNER_ROOT}." "Run: chmod -R go-w ${RUNNER_ROOT}   then run the command again."
}

# --ca-file: a copy in the runner root, readable by the runner (pairing and the service use it as NODE_EXTRA_CA_CERTS; the
# dedicated user's system service gets a root-owned copy from guildwise-admin). A re-run without the flag keeps a copy
# installed before.
install_runner_ca() {
  local dest="${RUNNER_ROOT}/ca.pem"
  if [ -n "${OPT_CA_FILE}" ]; then
    { write_as_runner "${dest}" <"${OPT_CA_FILE}" && as_runner chmod 644 "${dest}"; } ||
      die "Could not copy ${OPT_CA_FILE} to ${dest}." "Run the command again."
    good "The Guildwise app trusts the certificate authority in ${OPT_CA_FILE} (copied to ${dest})"
  fi
  if as_runner test -f "${dest}"; then RUNNER_CA="${dest}"; fi
}

is_paired() {
  as_runner grep -q '"runnerToken"' "${DATA_DIR}/config.json" 2>/dev/null
}

# The server a config.json is paired with (empty when unreadable).
paired_server() {
  as_runner sed -n 's/.*"serverUrl": *"\([^"]*\)".*/\1/p' "${DATA_DIR}/config.json" 2>/dev/null | head -n1
}

# Pairs this computer's runner with the workstation the one-time code belongs to (UAT 1.10.0 finding 5). A runner that is
# already paired with this server proves its workstation, so a fresh link from the SAME account re-links that same
# workstation: its agents, DevOps engineer, DevOps switches and the local DevOps grant stay. A link from another account
# (or for a workstation that was unlinked) would make a NEW workstation: the installer says what that means and asks;
# --yes never answers that question (only --new-workstation, or a yes typed at the keyboard). Running the same command
# twice is fine: a used code is reported, not treated as an error.
pair_runner() {
  if app_install && [ -z "${PAIRING_CODE}" ]; then note "Skipped: the Guildwise app connects with your code next."; return 0; fi
  local name="${GUILDWISE_NAME:-${DEFAULT_NAME}}"
  [ -n "${name}" ] || name="$(hostname 2>/dev/null || echo 'My computer')"
  local already=0
  if is_paired; then
    already=1
    note "The Guildwise app on this computer is already paired with $(paired_server). A link from the same account keeps it the same computer."
  fi
  local extra=()
  [ "${GUILDWISE_MOCK:-}" = 1 ] && extra+=(--mock)
  [ "${OPT_NEW_WORKSTATION}" = 1 ] && extra+=(--new-workstation)
  # The Windows installer's upgrade from office work only hands over the office runner's workstation (a proof file only
  # this Windows user can read): the runner re-links that same workstation and deletes the file once read.
  if [ -n "${GUILDWISE_PREVIOUS_FILE:-}" ] && [ -f "${GUILDWISE_PREVIOUS_FILE}" ]; then
    extra+=(--previous-file "${GUILDWISE_PREVIOUS_FILE}")
    note "This PC ran office work only: the same computer now does every kind of work."
  fi
  local out
  out="$(runner pair --server "${SERVER_URL}" --code "${PAIRING_CODE}" --name "${name}" ${extra[@]+"${extra[@]}"} 2>&1)"
  local rc=$?
  if [ "${rc}" = 0 ]; then
    case "${out}" in
      *Re-linked*) step_ok "Re-linked the same computer \"${name}\": its agents, DevOps engineer and switches stay"; report "Paired" ok "re-linked ${name}" ;;
      *) step_ok "Paired as \"${name}\""; report "Paired" ok "${name}" ;;
    esac
    return
  fi
  case "${out}" in
    *relink_refused*)
      warn "$(printf '%s\n' "${out}" | sed -n 's/^relink_refused ([a-z_]*): //p' | head -n1)"
      warn "A NEW computer would be created: it gets its own new DevOps engineer with every DevOps switch off, and the DevOps grant on this computer has to be given again. The old computer entry stops working on this computer; when you unlink it on the Computers page, its DevOps engineer is retired."
      # asked even under --yes: only a person at the keyboard (or --new-workstation) may say yes to this
      ask_typed_yes "Create a NEW computer? Type yes to continue, anything else stops:" || die "Stopped: nothing was changed and this stays the same computer." "To keep it, make the link while signed in to the same account. To create a new computer anyway, run the command again with --new-workstation."
      if out="$(runner pair --server "${SERVER_URL}" --code "${PAIRING_CODE}" --name "${name}" ${extra[@]+"${extra[@]}"} --new-workstation 2>&1)"; then
        step_ok "Paired as a new computer \"${name}\""
        report "Paired" ok "new computer ${name}"
        return
      fi ;;
  esac
  case "${out}" in
    *signed_runner_required*)
      die "This server accepts only signed releases of the Guildwise app and refused this one." "Create a new install command with Add a computer (Settings > Computers) and run it; if it repeats, tell your administrator." ;;
    *401*|*invalid*|*expired*)
      if [ "${already}" = 1 ]; then
        # The same command was run again: its single-use code is spent, and the pairing it made is still in place.
        step_ok "The one-time pairing code was already used; keeping the existing pairing"
        report "Pairing" info "code already used; kept existing pairing"
        return
      fi
      die "The one-time pairing code was refused (it is single-use and expires after 30 minutes)." "Go back to Add a computer (Settings > Computers), choose your system again and copy the new command." ;;
    *) die "Pairing failed: ${out}" "Check that this computer can reach ${SERVER_URL}, then run the command again." ;;
  esac
}

# Simple mode (the default) does not ask where your code lives: it is ~/src. Expert mode (turned on in your Settings),
# GUILDWISE_CHOOSE_FOLDERS=1 or the --choose-folders flag lets you pick the folders. The dedicated user works only in its
# own clones under its home [rv6-3]: your folders are never made writable for it.
add_repo_folders() {
  if [ -n "${RUNNER_AS}" ]; then
    local own="${RUNNER_HOME}/src"
    [ -n "${GUILDWISE_REPO_DIRS:-}" ] && warn "GUILDWISE_REPO_DIRS is ignored for the private space: it works only in its own clones (${own})."
    as_runner mkdir -p "${own}"
    if runner repos add "${own}" >/dev/null 2>&1; then good "The Guildwise app clones your repositories into ${own}; you get its work through git (it pushes branches to your remote)"
    else step_warn "Could not register ${own}. Add it later as ${RUNNER_NAME}: $(runner_cmd) repos add ${own}"; fi
    report "Code folders" ok "${own}"
    return
  fi
  local dirs="${GUILDWISE_REPO_DIRS:-}"
  if [ -z "${dirs}" ]; then
    if [ "${CHOOSE_FOLDERS:-0}" = 1 ]; then
      note "The Guildwise app looks for your git projects in these folders. Most people keep them in ~/src."
      dirs="$(ask_text "Folder(s) with your code (separate several with spaces)" "${HOME}/src")"
    else
      dirs="${HOME}/src"
      note "Your projects will live in ${dirs}."
      mkdir -p "${dirs}" 2>/dev/null || true
    fi
  fi
  local d added=0
  for d in ${dirs}; do
    d="${d/#\~/${HOME}}"
    if [ ! -d "${d}" ]; then
      if ask_yn "${d} does not exist yet. Create it?" y GUILDWISE_CREATE_REPO_DIRS; then mkdir -p "${d}"; else warn "Skipped ${d}"; continue; fi
    fi
    runner repos add "${d}" >/dev/null 2>&1 && { good "Watching ${d} for git projects"; added=$((added + 1)); }
  done
  [ "${added}" -gt 0 ] || step_warn "No code folder added yet. Add one later with: $(runner_cmd) repos add ~/src"
  report "Code folders" ok "${dirs}"
}

# Claude Code for the dedicated user, with the root-owned Node (its own copy under its home; yours is not shared).
install_claude_for_runner() {
  if as_runner sh -c 'command -v claude' >/dev/null 2>&1; then step_ok "Claude Code is already installed for ${RUNNER_NAME}"; return; fi
  if [ "${GUILDWISE_SKIP_CLAUDE_INSTALL:-}" = 1 ]; then step_warn "Skipped installing Claude Code (GUILDWISE_SKIP_CLAUDE_INSTALL=1)"; return; fi
  note "Installing Claude Code for ${RUNNER_NAME} ..."
  as_runner npm install -g --prefix "${RUNNER_HOME}/.local" @anthropic-ai/claude-code >/dev/null 2>&1 ||
    die "Could not install Claude Code for ${RUNNER_NAME}." "Run the command again; if it repeats, contact us."
  step_ok "Claude Code installed for ${RUNNER_NAME}"
}

# ---- GitHub's sign-in tool (gh) ----------------------------------------------------------------------------------------
# gh_asset: "<file> <sha256>" of the pinned gh for this computer; fails when there is none.
gh_asset() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) printf '%s %s' "${GH_FILE_LINUX_X64:-}" "${GH_SHA256_LINUX_X64:-}" ;;
    Linux-aarch64 | Linux-arm64) printf '%s %s' "${GH_FILE_LINUX_ARM64:-}" "${GH_SHA256_LINUX_ARM64:-}" ;;
    Darwin-x86_64) printf '%s %s' "${GH_FILE_DARWIN_X64:-}" "${GH_SHA256_DARWIN_X64:-}" ;;
    Darwin-arm64) printf '%s %s' "${GH_FILE_DARWIN_ARM64:-}" "${GH_SHA256_DARWIN_ARM64:-}" ;;
    *) return 1 ;;
  esac
}

# install_gh: the pinned gh into the runner's own folder (<data dir>/tools/gh/<version>), checked against its pinned
# sha256, with its config folder <data dir>/secrets/gh (mode 700). It is never put on PATH and never reads or changes a
# user-wide gh or ~/.config/gh. Fail-soft: a failure is one line and the install goes on (the runner retries it before
# GitHub sign-in).
install_gh() {
  local asset file sum dest
  if ! asset="$(gh_asset)"; then
    step_warn "GitHub's sign-in tool is not available for this computer; you can still connect GitHub with an SSH key"
    return 0
  fi
  file="${asset% *}"
  sum="${asset#* }"
  if [ -z "${GH_VERSION:-}" ] || [ -z "${file}" ] || ! [[ "${sum}" =~ ^[0-9a-f]{64}$ ]]; then
    step_warn "GitHub's sign-in tool is not pinned in this release; ${APP_NAME} installs it when you connect GitHub"
    return 0
  fi
  dest="${DATA_DIR}/tools/gh/${GH_VERSION}"
  if as_runner test -x "${dest}/bin/gh"; then
    step_ok "GitHub's sign-in tool is already installed"
    return 0
  fi
  note "Installing GitHub's sign-in tool (gh ${GH_VERSION}) for ${APP_NAME} only ..."
  # shellcheck disable=SC2016
  if as_runner sh -c '
    set -e
    url=$1; sum=$2; dest=$3; cfg=$4; file=$5
    # The work folder is inside the tool folder, in the data folder of the app: the system temp folder may not allow programs.
    mkdir -p "$(dirname "$dest")"
    tmp=$(mktemp -d "$(dirname "$dest")/.install.XXXXXX")
    trap "rm -rf \"$tmp\"" EXIT
    curl -fsSL --proto "=https" -o "$tmp/$file" "$url"
    if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file" | cut -d" " -f1)
    else got=$(shasum -a 256 "$tmp/$file" | cut -d" " -f1); fi
    [ "$got" = "$sum" ] || exit 3
    mkdir -p "$tmp/x"
    case "$file" in *.zip) unzip -q "$tmp/$file" -d "$tmp/x" ;; *) tar -xzf "$tmp/$file" -C "$tmp/x" ;; esac
    top=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)
    [ -n "$top" ] && [ -x "$top/bin/gh" ] || exit 4
    rm -rf "$dest"
    mv "$top" "$dest"
    mkdir -p "$cfg"
    chmod 700 "$cfg"
  ' guildwise "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${file}" "${sum}" "${dest}" \
    "${DATA_DIR}/secrets/gh" "${file}" >/dev/null 2>&1; then
    step_ok "GitHub's sign-in tool installed (only for ${APP_NAME}, not on PATH)"
  else
    step_warn "Could not install GitHub's sign-in tool now; ${APP_NAME} tries again when you connect GitHub"
  fi
  return 0
}

# ---- Claude sign-in ------------------------------------------------------------------------------------------------------
claude_signed_in() {
  # A dedicated runner user (card 17): its own sign-in, checked as that user (the file's existence only, or the key
  # names in its config.json). The installing account's files and environment keys do not count: the service never sees them.
  if [ -n "${RUNNER_AS}" ]; then
    as_runner test -s "${RUNNER_HOME}/.claude/.credentials.json" 2>/dev/null && return 0
    # shellcheck disable=SC2016 # the inner sh expands $1 itself
    as_runner sh -c 'grep -Eq "\"(oauthToken|apiKey)\"" "$1"' guildwise "${DATA_DIR}/config.json" 2>/dev/null
    return
  fi
  [ -s "${HOME}/.claude/.credentials.json" ] && return 0
  [ -n "${ANTHROPIC_API_KEY:-}" ] && return 0
  [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && return 0
  [ -f "${DATA_DIR}/config.json" ] && grep -Eq '"(oauthToken|apiKey)"' "${DATA_DIR}/config.json" 2>/dev/null
}

save_api_key() {
  local key="$1"
  have node || return 1
  AOM_CFG="${DATA_DIR}/config.json" AOM_KEY="${key}" node -e '
    const fs = require("fs");
    const p = process.env.AOM_CFG;
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    c.runtimes = c.runtimes || {};
    c.runtimes["claude-code"] = Object.assign({}, c.runtimes["claude-code"], { authMode: "api_key", apiKey: process.env.AOM_KEY });
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  '
}

# The dedicated runner user signs in during this same run (easy-runner-setup): your own sign-in is never shared.
# detect_ai_signins: dedicated runner user only. As YOU (the installing user), asks your own Claude Code and Codex whether
# they are signed in and leaves the runner a hint (provider, e-mail, plan; never a token or a path) in
# found-sign-ins.json, so the app can offer "Use this". Never reads a credential file; never fails the install.
# shellcheck disable=SC2016 # the inner node and sh expand their own arguments
detect_ai_signins() {
  [ -n "${RUNNER_AS}" ] || return 0
  local node="${BUNDLED_NODE_BIN}/node" claude_json="" codex_out=""
  [ -x "${node}" ] || return 0
  if have claude; then
    claude_json="$(env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CONFIG_DIR claude auth status --json 2>/dev/null | head -c 4096)" || claude_json=""
  fi
  if have codex; then
    codex_out="$(env -u OPENAI_API_KEY codex login status 2>&1 | head -c 400)" || codex_out=""
  fi
  [ -n "${claude_json}${codex_out}" ] || return 0
  AOM_CLAUDE="${claude_json}" AOM_CODEX="${codex_out}" "${node}" -e '
    const out = [], at = new Date().toISOString(), txt = (v, n) => typeof v === "string" && v.length <= n ? v.replace(/[\u0000-\u001f\u007f]/g, "") : undefined;
    try { const j = JSON.parse(process.env.AOM_CLAUDE || "{}");
      if (j.loggedIn === true) out.push({ provider: "claude-code", label: txt(j.email, 120), plan: txt(j.subscriptionType, 60), checkedAt: at, source: "installer" }); } catch {}
    const c = process.env.AOM_CODEX || "";
    if (/logged in/i.test(c) && !/not logged in/i.test(c)) out.push({ provider: "codex", checkedAt: at, source: "installer" });
    if (out.length) process.stdout.write(JSON.stringify({ found: out }));
  ' 2>/dev/null | as_runner sh -c 'umask 077; f="$1"; cat >"$f.tmp" && if [ -s "$f.tmp" ]; then mv -f "$f.tmp" "$f"; else rm -f "$f.tmp"; fi' guildwise "${DATA_DIR}/found-sign-ins.json" 2>/dev/null || true
  return 0
}

# ---- which AI the agents use (Claude by default; another provider or a local model server instead) -----------------------
# The runner registers the backend itself (`backend set gateway`): the key goes to it on stdin, is sealed with its own key
# and is never written here in clear. --request-override asks the server to run every agent of this workstation on it.
backend_supported() {
  local h
  h="$(runner backend set --help 2>/dev/null)" || true
  case "${h}" in *"--request-override"*) return 0 ;; esac
  return 1
}

# set_gateway <url> <model> <token>: 0 when the runner stored it and will ask for the switch
set_gateway() {
  local url="$1" model="$2" token="$3" style="${4:-}" extra=()
  [ "${style}" = x-api-key ] && extra=(--auth-style x-api-key)
  printf '%s' "${token}" | runner backend set gateway --base-url "${url}" --model "${model}" --token-stdin --request-override ${extra[@]+"${extra[@]}"}
}

# pick_gateway_model <url> <token>: the numbered list the gateway offers, else typed in -> prints the model id
pick_gateway_model() {
  local url="$1" token="$2" models=() m i=1 ans=""
  while IFS= read -r m; do [ -n "${m}" ] && models+=("${m}"); done < <(printf '%s' "${token}" | runner backend set gateway --base-url "${url}" --token-stdin --list-models 2>/dev/null | head -n 30)
  if [ "${#models[@]}" -gt 0 ]; then
    say "    The server offers these models:" >&2
    for m in "${models[@]}"; do say "      ${i}) ${m}" >&2; i=$((i + 1)); done
    read -r -p "    Which one? Type its number or a model id [1] " ans </dev/tty || ans=""
    ans="${ans:-1}"
    if [[ "${ans}" =~ ^[0-9]+$ ]] && [ "${ans}" -ge 1 ] && [ "${ans}" -le "${#models[@]}" ]; then
      printf '%s' "${models[$((ans - 1))]}"
      return
    fi
    printf '%s' "${ans}"
    return
  fi
  read -r -p "    Which model should the agents use? (its id, as the server names it) " ans </dev/tty || ans=""
  printf '%s' "${ans}"
}

# choose_ai_provider: 0 when the agents were set up on another provider (skip the Claude sign-in), 1 to go on with Claude.
# No keyboard and no GUILDWISE_AI: Claude, no menu, exactly as before.
choose_ai_provider() {
  local choice="" url="" token="" model="" style=""
  if [ "${GUILDWISE_AI:-}" = gateway ]; then
    url="${GUILDWISE_GATEWAY_URL:-}"; model="${GUILDWISE_GATEWAY_MODEL:-}"; token="${GUILDWISE_GATEWAY_TOKEN:-}"
  else
    [ -n "${GUILDWISE_AI:-}" ] && return 1
    interactive || return 1
    say ""
    say "    Which AI should your agents use?"
    say "      1) Claude (your Claude subscription or an Anthropic API key)"
    say "      2) Another provider with an API key (an Anthropic-compatible service: OpenRouter, LiteLLM, your company's gateway)"
    say "      3) A model server on this computer or your network, no account needed (llama-server, Ollama, vLLM, LM Studio)"
    choice="$(ask_text "Which one? Type 1, 2 or 3" "1")"
    case "${choice}" in
      2)
        url="$(ask_text "The provider's URL (for example https://openrouter.ai/api)" "")"
        token="$(ask_secret "Paste the API key (it is sealed and kept only on this computer):")" || token=""
        style="$(ask_text "Send the key as bearer or x-api-key" "bearer")" ;;
      3)
        note "The URL without /v1 (it is removed if you type it)."
        url="$(ask_text "The model server's URL" "http://localhost:8080")"
        token="$(ask_secret "Its key, if it needs one (press Enter for none):")" || token="" ;;
      *) return 1 ;;
    esac
    [ -n "${url}" ] || { step_warn "No URL given: the agents stay on Claude. Set another provider later under Settings > AI accounts > Model keys."; return 1; }
  fi
  if ! backend_supported; then
    step_warn "Your Guildwise app is too old for this choice; set it up under Settings > AI accounts > Model keys after the install"
    return 0
  fi
  [ -n "${model}" ] || model="$(pick_gateway_model "${url}" "${token}")"
  if [ -z "${model}" ]; then
    step_warn "No model chosen. Later: $(runner_cmd) backend set gateway --base-url ${url} --model <id> --token-stdin --request-override"
    return 0
  fi
  if set_gateway "${url}" "${model}" "${token}" "${style}" >/dev/null 2>&1; then
    step_ok "Agents will run on ${url} / ${model} (no Claude sign-in needed)"
  else
    step_warn "The provider was not set up. Later: $(runner_cmd) backend set gateway --base-url ${url} --model ${model} --token-stdin --request-override"
  fi
  return 0
}

sign_in_runner_user() {
  detect_ai_signins
  if [ "${GUILDWISE_SKIP_CLAUDE:-}" = 1 ]; then
    warn "Skipped the Claude sign-in (GUILDWISE_SKIP_CLAUDE=1). Agents cannot run until ${RUNNER_NAME} signs in."
    report "${CURRENT_STEP}" off "GUILDWISE_SKIP_CLAUDE=1"
    return
  fi
  if claude_signed_in; then
    step_ok "Claude is already signed in for ${RUNNER_NAME}"
    return
  fi
  if choose_ai_provider; then return; fi
  if ! interactive; then
    step_skipped "no keyboard" "sign in as ${RUNNER_NAME}: sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/claude"
    return
  fi
  # a runner that signs in itself: a link to open in any browser and the code it shows pasted back, nothing else asked.
  # The link and the code stay in this terminal; the install page only hears "signed in" or "not signed in".
  if [ "${GUILDWISE_AI:-}" != api-key ] && connect_supported; then
    connect_step ai "you to sign in to your AI in a browser" "$(connect_later ai) (or in the app under Settings > AI accounts)" "Signed in to your AI"
    return
  fi
  say ""
  say "    Your agents run on Claude. The Guildwise app has its own account on this computer (${RUNNER_NAME}), so it signs in once:"
  say "      1) Claude subscription (Pro, Max, Team or Enterprise): you sign in with your Claude account in a browser."
  say "      2) Anthropic API key: you pay for exactly what the agents use."
  say ""
  local choice key token
  choice="$(ask_text "Which one? Type 1, 2, or s to do this later" "1")"
  case "${choice}" in
    2)
      key="$(ask_secret "Paste the API key (it is stored only on this computer, readable only by ${RUNNER_NAME}):")" || key=""
      if [ -n "${key}" ] && printf '%s' "${key}" | runner auth api-key >/dev/null 2>&1; then step_ok "API key saved for ${RUNNER_NAME}"
      else step_warn "No key saved. Later: sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/guildwise-runner auth api-key"; fi ;;
    s|S) step_skipped "you chose s" "sign in as ${RUNNER_NAME}: sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/claude" ;;
    *)
      if [ "$(uname -s)" = Darwin ]; then
        # a daemon user has no login keychain: a subscription token, typed once and stored in the runner's config
        say "    Claude prints a sign-in link; finish in the browser and copy the token it shows."
        as_runner "${RUNNER_HOME}/.local/bin/claude" setup-token </dev/tty || true
        token="$(ask_secret "Paste the token Claude showed:")" || token=""
        if [ -n "${token}" ] && printf '%s' "${token}" | runner auth oauth-token >/dev/null 2>&1; then step_ok "Signed in to Claude for ${RUNNER_NAME}"
        else step_warn "Could not save the token. Later: claude setup-token, then $(runner_cmd) auth oauth-token (as ${RUNNER_NAME})"; fi
      else
        say "    Claude opens now. Choose \"Claude account with subscription\", finish in the browser, then type /exit."
        as_runner "${RUNNER_HOME}/.local/bin/claude" </dev/tty || true
        if claude_signed_in; then step_ok "Signed in to Claude for ${RUNNER_NAME}"
        else step_warn "Could not confirm the sign-in. Later: sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/claude"; fi
      fi ;;
  esac
}

sign_in_to_claude() {
  if app_install; then note "Skipped: sign in to your AI later in the app under Settings > AI accounts."; return 0; fi
  if [ -n "${RUNNER_AS}" ]; then
    sign_in_runner_user
    return
  fi
  if [ "${GUILDWISE_SKIP_CLAUDE:-}" = 1 ]; then
    warn "Skipped the Claude sign-in (GUILDWISE_SKIP_CLAUDE=1). Agents cannot run until you sign in."
    report "${CURRENT_STEP}" off "GUILDWISE_SKIP_CLAUDE=1"
    return
  fi
  if claude_signed_in; then
    step_ok "Claude is already signed in on this computer"
    return
  fi
  if choose_ai_provider; then return; fi
  if ! have claude; then
    step_warn "Claude Code is not installed, so there is nothing to sign in to yet."
    return
  fi
  say ""
  say "    Your agents run on Claude, so this computer must be allowed to use it. There are two ways:"
  say ""
  say "      1) Claude subscription (Pro, Max, Team or Enterprise). You sign in with your Claude account in a browser,"
  say "         and the agents' work counts against your plan's usage. No per-use bill. Best for most people."
  say "      2) Anthropic API key. You pay for exactly what the agents use, billed to the key's account."
  say "         Best if your company gives you a key instead of a subscription."
  say ""
  if ! interactive; then
    step_skipped "no keyboard" "run \`claude\` and follow the prompts (or see Add a computer in Settings > Computers)"
    return
  fi
  local choice
  choice="$(ask_text "Which one? Type 1, 2, or s to do this later" "1")"
  case "${choice}" in
    2)
      local key
      key="$(ask_secret "Paste the API key (it is stored only on this computer, readable only by you):")" || key=""
      if [ -n "${key}" ] && save_api_key "${key}"; then step_ok "API key saved to ${DATA_DIR}/config.json (mode 600)"
      else step_warn "No key saved. Add one later with \`guildwise-runner\` config (authMode api_key) or run \`claude\` to sign in."; fi
      ;;
    s|S) step_skipped "you chose s" "run \`claude\` any time to sign in; \`$(runner_cmd) doctor\` shows the state" ;;
    *)
      say "    Claude will open now. Choose \"Claude account with subscription\", finish in the browser,"
      say "    then type /exit to come back here."
      claude </dev/tty || true
      if claude_signed_in; then step_ok "Signed in to Claude"; else step_warn "Could not confirm the sign-in. Run \`claude\` again later."; fi
      ;;
  esac
}

# ---- setting local permissions (R20) -------------------------------------------------------------------------------------
# One value of the policy.json that guildwise-runner setup just wrote (docker: rootless|host|shared|none; dockerHost).
policy_value() {
  as_runner cat "${RUNNER_HOME}/.config/aom-runner/policy.json" 2>/dev/null | GW_FIELD="$1" node -e '
let t = "";
process.stdin.on("data", (d) => { t += d; }).on("end", () => {
  let p;
  try { p = JSON.parse(t); } catch (e) { process.exit(1); }
  if (process.env.GW_FIELD === "dockerHost") {
    const h = typeof p.dockerHost === "string" ? p.dockerHost : "";
    if (!/^unix:\/\/(\/Users\/[^\/]+\/\.docker\/run\/docker\.sock|\/(var\/)?run\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/docker\.sock)$/.test(h)) process.exit(1);
    process.stdout.write(h.slice("unix://".length));
    return;
  }
  const v = p.docker === undefined ? "none" : p.docker;
  if (!["rootless", "host", "shared", "none"].includes(v)) process.exit(1);
  process.stdout.write(v);
});'
}

# ---- Docker for the runner (DESIGN deps-without-sudo §3) -----------------------------------------------------------------
# docker_platform: linux-x64 | linux-arm64 (the keys of dockerRootless in the signed manifest).
docker_platform() {
  case "$(uname -m)" in x86_64|amd64) echo linux-x64 ;; aarch64|arm64) echo linux-arm64 ;; *) return 1 ;; esac
}

# detect_docker (as you, before setup; a suggestion for setup's question, never policy): DOCKER_FOUND is
#   rootful  a root daemon (/var/run/docker.sock, /run/docker.sock, or docker.service/docker.socket active)
#   shared   that socket's daemon runs rootless as another user (the DevBox docker-svc case), DOCKER_SOCKET its real path
#   desktop  Docker Desktop on a Mac, answering on ~/.docker/run/docker.sock
#   own      the runner's own rootless daemon (a re-run)
#   none     nothing (your own rootless daemon counts as none)
detect_docker() {
  DOCKER_FOUND=none; DOCKER_SOCKET=""
  if [ "$(uname -s)" = Darwin ]; then
    if [ -d /Applications/Docker.app ] && desktop_docker_answers; then
      DOCKER_FOUND=desktop; DOCKER_SOCKET="${HOME}/.docker/run/docker.sock"
    fi
    return 0
  fi
  if [ -n "${RUNNER_UID:-}" ] && [ -S "/run/user/${RUNNER_UID}/docker.sock" ]; then DOCKER_FOUND=own; return 0; fi
  local s real
  for s in "${DOCKER_SOCKET_PATHS[@]}"; do
    [ -S "${s}" ] || continue
    real="$(readlink -f "${s}" 2>/dev/null || printf '%s' "${s}")"
    DOCKER_FOUND=rootful
    # through the one authorization: ask that daemon itself whether it runs rootless
    if [ "${AUTHORIZED}" = 1 ] && [ "${real}" != "${DOCKER_SOCKET_PATHS[0]}" ] && [ "${real}" != "${DOCKER_SOCKET_PATHS[1]}" ] &&
      as_root env DOCKER_HOST="unix://${real}" docker info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q 'name=rootless'; then
      DOCKER_FOUND=shared; DOCKER_SOCKET="${real}"
    fi
    return 0
  done
  if [ "${DOCKER_SOCKET_PATHS[0]}" = /var/run/docker.sock ] && have systemctl && { systemctl is-active --quiet docker.service 2>/dev/null || systemctl is-active --quiet docker.socket 2>/dev/null; }; then
    DOCKER_FOUND=rootful
  fi
  return 0
}

desktop_docker_answers() {
  [ -S "${HOME}/.docker/run/docker.sock" ] &&
    curl -fsS --max-time 3 --unix-socket "${HOME}/.docker/run/docker.sock" http://d/_ping 2>/dev/null | grep -q OK
}

# install_docker_binaries: Docker's static binaries (docker, rootless extras, compose), pinned in the signed manifest,
# unpacked root-owned 0755 into ${ADMIN_DIR}/docker (per instance, as ADMIN_DIR is). The runner cannot change them, and
# the AppArmor userns grant names only this root-owned rootlesskit.
install_docker_binaries() {
  local plat part entry url sha f dir="${ADMIN_DIR}/docker"
  plat="$(docker_platform)" || die "There are no Docker binaries for $(uname -m)." "Use --docker none, or a 64-bit Intel/AMD or ARM computer."
  install_admin_tools
  local want=""
  for part in docker extras compose; do
    entry="$(manifest_get "${STAGE_MANIFEST}" "docker:${plat}:${part}")" ||
      die "The Guildwise app release lists no rootless Docker (${part}) for ${plat}." "Ask your administrator to publish a release with one, or use --docker none."
    want="${want}${entry##* }"
  done
  if [ "$(cat "${dir}/.sha256" 2>/dev/null)" = "${want}" ]; then good "Rootless Docker binaries are up to date in ${dir}"; return 0; fi
  { as_root rm -rf "${dir}.new" && as_root mkdir -p "${dir}.new/cli-plugins"; } || die "Could not prepare ${dir}." "Run the command again."
  for part in docker extras compose; do
    entry="$(manifest_get "${STAGE_MANIFEST}" "docker:${plat}:${part}")"
    url="${entry% *}"; sha="${entry##* }"
    f="${STAGE_DIR}/docker-${part}"
    note "Downloading Docker (${part}) ..."
    curl -fsSL --retry 3 -o "${f}" "${url}" || die "Could not download ${url}." "Check this computer can reach it, then run the command again."
    [ "$(sha256_of "${f}")" = "${sha}" ] || die "Docker (${part}) did not match its checksum in the signed release manifest." "Try again; if it repeats, contact us."
    if [ "${part}" = compose ]; then as_root install -o 0 -g 0 -m 0755 "${f}" "${dir}.new/cli-plugins/docker-compose"
    else as_root tar -xzf "${f}" -C "${dir}.new" --strip-components=1 --no-same-owner; fi ||
      die "Could not unpack Docker (${part})." "Run the command again."
  done
  { as_root chown -R 0:0 "${dir}.new" && as_root chmod -R go-w,a+rX "${dir}.new" &&
    printf '%s\n' "${want}" | as_root tee "${dir}.new/.sha256" >/dev/null &&
    as_root rm -rf "${dir}.old" && { ! as_root test -d "${dir}" || as_root mv "${dir}" "${dir}.old"; } &&
    as_root mv "${dir}.new" "${dir}" && as_root rm -rf "${dir}.old"; } || die "Could not install the Docker binaries into ${dir}." "Run the command again."
  good "Rootless Docker binaries installed in ${dir} (root-owned, from the signed release)"
}

# setup_runner_docker (as the runner): Docker's own rootless set-up tool, as a systemd user service with lingering.
setup_runner_docker() {
  local uid sock dir="${ADMIN_DIR}/docker"
  uid="$(as_runner id -u)" || die "Could not read the user id of the private space." "Run the command again."
  sock="/run/user/${uid}/docker.sock"
  local envs=(env XDG_RUNTIME_DIR="/run/user/${uid}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${uid}/bus" PATH="${dir}:/usr/local/bin:/usr/bin:/bin" DOCKER_CLI_PLUGIN_EXTRA_DIRS="${dir}/cli-plugins")
  if as_runner "${envs[@]}" docker -H "unix://${sock}" info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q rootless; then
    good "The private space has its own rootless Docker running (${sock})"; return 0
  fi
  wait_until "the user session of the private space to start" 10 "" as_runner test -S "/run/user/${uid}/bus" || true
  # ports order: published ports bind to 127.0.0.1 by default (the default bridge only)
  # shellcheck disable=SC2016 # the runner's own shell expands $HOME
  as_runner sh -c 'mkdir -p "$HOME/.config/docker" && { [ -f "$HOME/.config/docker/daemon.json" ] || printf "%s\n" "{\"ip\":\"127.0.0.1\"}" >"$HOME/.config/docker/daemon.json"; }' ||
    die "Could not write ~/.config/docker/daemon.json in the private space." "Run the command again."
  local force=()
  [ "${DOCKER_FOUND}" = rootful ] || [ "${DOCKER_FOUND}" = shared ] && force=(--force)
  as_runner "${envs[@]}" "${dir}/dockerd-rootless-setuptool.sh" install ${force[@]+"${force[@]}"} ||
    die "Docker's rootless set-up did not finish for ${RUNNER_NAME}." "Run the command again; \`journalctl --user -u docker\` as ${RUNNER_NAME} shows why."
  as_runner "${envs[@]}" docker -H "unix://${sock}" info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q rootless ||
    die "The Docker of the private space does not report rootless mode." "Run the command again."
  good "The private space has its own rootless Docker (${sock})"
}

# The root parts of the answers, done by guildwise-admin (root-owned, from the verified release). Setup has written them
# to policy.json on this machine; the values are checked against a fixed list before anything runs.
apply_root_choices() {
  local docker sock
  docker="$(policy_value docker)" || docker=none
  sock="$(policy_value dockerHost)" || sock=""
  # what 1.10.0 removed (sudoers, a sealed sudo password, narrow mode), on every install; idempotent
  if [ "${RUNNER_MODE}" = dedicated ] || [ "${ADMIN_TOOLS_READY}" = 1 ]; then
    install_admin_tools
    run_admin cleanup-legacy --user "${RUNNER_NAME}" || die "guildwise-admin could not clean up the sudo and narrow-mode files of before 1.10.0." "Run: sudo ${ADMIN_HINT} cleanup-legacy --user ${RUNNER_NAME}   to see why."
  fi
  case "${docker}" in
    rootless)
      install_docker_binaries
      run_admin docker rootless --user "${RUNNER_NAME}" ||
        die "guildwise-admin could not prepare rootless Docker for ${RUNNER_NAME}." "Run: sudo ${ADMIN_HINT} docker rootless --user ${RUNNER_NAME}   to see why."
      setup_runner_docker
      report "Docker" ok "rootless" ;;
    host)
      # Only a yes given here (the flag, or typed in setup at this keyboard) counts: policy.json alone cannot buy it.
      [ "${OPT_ACCEPT_ROOT_EQ}" = 1 ] || interactive ||
        die "policy.json asks for the installed Docker, but root-equivalence was not accepted here." "Run the setup command with --docker host --accept-root-equivalent, or run $(runner_cmd) setup on this computer."
      install_admin_tools
      local mac=()
      [ "$(uname -s)" = Darwin ] && [ -n "${sock}" ] && mac=(--desktop-socket "${sock}")
      run_admin docker host --accept-root-equivalent ${mac[@]+"${mac[@]}"} --user "${RUNNER_NAME}" ||
        die "guildwise-admin could not give ${RUNNER_NAME} the installed Docker." "Run: sudo ${ADMIN_HINT} docker host --accept-root-equivalent --user ${RUNNER_NAME}   to see why."
      good "Docker for the Guildwise app: the installed daemon (root-equivalent, accepted)"
      report "Docker" ok "host" ;;
    shared)
      [ "${OPT_ACCEPT_SHARED}" = 1 ] || interactive ||
        die "policy.json asks for a shared Docker daemon, but it was not accepted here." "Run the setup command with --docker shared --docker-socket <path> --accept-shared-daemon, or run $(runner_cmd) setup on this computer."
      [ -n "${sock}" ] || die "policy.json names no socket for the shared Docker daemon." "Run $(runner_cmd) setup again."
      # the root-owned docker CLI guildwise-admin asks the daemon with (never one found on PATH)
      install_docker_binaries
      run_admin docker shared --docker-socket "${sock}" --accept-shared-daemon --user "${RUNNER_NAME}" ||
        die "guildwise-admin could not give ${RUNNER_NAME} the shared Docker daemon." "Run: sudo ${ADMIN_HINT} docker shared --docker-socket ${sock} --accept-shared-daemon --user ${RUNNER_NAME}   to see why."
      record_shared_docker
      good "Docker for the Guildwise app: the shared rootless daemon at ${sock} (accepted; every Guildwise app that shares it can control the containers of the others)"
      report "Docker" ok "shared" ;;
    *)
      if [ "${RUNNER_MODE}" = dedicated ]; then
        run_admin docker none --user "${RUNNER_NAME}" || die "guildwise-admin could not remove Docker access for the Guildwise app." "Run: sudo ${ADMIN_HINT} docker none --user ${RUNNER_NAME}"
      fi
      good "Docker for the Guildwise app: none"
      if [ "${OPT_DOCKER}" = none ]; then report "Docker" off "--docker none"; else report "Docker" off "chosen in setup"; fi ;;
  esac
}

setup_supported() { runner setup --help >/dev/null 2>&1; }

# The runner asks the one safety choice itself (`setup --guided`); an older runner gets today's call. Captured whole,
# like record_supported.
guided_supported() {
  local h
  h="$(runner setup --help 2>/dev/null)" || true
  case "${h}" in *"--guided"*) return 0 ;; esac
  return 1
}

# The runner version has the record step. commander prints the parent's help for an unknown verb, so the verb's own usage
# line is what counts. Captured whole (no pipe into grep -q: with pipefail an early exit could read as "not supported").
record_supported() {
  local h
  h="$(runner policy record-shared-docker --help 2>/dev/null)" || true
  case "${h}" in *"policy record-shared-docker"*) return 0 ;; esac
  return 1
}

# installer-policy-seal: root (guildwise-admin) never writes policy.json, which only the runner can seal. After root's
# checks and group join, the runner records the accepted shared daemon in its sealed policy itself, with its existing key.
record_shared_docker() {
  local rc=0 manual
  # Never skipped: without the record step the runner refuses to start (no sealed acceptance), so the install stops here
  record_supported ||
    die "This release of the Guildwise app cannot record the shared Docker daemon in its sealed policy (no \`$(runner_cmd) policy record-shared-docker\`): the Guildwise app would refuse to start." "Install the current release of the Guildwise app (run the setup command from your Guildwise server again), or choose another Docker mode (--docker rootless or none)."
  if [ "${RUNNER_MODE}" = dedicated ] || [ -n "${RUNNER_AS}" ]; then manual="sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/guildwise-runner policy record-shared-docker"
  else manual="${RUNNER_HOME}/.local/bin/guildwise-runner policy record-shared-docker"; fi
  runner_fresh policy record-shared-docker || rc=$?
  [ "${rc}" = 3 ] &&
    die "Could not start a fresh login of ${RUNNER_NAME} to record the shared Docker daemon (sudo -n -u ${RUNNER_NAME} was refused)." "Log out and in again, then run: ${manual}"
  [ "${rc}" = 0 ] ||
    die "The Guildwise app could not record the shared Docker daemon in its sealed policy (exit ${rc})." "Run: ${manual}   to see why."
}

# "Setting local permissions": guildwise-runner setup (as the runner's account) asks for and writes the policy; the
# root parts then go through guildwise-admin. The installer itself passes on only the flags you gave it.
set_local_permissions() {
  if ! setup_supported; then
    step_warn "This version of the Guildwise app has no setup command; local permissions stay as they are."
    return
  fi
  local explicit=0 args rc=0
  as_runner test -f "${RUNNER_HOME}/.config/aom-runner/policy.json" 2>/dev/null || FRESH_POLICY=1
  if [ -n "${OPT_DEVOPS_ORGS}${OPT_DOCKER}${OPT_DEPLOY}${OPT_ALLOW_UNSIGNED_FROM}${OPT_DEVOPS_REQUESTS}${OPT_ALLOW_SCRIPTS}" ] || [ "${OPT_ACCEPT_ROOT_EQ}" = 1 ] ||
    [ "${OPT_DEPLOY_PIN_COMMIT}" = 1 ]; then explicit=1; fi
  # An upgrade of a runner kept for your user, with no keyboard and no flags: nothing is decided for you. The runner keeps
  # working (sandboxed work runs; steps outside the sandbox wait for setup).
  if [ "${RUNNER_MODE}" = current ] && [ "${LEGACY_RESULT}" = kept ] && [ "${OPT_YES}" != 1 ] && [ "${explicit}" = 0 ] && ! interactive; then
    step_warn "Local permissions not changed (no keyboard to ask on). Run \`$(runner_cmd) setup\` on this computer; until then DevOps, deploys and other steps outside the private space wait; work inside the private space keeps running."
    return
  fi
  # The dedicated runner from an earlier install must not run while setup writes policy.json and the root choices are
  # read from it (install_service starts it again).
  [ -n "${RUNNER_AS}" ] && stop_dedicated_service
  RUNNER_UID="$(as_runner id -u 2>/dev/null || true)"
  detect_docker
  args=(setup --runner-user "${RUNNER_MODE}")
  if [ "${OPT_YES}" = 1 ] || ! interactive; then args+=(--yes); fi
  [ -n "${OPT_DEVOPS_ORGS}" ] && args+=(--devops-orgs "${OPT_DEVOPS_ORGS}")
  [ -n "${OPT_DOCKER}" ] && args+=(--docker "${OPT_DOCKER}")
  args+=(--docker-found "${DOCKER_FOUND}")
  if [ -n "${OPT_DOCKER_SOCKET}" ]; then args+=(--docker-socket "${OPT_DOCKER_SOCKET}")
  elif [ -n "${DOCKER_SOCKET}" ]; then args+=(--docker-socket "${DOCKER_SOCKET}"); fi
  [ "${OPT_ACCEPT_ROOT_EQ}" = 1 ] && args+=(--accept-root-equivalent)
  [ "${OPT_ACCEPT_SHARED}" = 1 ] && args+=(--accept-shared-daemon)
  [ -n "${OPT_DEPLOY}" ] && args+=(--deploy "${OPT_DEPLOY}")
  [ "${OPT_DEPLOY_PIN_COMMIT}" = 1 ] && args+=(--deploy-pin-commit)
  [ -n "${OPT_ALLOW_UNSIGNED_FROM}" ] && args+=(--allow-unsigned-from "${OPT_ALLOW_UNSIGNED_FROM}")
  [ -n "${OPT_DEVOPS_REQUESTS}" ] && args+=(--devops-requests "${OPT_DEVOPS_REQUESTS}")
  [ -n "${OPT_ALLOW_SCRIPTS}" ] && args+=(--allow-scripts "${OPT_ALLOW_SCRIPTS}")
  [ "${OPT_WITH_YTDLP}" = 1 ] && args+=(--with-ytdlp)
  [ "${OPT_WITH_YTDLP}" = 0 ] && args+=(--no-ytdlp)
  [ "${OPT_WITH_PLAYWRIGHT_BROWSER}" = 1 ] && args+=(--with-playwright-browser)
  [ "${OPT_WITH_PLAYWRIGHT_BROWSER}" = 0 ] && args+=(--no-playwright-browser)
  [ -n "${OPT_WSL_DISTRO_NAME}" ] && args+=(--wsl-distro-name "${OPT_WSL_DISTRO_NAME}")
  if [ "${OPT_YES}" != 1 ] && interactive && guided_supported; then
    # The one safety choice (Balanced or Strict); everything else takes the safe value. The 12 settings stay in
    # `guildwise-runner setup`.
    args+=(--guided)
  else
    note "First: how much DevOps may do here without asking (Balanced, accepted by typing one sentence, or Strict: ask for everything; Enter keeps Strict)."
    note "One screen of choices follows, by name, with the safe choice filled in: which DevOps helpers may work here, Docker, publishing, install scripts, video transcripts and the browser for end-to-end tests. Press Enter to accept."
  fi
  if interactive; then
    runner "${args[@]}" </dev/tty || rc=$?
  else
    runner "${args[@]}" </dev/null || rc=$?
  fi
  [ "${rc}" = 0 ] || die "Setup of the Guildwise app did not finish (exit ${rc})." "Run the command again, or run $(runner_cmd) setup as ${RUNNER_NAME}."
  apply_root_choices
  step_ok "Local permissions set (written and sealed by the Guildwise app, as ${RUNNER_NAME}, in ${RUNNER_HOME}/.config/aom-runner/policy.json, readable only by ${RUNNER_NAME})"
}

# ---- doctor and finish -----------------------------------------------------------------------------------------------------
# The runner version prints the checks as tab-separated records (`doctor --lines`): the same list the desktop app shows.
lines_supported() {
  local h
  h="$(runner doctor --help 2>/dev/null)" || true
  case "${h}" in *"--lines"*) return 0 ;; esac
  return 1
}

# A runner whose doctor prints the optional ("off") and warning states when asked (`--states 2`); an older one only
# prints the v1 states.
states_supported() {
  local h
  h="$(runner doctor --help 2>/dev/null)" || true
  case "${h}" in *"--states"*) return 0 ;; esac
  return 1
}

# The runner signs in to the AI and the code host itself (`connect <ai|github> --terminal`); an older runner keeps the
# old Claude sign-in and leaves the code host to Settings > Code hosting.
connect_supported() {
  local h
  h="$(runner connect --help 2>/dev/null)" || true
  case "${h}" in *"--terminal"*) return 0 ;; esac
  return 1
}

# The runner has the time limits and the skip key for the sign-ins (`connect --code-timeout`). Captured whole.
connect_waits_supported() {
  local h
  h="$(runner connect --help 2>/dev/null)" || true
  case "${h}" in *"--code-timeout"*) return 0 ;; esac
  return 1
}

# The command that finishes a sign-in later (the runner's own account for a dedicated runner).
connect_later() {
  printf '%s connect %s --terminal' "$(runner_cmd)" "$1"
}

# The runner's sign-in at the keyboard (tests replace it).
connect_runner() { runner connect "$@" </dev/tty; }

# connect_step <ai|github> <what it waits for> <how to finish later> <done text>: one sign-in by the runner. The runner
# prints each wait with its limit and the S key; its exit code says how it ended. Skips and time limits go on; Ctrl+C
# (exit 130 from the runner's raw mode) stops the install as before.
connect_step() {
  local target="$1" what="$2" later="$3" done_text="$4" rc=0
  if connect_waits_supported; then
    report "${CURRENT_STEP}" waiting "${what}"
    connect_runner "${target}" --terminal || rc=$?
  else
    # an older runner release: no skip key; a short total limit instead of its 10 minutes
    say "    Waiting for ${what} (at most 3 minutes). This version of the Guildwise app has no skip key: it goes on by itself after that."
    report "${CURRENT_STEP}" waiting "${what}" 180
    connect_runner "${target}" --terminal --timeout 180 || rc=$?
  fi
  case "${rc}" in
    0) step_ok "${done_text}" ;;
    5) step_skipped "you pressed S" "${later}" ;;
    3) step_skipped "nothing came within the time limit" "${later}" ;;
    6) if [ "${target}" = github ]; then step_skipped "GitHub did not answer" "${later}"
       else step_skipped "the sign-in did not start" "${later}"; fi ;;
    130) say ""; exit 130 ;;
    *) printf '    %s[!]%s  %s\n' "${C_YELLOW}" "${C_RESET}" "Not done. Later: ${later}"
       SKIPPED+=("${CURRENT_STEP}: ${later}")
       report "${CURRENT_STEP}" fail "not signed in" ;;
  esac
  return 0
}

# connect_code: GitHub by a device code approved in any browser. Only with a keyboard and a runner that has `connect`;
# otherwise the old way (Settings > Code hosting, or `guildwise-runner git-connect github`). The code never leaves this
# terminal.
connect_code() {
  if app_install; then note "Skipped: connect your code from the Guildwise app later."; return 0; fi
  if [ "${GUILDWISE_SKIP_GITHUB:-}" = 1 ]; then note "Skipped (GUILDWISE_SKIP_GITHUB=1)."; report "${CURRENT_STEP}" off "GUILDWISE_SKIP_GITHUB=1"; return 0; fi
  if ! connect_supported; then note "Skipped: connect your code under Settings > Code hosting."; return 0; fi
  local later
  later="$(connect_later github) (or in the app under Settings > Code hosting)"
  if ! interactive; then
    step_skipped "no keyboard" "${later}"
    return 0
  fi
  connect_step github "GitHub's sign-in code, then your approval in a browser" "${later}" "Your code is connected"
  return 0
}

# report_check <id> <state> <title> <fixId> <detail>: one check result for the install page (no secret ever goes in it).
report_check() {
  [ -n "${SESSION_TOKEN}" ] || return 0
  have curl || return 0
  local fix=""
  [ "$4" = "-" ] || [ -z "$4" ] || fix=",\"fixId\":\"$(json_escape "$4")\""
  local detail="${5:-}"
  detail="${detail:0:400}"
  server_curl -fsS -m 6 -X POST -H 'content-type: application/json' \
    --data "{\"step\":\"check:$(json_escape "$1")\",\"status\":\"info\",\"detail\":\"$(json_escape "${detail}")\",\"check\":{\"id\":\"$(json_escape "$1")\",\"state\":\"$2\",\"title\":\"$(json_escape "${3:0:80}")\"${fix}}}" \
    "${SERVER_URL}/install/${SESSION_TOKEN}/progress" >/dev/null 2>&1 || true
}

# state_word <state>: the outcome word a check line ends with (words, never colour only).
state_word() {
  case "$1" in
    ok) printf 'done' ;;
    needs_you) printf 'needs you' ;;
    waiting|running) printf 'waiting' ;;
    optional) printf 'off' ;;
    warning) printf 'warning' ;;
    *) printf 'failed' ;;
  esac
}

# fix_runnable <runas>: true when this run can do a fix itself: a runner fix always, an administrator fix only once this
# run has installed the root-owned guildwise-admin (it runs it with the one sudo it already has).
fix_runnable() {
  case "$1" in
    runner) return 0 ;;
    admin) [ "${ADMIN_TOOLS_READY}" = 1 ] ;;
    *) return 1 ;;
  esac
}

# run_fix <runas> <fixId>: the fix, as the account the shared fix registry names.
run_fix() {
  case "$1" in
    runner) runner fix "$2" >/dev/null 2>&1 ;;
    admin) run_admin fix "$2" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# fix_hint <runas> <fixId>: the one line for a fix this run does not do itself: the command to run, or what to do.
fix_hint() {
  if [ "$1" = admin ]; then
    if [ -x "${ADMIN}" ]; then printf 'To fix it, run: sudo %s fix %s' "${ADMIN_HINT}" "$2"
    else printf 'To fix it, run this setup again with a private space (the default) or use the Guildwise app.'; fi
    return
  fi
  case "$2" in
    create-approval-passkey) printf 'To do: create your approval passkey on the approvals page of this computer%s.' "${APPROVALS_URL:+ (${APPROVALS_URL})}" ;;
    trust-approval-passkey) printf '%s' "To do: run $(runner_cmd) passkey trust" ;;
    sign-in-ai|install-ai-runtime) printf '%s' "To do: run $(runner_cmd) connect ai --terminal" ;;
    connect-code-hosting) printf '%s' "To do: run $(runner_cmd) connect github --terminal" ;;
    add-ssh-key) printf "To do: add this computer's SSH key to your code host, or connect it under Settings > Code hosting." ;;
    free-disk-space) printf '%s' "To do: free some disk space, then run $(runner_cmd) doctor" ;;
    turn-on-virtualization) printf 'To do: turn on virtualization in the computer firmware settings, then restart' ;;
    upgrade-to-wsl2) printf 'To do: open the Guildwise app and choose Fix' ;;
    *) printf 'To do: see this check on the install page.' ;;
  esac
}

# One plain line per check: "<title> … done", "… failed: <sentence>", "… needs you: <sentence>", "… waiting: <sentence>".
# A check that is not ok with a fix this run can do (the runner's own fixes; administrator fixes once guildwise-admin is
# installed) offers it (default yes; yes with no keyboard), runs it, re-runs the check and says "fixed" when it passes
# now, or its real state otherwise. Any other fix is one more line with the command or what to do, and no question.
# Returns 1 when a check is still failed.
run_checks() {
  local out line state id fix runas title detail again before ok=0 records=() states=()
  states_supported && states=(--states 2)
  out="$(runner doctor --lines ${states[@]+"${states[@]}"} 2>/dev/null)" || true
  while IFS= read -r line; do [ -n "${line}" ] && records+=("${line}"); done <<<"${out}"
  for line in ${records[@]+"${records[@]}"}; do
    IFS=$'\t' read -r state id fix runas title detail <<<"${line}"
    case "${state}" in
      ok)
        say "${title} … done"
        report_check "${id}" ok "${title}" "${fix}" "${detail}"
        ;;
      waiting|running)
        say "${title} … waiting: ${detail}"
        report_check "${id}" waiting "${title}" "${fix}" "${detail}"
        ;;
      optional)
        # Off or not set up yet (Docker off, no projects yet): never a problem, no question.
        say "${title} … off: ${detail}"
        report_check "${id}" optional "${title}" "${fix}" "${detail}"
        ;;
      warning)
        # A real problem with no fix this run can offer: listed again in the summary, never failed.
        say "${title} … warning: ${detail}"
        report_check "${id}" warning "${title}" "${fix}" "${detail}"
        WARNINGS+=("${title}: ${detail}")
        ;;
      *)
        [ "${state}" = needs_you ] || state=failed
        say "${title} … $(state_word "${state}"): ${detail}"
        report_check "${id}" "${state}" "${title}" "${fix}" "${detail}"
        if [ "${fix}" != "-" ] && [ -n "${fix}" ]; then
          if fix_runnable "${runas}"; then
            if ask_yn "Fix it now?" y; then
              run_fix "${runas}" "${fix}" || true
              again="$(runner doctor --lines ${states[@]+"${states[@]}"} --only "${id}" 2>/dev/null | head -n 1)" || true
              before="${detail}"
              IFS=$'\t' read -r state _ _ _ _ detail <<<"${again}"
              detail="${detail:-${before}}"
              if [ "${state}" = ok ]; then
                say "${title} … fixed"
                report_check "${id}" fixed "${title}" "${fix}" "${detail}"
                continue
              fi
              case "${state}" in needs_you|waiting|running|optional|warning) ;; *) state=failed ;; esac
              say "${title} … $(state_word "${state}"): ${detail}"
              report_check "${id}" "${state/running/waiting}" "${title}" "${fix}" "${detail}"
            fi
          else
            say "    $(fix_hint "${runas}" "${fix}")"
          fi
        fi
        [ "${state}" = failed ] && ok=1
        ;;
    esac
  done
  return "${ok}"
}

run_doctor() {
  local out line status rest name
  if lines_supported; then
    run_checks
    return
  fi
  # an older runner: its text lines, reported as doctor:<name> (the install page's old list)
  out="$(runner doctor 2>&1)" || true
  printf '%s\n' "${out}" | sed 's/^/    /'
  while IFS= read -r line; do
    case "${line}" in
      "ok    "*) status=ok; rest="${line#ok    }" ;;
      "warn  "*) status=warn; rest="${line#warn  }" ;;
      "FAIL  "*) status=fail; rest="${line#FAIL  }" ;;
      *) continue ;;
    esac
    name="${rest%%:*}"
    report "doctor:${name}" "${status}" "${rest#*: }"
  done <<<"${out}"
  case "${out}" in
    *"FAIL  "*) return 1 ;;
  esac
  return 0
}

# ---- preparing your projects (one-command installer) ---------------------------------------------------------------------
# The runner version has `guildwise-runner ready` (same rule as record_supported: the verb's own usage line counts).
ready_supported() {
  local h
  h="$(runner ready --help 2>/dev/null)" || true
  case "${h}" in *"ready"*"--wait"*) return 0 ;; esac
  return 1
}

# Waits for the clones and development environments the server queued for this computer, prints them like the doctor
# and sets PROJECTS_STATE: ready, none, missing, preparing, or unknown (a runner without `ready`).
PROJECTS_STATE=unknown
PROJECT_PROBLEMS=()
wait_for_projects() {
  local out rc=0 line status rest name
  PROJECT_PROBLEMS=()
  if ! ready_supported; then
    PROJECTS_STATE=unknown
    note "This version of the Guildwise app cannot check the projects; the Computers page shows how they are prepared."
    return 0
  fi
  local tmp
  tmp="$(mktemp)"
  if ! wait_program "your projects to be cloned and prepared (it carries on by itself after that)" 900 "${tmp}" runner ready --wait 900; then
    rm -f "${tmp}"
    PROJECTS_STATE=preparing
    if [ "${WAIT_RESULT}" = skipped ]; then report "Preparing your projects" skipped "you pressed S; it carries on by itself"
    else report "Preparing your projects" skipped "not ready within 15 minutes; it carries on by itself"; fi
    return 0
  fi
  out="$(cat "${tmp}")"; rc="${WAIT_RC}"
  rm -f "${tmp}"
  printf '%s\n' "${out}" | sed 's/^/    /'
  while IFS= read -r line; do
    case "${line}" in
      "ok    "*) status=ok; rest="${line#ok    }" ;;
      "wait  "*) status=warn; rest="${line#wait  }" ;;
      "held  "*) status=fail; rest="${line#held  }"; PROJECT_PROBLEMS+=("${rest}") ;;
      "FAIL  "*) status=fail; rest="${line#FAIL  }"; PROJECT_PROBLEMS+=("${rest}") ;;
      *) continue ;;
    esac
    name="${rest%%:*}"
    report "doctor:${name}" "${status}" "${rest#*: }"
  done <<<"${out}"
  case "${rc}" in
    0) case "${out}" in *"projects: none"*) PROJECTS_STATE=none ;; *) PROJECTS_STATE=ready ;; esac ;;
    4) PROJECTS_STATE=preparing ;;
    *) PROJECTS_STATE=missing
       [ "${#PROJECT_PROBLEMS[@]}" -gt 0 ] || PROJECT_PROBLEMS+=("The readiness check of the Guildwise app (ready) ended with exit ${rc}: ${out:-no output}") ;;
  esac
  return 0
}

runner_connected() { runner status 2>/dev/null | grep -q ', connected'; }

wait_until_connected() { wait_until "the Guildwise app to connect to ${SERVER_URL}" 30 "" runner_connected; }

# ---- approvals on this computer (easy-runner-setup) ---------------------------------------------------------------------
# The runner's local approvals page: a plain link (no secret in it). Each browser is paired once: the page shows a code,
# and `guildwise-runner approvals pair <code>` (typed here, on the terminal) pairs it. Under --yes nothing is opened.
approvals_port() {
  local p
  p="$(as_runner cat "${RUNNER_HOME}/.config/aom-runner/window/port" 2>/dev/null || true)"
  [[ "${p}" =~ ^[0-9]{4,5}$ ]] && printf '%s' "${p}"
}

approvals_port_ready() { [ -n "$(approvals_port)" ]; }

# The CLI asks "Pair this browser with <instance>?" on the terminal (it refuses without one).
pair_browser() { runner approvals pair "$1" </dev/tty; }

# pair_code_from <text>: the pairing code in what was typed or pasted (the bare code or the whole command the page shows),
# or nothing. Quotes are dropped; the last word that is a whole code wins (read -a: no globbing).
pair_code_from() {
  local w last="" words=()
  read -r -a words <<<"$(printf '%s' "$1" | tr -d "\"'\`" | tr '[:lower:]' '[:upper:]')"
  for w in ${words[@]+"${words[@]}"}; do [[ "${w}" =~ ^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{2}$ ]] && last="${w}"; done
  [ -n "${last}" ] && printf '%s' "${last}"
  return 0
}

# The runner can pair the browser the installer opened, by a check text (no code to type).
installer_pair_supported() {
  local h
  h="$(runner approvals --help 2>/dev/null)" || true
  case "${h}" in *installer-link*) return 0 ;; esac
  return 1
}

# The runner's own wait and question for the browser the installer opened (tests replace it).
pair_browser_installer() { runner approvals pair --installer "$1" </dev/tty; }

PAIR_OPEN_DIR=""
# open_pair_link <link>: opens the one-time link through a private file (600, in a fresh 700 folder under $HOME: snap
# browsers cannot read /tmp), so the token is never on a command line any local account can read. The file is removed
# when this step ends, and by the EXIT cleanup.
open_pair_link() {
  local dir
  dir="$(mktemp -d "${HOME}/guildwise-pairing.XXXXXX" 2>/dev/null || mktemp -d)" || return 1
  PAIR_OPEN_DIR="${dir}"
  ( umask 077
    printf '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=%s"><title>Approvals</title><p><a href="%s">Open Approvals on this computer</a></p>\n' "$1" "$1" >"${dir}/open.html" ) || return 1
  if have xdg-open; then (xdg-open "${dir}/open.html" >/dev/null 2>&1 &)
  else (open "${dir}/open.html" >/dev/null 2>&1 &); fi
}

# The browser the installer opened asks to pair; this terminal asks "Pair the browser that shows <check text>?". Returns
# 0 when it is done (paired, or refused: not paired), 1 to go on to the code prompt.
pair_installer_browser() {
  local line id link rc=0
  installer_pair_supported || return 1
  line="$(runner approvals installer-link 2>/dev/null)" || return 1
  id="${line%% *}"; link="${line#* }"
  [[ "${id}" =~ ^[0-9a-f]{16}$ ]] && [[ "${link}" =~ ^http://127\.0\.0\.1:[0-9]{4,5}/#pair=[A-Za-z0-9_-]{43}$ ]] || return 1
  if have xdg-open || have open; then
    open_pair_link "${link}" || return 1
    say "    Approvals on this computer opened in your browser. This window asks you to compare a short check text."
  elif [ -n "${WSL_DISTRO_NAME:-}" ]; then
    # no opener inside WSL: the one-time link is shown on this screen only (never reported)
    say "    Open this link in your browser on this computer (Ctrl+click, or copy it):"
    say "    ${link}"
  else
    return 1
  fi
  pair_browser_installer "${id}" || rc=$?
  [ -n "${PAIR_OPEN_DIR}" ] && rm -rf "${PAIR_OPEN_DIR}"
  PAIR_OPEN_DIR=""
  case "${rc}" in
    0) good "This browser can now open Approvals on this computer"; return 0 ;;
    2) note "Not paired. Open ${APPROVALS_URL} any time; the page shows what to do."; return 0 ;;
    130) say ""; exit 130 ;;
  esac
  return 1
}

open_approvals_page() {
  [ "${OPT_APP}" = 1 ] && return 0
  local port url code input tries=0 opened=0
  wait_until "the approvals page on this computer to start" 10 "" approvals_port_ready || true
  port="$(approvals_port)"
  if [ -z "${port}" ]; then
    note "The approvals page is not running yet; the Computers page links to it once it is."
    return
  fi
  url="http://127.0.0.1:${port}/"
  APPROVALS_URL="${url}"
  if [ "${OPT_YES}" = 1 ] || ! interactive; then
    note "Approvals on this computer: open ${url} in a browser on this computer, then type the code it shows into the command that page gives."
    return
  fi
  # the page opened by the installer: compare a check text and type yes, nothing else
  if pair_installer_browser; then return; fi
  if have xdg-open; then (xdg-open "${url}" >/dev/null 2>&1 &); opened=1
  elif have open; then (open "${url}" >/dev/null 2>&1 &); opened=1
  else note "Open ${url} in a browser on this computer and click \"Pair this browser\"."; fi
  [ "${opened}" = 1 ] && say "    Approvals on this computer opened in your browser (${url}). After \"Pair this browser\" it shows a short code."
  while [ "${tries}" -lt 3 ]; do
    tries=$((tries + 1))
    input="$(ask_text "Type the code the page shows, or paste the whole line (press Enter to skip):" "")"
    [ -z "${input}" ] && { note "Skipped. Open ${url} any time; the page shows what to do."; return; }
    code="$(pair_code_from "${input}")"
    if [ -z "${code}" ]; then note "That is not a pairing code (like K7M2-Q9)."; continue; fi
    if pair_browser "${code}"; then good "This browser can now open Approvals on this computer"; return; fi
  done
}

# The steps that were skipped (S, a time limit, no keyboard) and how to finish each one later.
skipped_list() {
  [ "${#SKIPPED[@]}" -gt 0 ] || return 0
  say "  Not finished yet; you can finish each one later:"
  local s; for s in "${SKIPPED[@]}"; do say "    - ${s}"; done
}

summary() {
  say ""
  # an install the app started: the app shows the checks, fixes them and connects this computer
  if app_install && [ "${FAILED}" = 0 ]; then
    printf '%s%s is installed.%s\n' "${C_GREEN}${C_BOLD}" "${APP_NAME}" "${C_RESET}"
    say "  The Guildwise app shows the checks, fixes what it can and connects this computer."
    report "summary" "done" "success"
    return
  fi
  # the projects' own state (Linux "Preparing your projects"): Ready only when the doctor and every project are ok
  if [ "${FAILED}" = 0 ] && [ "${DOCTOR_FAILED:-0}" = 0 ] && [ "${PROJECTS_STATE}" = missing ]; then
    printf '%s%s is installed, but these are still missing:%s\n' "${C_YELLOW}${C_BOLD}" "${APP_NAME}" "${C_RESET}"
    skipped_list
    local m; for m in "${PROJECT_PROBLEMS[@]}"; do say "    - ${m}"; done
    say "  Fix each as its line says. This computer carries on by itself once they are fixed; you do not need to run setup again."
    [ -n "${APPROVALS_URL:-}" ] && say "  Approvals on this computer: ${APPROVALS_URL} (open it in a browser on this computer)."
    help_footer
    report "summary" "done" "failed: still missing: ${PROJECT_PROBLEMS[*]}"
    return
  fi
  if [ "${FAILED}" = 0 ] && [ "${DOCTOR_FAILED:-0}" = 0 ] && [ "${PROJECTS_STATE}" = preparing ]; then
    printf '%s%s is installed and still preparing your projects.%s\n' "${C_YELLOW}${C_BOLD}" "${APP_NAME}" "${C_RESET}"
    skipped_list
    say "  It carries on by itself; follow it on ${SERVER_URL}/settings/computers (Development environment). You do not need to run setup again."
    report "summary" "done" "failed: still preparing"
    return
  fi
  if [ "${FAILED}" = 0 ] && [ "${DOCTOR_FAILED:-0}" = 0 ]; then
    printf '%s%s is ready.%s\n' "${C_GREEN}${C_BOLD}" "${APP_NAME}" "${C_RESET}"
    skipped_list
    if [ "${SERVICE_MODE}" = background ]; then
      say "  This computer is connected now, but it will not start again by itself after a restart until systemd is on (see below)."
    else
      say "  This computer now appears on the Computers page and will start again by itself after a restart."
    fi
    [ -n "${APPROVALS_URL:-}" ] && say "  Approvals on this computer: ${APPROVALS_URL} (open it in a browser on this computer)."
    if [ -n "${RUNNER_AS}" ] && [ -n "${SHORT_COMMAND}" ]; then
      say "  The Guildwise app works in its private space (user ${RUNNER_NAME}) on its own clones. Its commands: ${SHORT_COMMAND} <command> (for example: ${SHORT_COMMAND} setup to change its permissions, ${SHORT_COMMAND} approvals passkey add)."
    elif [ -n "${RUNNER_AS}" ]; then
      say "  The Guildwise app works in its private space (user ${RUNNER_NAME}) on its own clones; change its permissions with: sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner setup"
    fi
    [ -n "${OPT_INSTANCE}" ] && say "  This is Guildwise app instance ${OPT_INSTANCE}, paired with ${SERVER_URL}; manage its root part with: sudo ${ADMIN_HINT} <command>"
    [ -n "${QUARANTINE_DIR}" ] && say "  The old Guildwise app is in ${QUARANTINE_DIR}; delete it after you have looked at it."
    if [ "${#WARNINGS[@]}" -gt 0 ]; then
      say ""
      say "  A few things to look at later:"
      local w; for w in "${WARNINGS[@]}"; do say "    - ${w}"; done
    fi
    say ""
    say "  Next: open ${SERVER_URL}/settings/computers, then hire an agent onto this computer."
    say "  Run this same command again any time to upgrade or repair the installation."
    report "summary" "done" "success"
  else
    printf '%s%s is installed, but some checks failed.%s\n' "${C_YELLOW}${C_BOLD}" "${APP_NAME}" "${C_RESET}"
    skipped_list
    say "  Read the lines marked FAIL above, fix them, and run the command again."
    help_footer
    report "summary" "done" "finished with failed checks"
  fi
}

# --legacy-only: only the "Looking for an older runner" step (the Windows installer runs it inside your Ubuntu).
legacy_only() {
  STEP_TOTAL=1
  step "Looking for an older Guildwise app"
  handle_legacy
  say "LEGACY_RESULT=${LEGACY_RESULT}"
}
