# ---------------------------------------------------------------------------------------------------------------------
# macOS: Homebrew, Node 22, git, Claude Code, the runner and its service: a LaunchDaemon for the dedicated guildwise-runner
# user (the default for a new install), or a launchd agent for your own user. The sandbox (Seatbelt) is built into macOS.
# The dedicated-user path is not yet tested on Mac hardware (release notes).
# ---------------------------------------------------------------------------------------------------------------------
LABEL="com.guildwisehq.runner"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"

brew_shellenv() {
  local b
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "${b}" ]; then eval "$("${b}" shellenv)"; return 0; fi
  done
  return 1
}

detect_system() {
  [ "$(uname -s)" = Darwin ] || die "This setup is for macOS. Your system reports $(uname -s)." "Pick your system with Add a computer (Settings > Computers)."
  if [ "$(id -u)" -eq 0 ] && [ "${OPT_APP}" != 1 ]; then die "Run this as your normal user, not with sudo." "Open Terminal and run the command again."; fi
  step_ok "macOS $(sw_vers -productVersion 2>/dev/null || echo '?'), $(uname -m), user $(id -un)"
}

install_homebrew() {
  brew_shellenv || true
  if have brew; then step_ok "Homebrew is already installed"; return; fi
  say "    Homebrew is the standard installer for developer tools on a Mac. It is needed for Node and git."
  ask_yn "Install Homebrew now? (it asks for your Mac password once)" y GUILDWISE_WITH_HOMEBREW ||
    die "Homebrew is required." "Install it from https://brew.sh, then run the command again."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" ||
    die "The Homebrew installer did not finish." "Run it yourself from https://brew.sh, then run the command again."
  brew_shellenv || die "Homebrew installed but was not found." "Open a new Terminal window and run the command again."
  step_ok "Homebrew installed"
}

install_tools() {
  local f
  for f in git "node@22"; do
    if brew list --formula "${f}" >/dev/null 2>&1; then good "${f} is already installed"
    else note "Installing ${f} ..."; brew install "${f}" >/dev/null 2>&1 || die "Could not install ${f} with Homebrew." "Run \`brew install ${f}\` yourself to see the error, then run the command again."; fi
  done
  local node_prefix
  node_prefix="$(brew --prefix node@22)"
  export PATH="${node_prefix}/bin:${PATH}"
  if ! have node || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
    die "Node 22 is not available." "Open a new Terminal window and run the command again."
  fi
  step_ok "Node $(node -v) and git are ready"
}

install_claude_code() {
  if have claude; then step_ok "Claude Code is already installed ($(claude --version 2>/dev/null | head -n1))"; return; fi
  if [ "${GUILDWISE_SKIP_CLAUDE_INSTALL:-}" = 1 ]; then step_warn "Skipped installing Claude Code (GUILDWISE_SKIP_CLAUDE_INSTALL=1)"; return; fi
  note "Installing Claude Code with npm ..."
  npm install -g --prefix "${HOME}/.local" @anthropic-ai/claude-code >/dev/null 2>&1 ||
    die "Could not install Claude Code." "Run \`npm install -g --prefix ~/.local @anthropic-ai/claude-code\` yourself to see the error, then run the command again."
  hash -r
  have claude || die "Claude Code installed but is not on your PATH." "Open a new Terminal window and run the command again."
  step_ok "Claude Code installed"
}

# macOS baseline (DESIGN deps-without-sudo §1): the Xcode Command Line Tools (compilers, git, make), with the same
# wait-and-recheck as Docker Desktop below. Not yet tested on hardware.
xcode_clt_ready() { xcode-select -p >/dev/null 2>&1; }

install_xcode_clt() {
  if xcode-select -p >/dev/null 2>&1; then step_ok "The Xcode Command Line Tools are installed"; return; fi
  [ "${OPT_SKIP_BASELINE}" = 1 ] && die "The Xcode Command Line Tools are missing (--skip-baseline installs nothing)." "Run \`xcode-select --install\`, then run the command again."
  xcode-select --install >/dev/null 2>&1 || true
  interactive || die "The Xcode Command Line Tools are needed; their installer window has opened." "Finish it, then run the command again."
  say "    Finish the Command Line Tools installer window; this step goes on by itself once they are there."
  # Homebrew, git and Node need them: no skip key, and the time limit ends at the existing stop.
  wait_required "the Command Line Tools installer to finish" 1800 xcode_clt_ready ||
    die "The Xcode Command Line Tools are not installed yet (waited 30 minutes); the install cannot go on without them." "Finish the Command Line Tools install (or run \`xcode-select --install\`), then run the command again."
  step_ok "The Xcode Command Line Tools are installed"
}

# Docker on a Mac (owner 2026-12-27, replaces 2026-11-21): Docker Desktop is used when it answers. Without it the installer
# asks once: 1) install Docker Desktop now (the link, then a wait of at most 10 minutes that S skips) or 2) go on without
# Docker (the Enter default). Going on leaves OPT_DOCKER empty: setup then gives a Mac without Docker Desktop none, and a
# re-run keeps a Docker choice already made. --docker none skips the question (reported off); --docker host waits at the
# keyboard the same way, and a skip or the time limit goes on without Docker.
# Without a keyboard: --docker host stops with the link; otherwise the runner gets no Docker and nothing waits. Not yet
# tested on hardware.
# Waits for Enter at the keyboard; reads one answer into ANSWER at the keyboard (tests replace both).
wait_enter() { read -r _ </dev/tty; }
read_answer() { ANSWER=""; printf '%s' "$1"; read -r ANSWER </dev/tty; }

DOCKER_DESKTOP_URL="https://www.docker.com/products/docker-desktop/"
DOCKER_LATER="install and start Docker Desktop (${DOCKER_DESKTOP_URL}), then run the setup command again with --docker host --accept-root-equivalent"

# Asks the two choices. Returns 0 for install now (1), 1 for go on without Docker (2, Enter, or no answer at all).
docker_desktop_choice() {
  while :; do
    read_answer "    1) Install Docker Desktop now   2) Go on without Docker   [2]: " || true
    case "${ANSWER}" in
      1) return 0 ;;
      ''|2) return 1 ;;
      *) say "    Type 1 or 2 (Enter goes on without Docker)." ;;
    esac
  done
}

wait_for_docker_desktop() {
  [ "${OPT_DOCKER}" = none ] && { step_off "--docker none"; return 0; }
  desktop_docker_answers && { good "Docker Desktop is running"; return 0; }
  if ! interactive; then
    [ "${OPT_DOCKER}" = host ] && die "Docker Desktop is needed: install it from ${DOCKER_DESKTOP_URL}, start it, then run the command again." "Or run the setup command with --docker none."
    step_warn "No Docker Desktop: the Guildwise app gets no Docker (install it from ${DOCKER_DESKTOP_URL} and run setup again)."
    return 0
  fi
  if [ "${OPT_DOCKER}" = host ]; then
    # Docker was asked for by flag: wait for it. A skip or the time limit goes on without Docker (setup with --docker
    # host and no answering socket would fail).
    say "    Docker Desktop is needed: install it from ${DOCKER_DESKTOP_URL} and start it."
    if wait_until "Docker Desktop to start" 600 "${DOCKER_LATER}" desktop_docker_answers; then good "Docker Desktop is running"; return 0; fi
    OPT_DOCKER=""; OPT_ACCEPT_ROOT_EQ=0
    return 0
  fi
  say "    Docker Desktop was not found. Docker lets agents run their work in isolated containers; you can add it later."
  # OPT_DOCKER stays empty on purpose when going on: setting it to none would make a re-run of a Mac that already chose
  # Docker fail.
  if ! docker_desktop_choice; then
    note "Going on without Docker. The end of setup says how to add it later."
    return 0
  fi
  say "    Install Docker Desktop from ${DOCKER_DESKTOP_URL} and start it."
  # a skip or the time limit goes on without Docker, like choice 2
  if wait_until "Docker Desktop to start" 600 "${DOCKER_LATER}" desktop_docker_answers; then good "Docker Desktop is running"; fi
  return 0
}

# A Mac runner without Docker: the end summary says how to add Docker later (the warning is listed again there).
docker_later_hint() {
  app_install && return 0
  [ "$(policy_value docker 2>/dev/null)" = none ] || return 0
  warn "The Guildwise app has no Docker. To add it later: install and start Docker Desktop (${DOCKER_DESKTOP_URL}), then on the Computers page (${SERVER_URL}/settings/computers) copy a new macOS command and add  -s -- --docker host --accept-root-equivalent  after  bash, so that it reads  | bash -s -- --docker host --accept-root-equivalent . This Mac stays the same computer."
}

# The browser that makes the PDF copy of a form's answers. Never fatal: the copies stay off until it works.
install_pdf_renderer() {
  note "Installing the browser for PDF copies of form answers (a download of roughly 100 MB) ..."
  local rc=0
  runner pdf-renderer install >/dev/null 2>&1 || rc=$?
  if [ "$rc" = 0 ]; then good "PDF renderer installed"; return; fi
  # exit 2: nothing a person can repair here
  if [ "$rc" = 2 ]; then step_warn "PDF copies of form answers are not available on this computer until Guildwise is updated."; return; fi
  step_warn "Could not install the PDF renderer. PDF copies of form answers stay off until \`$(runner_cmd) pdf-renderer install\` succeeds."
}

service_path() {
  printf '%s' "${BIN_DIR}:$(dirname "$(command -v node)"):$(dirname "$(command -v claude 2>/dev/null || echo /usr/local/bin/claude)"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
}

# The home folder of a user (from Directory Services).
user_home() { dscl . -read "/Users/$1" NFSHomeDirectory 2>/dev/null | awk '{print $2}'; }

dedicated_supported() { :; }

# Stops an old runner of your user: its launchd agent (any process left is stopped by the caller).
stop_legacy_services() {
  launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
}

# The LaunchDaemon of the dedicated user: guildwise-admin writes it (UserName guildwise-runner, the runner root below) and
# loads and starts it; a kickstart picks up an upgraded runner. A named instance (--instance <name>) has its own label,
# com.guildwisehq.runner.<name>, and never touches another runner's.
dedicated_label() { printf '%s' "${LABEL}${OPT_INSTANCE:+.${OPT_INSTANCE}}"; }

# Stops the dedicated user's LaunchDaemon (if there is one yet).
stop_dedicated_service() { as_root launchctl bootout "system/$(dedicated_label)" >/dev/null 2>&1 || true; }

install_dedicated_service() {
  run_admin service install --runner-root "${RUNNER_ROOT}" ${RUNNER_CA:+--ca-file "${RUNNER_CA}"} --start ||
    die "guildwise-admin could not install the LaunchDaemon of the Guildwise app." "Run: sudo ${ADMIN_HINT} service install --runner-root ${RUNNER_ROOT} --start   to see why, then run the command again."
  as_root launchctl kickstart -k "system/$(dedicated_label)" >/dev/null 2>&1 || true
  good "The Guildwise app starts at boot as ${RUNNER_NAME} (LaunchDaemon $(dedicated_label))"
  SERVICE_MODE=launchd; record_service_mode launchd
  report "Service" ok "launchd daemon running as ${RUNNER_NAME}"
}

install_service() {
  if [ -n "${RUNNER_AS}" ]; then install_dedicated_service; return; fi
  mkdir -p "${HOME}/Library/LaunchAgents" "${DATA_DIR}/logs"
  cat >"${PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${RUNNER_ROOT}/current/aom-runner</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(service_path)</string>
$([ -n "${RUNNER_CA}" ] && printf '    <key>NODE_EXTRA_CA_CERTS</key>\n    <string>%s</string>' "${RUNNER_CA}")
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${DATA_DIR}/logs/runner.log</string>
  <key>StandardErrorPath</key>
  <string>${DATA_DIR}/logs/runner.log</string>
</dict>
</plist>
PLIST
  good "Launch agent written: ${PLIST}"
  local domain
  domain="gui/$(id -u)"
  launchctl bootout "${domain}/${LABEL}" >/dev/null 2>&1 || true
  launchctl bootstrap "${domain}" "${PLIST}" || die "The launch agent could not be loaded." "Run \`launchctl bootstrap ${domain} ${PLIST}\` to see why, then run the command again."
  launchctl kickstart -k "${domain}/${LABEL}" >/dev/null 2>&1 || true
  good "The Guildwise app starts at login and restarts if it stops (launchd agent ${LABEL})"
  SERVICE_MODE=launchd; record_service_mode launchd
  report "Service" ok "launchd agent running"
}

main() {
  parse_flags "$@"
  if [ "${OPT_LEGACY_ONLY}" = 1 ]; then legacy_only; return 0; fi
  STEP_TOTAL=19
  say "${C_BOLD}${APP_NAME}: set up this Mac for your team${C_RESET}"
  say "${C_DIM}Safe to run again at any time: it upgrades or repairs what is already here.${C_RESET}"
  report "installer" start "macos"

  step "Checking this Mac"; detect_system
  link_preflight
  step "Looking for an older Guildwise app"; handle_legacy; choose_runner_user
  step "Administrator rights (once)"; authorize_once
  step "Xcode Command Line Tools"; install_xcode_clt
  # app mode runs as root, where Homebrew refuses to run: the runner uses the Node of the root-owned tools instead
  step "Homebrew"; if [ "${OPT_APP}" = 1 ]; then note "Skipped: the Guildwise app uses the Node that comes with its own tools."; else install_homebrew; fi
  step "Installing Node 22 and git"; if [ "${OPT_APP}" = 1 ]; then note "Skipped: git comes with the Xcode Command Line Tools."; else install_tools; fi
  step "Checking Docker"; wait_for_docker_desktop
  step "Downloading the Guildwise app"; stage_runner_release
  step "Private space"; setup_runner_user
  step "Installing the Guildwise app"; place_runner_release; install_short_command
  step "Installing Claude Code"; if [ -n "${RUNNER_AS}" ]; then install_claude_for_runner; else install_claude_code; fi
  step "Pairing with ${APP_NAME}"; pair_runner
  step "Choosing your code folder"; add_repo_folders
  step "Setting local permissions"; set_local_permissions; docker_later_hint
  step "Installing GitHub's sign-in tool"; install_gh
  step "Installing the PDF renderer"; install_pdf_renderer
  step "Sign in to your AI"; sign_in_to_claude
  step "Connect your code"; connect_code
  step "Starting the Guildwise app and checking everything"
  install_service
  if wait_until_connected; then good "The Guildwise app is connected to ${SERVER_URL}"; report "Connected" ok "Guildwise app connected"; open_approvals_page
  else step_warn "The Guildwise app has not connected yet. Give it a minute; the checks below say more."; fi
  DOCTOR_FAILED=0
  run_doctor || DOCTOR_FAILED=1
  app_finish
  summary
  # The app lists and fixes the failing checks itself, so an app install ends here as a success.
  app_install && exit 0
  [ "${DOCTOR_FAILED}" = 0 ] || exit 2
}

main "$@"
