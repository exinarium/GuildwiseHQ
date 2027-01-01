#!/usr/local/lib/guildwise/node/bin/node
'use strict';
/*
 * guildwise-admin (R20, R18-P): everything the runner set-up needs root for, as one self-contained, root-owned program.
 *
 * The installer copies this file from the verified runner package to /usr/local/lib/guildwise/guildwise-admin
 * (root:root 0755, parents root-owned) and runs it with sudo. It is never changed by a runner self-update, it imports
 * nothing but `node:` built-ins (no file from the runner tree, which the runner user can rewrite), and it refuses to run
 * under any interpreter other than the bundled Node in /usr/local/lib/guildwise/node [rv7-12].
 *
 *   guildwise-admin user create                     the dedicated `guildwise-runner` user (Linux useradd, macOS dscl)
 *   guildwise-admin service install|remove          the system unit / LaunchDaemon that runs the runner as that user
 *   guildwise-admin command install|remove          the root-owned /usr/local/bin/<runner user> command (runs the runner as
 *                                                   its user); exit 3: a file of that name that is not ours was left alone
 *   guildwise-admin docker rootless|host|shared|none  the runner's Docker (own rootless daemon by default)
 *   guildwise-admin cleanup-legacy                  remove what 1.10.0 dropped: sudoers, sealed sudo, deploy-compose
 *   guildwise-admin readers add|remove <user>       read-only `git fetch` access to the runner's own clones
 *   guildwise-admin migrate-user [--finish]         move a 1.10.0 current-user install to the dedicated user
 *   guildwise-admin apply <flags>                   the installer's non-interactive form of the above
 *   guildwise-admin verify                          check the root-owned install, the sudoers files and root's PATH
 *   guildwise-admin uninstall [--user <person>]     remove everything this runner owns (asks first; root even for --dry-run)
 *
 * Every command takes --dry-run (print what would change, change nothing; also allowed without root).
 * Every command takes --instance <name> for a named runner (two or more runners on one machine, for example one paired
 * with UAT and one with production): its own user `guildwise-runner-<name>`, service, CA copy, sudoers rules, readers
 * group, migration marker, AppArmor profile and subuid range (instanceLayout below). Without it, the single
 * `guildwise-runner` of before. A named instance also has its own copy of the root-owned tools,
 * /usr/local/lib/guildwise/<name>/ (guildwise-admin, node, docker), installed from that instance's server's verified
 * release: an instance is managed only by its own copy (the interpreter decides, see checkInterpreter), so one server's
 * release never supplies another's root tools.
 * 1.10.0 removed every standing root path of the runner: no sudo grant, no sealed sudo password, no narrow Docker helper.
 * `cleanup-legacy` removes what an earlier install left; a sealed sudo password file is deleted and never opened.
 */

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const readline = require('node:readline');
const util = require('node:util');
const os = require('node:os');

const ADMIN_DIR = '/usr/local/lib/guildwise';
const NODE_DIR = `${ADMIN_DIR}/node`;
const NODE_PATH = `${NODE_DIR}/bin/node`;
const SELF_PATH = `${ADMIN_DIR}/guildwise-admin`;
/** The narrow-mode helper of before 1.10.0: only `cleanup-legacy` names it now (it removes it). */
const DEPLOY_COMPOSE = `${ADMIN_DIR}/deploy-compose`;
const RUNNER_USER = 'guildwise-runner';
const READERS_GROUP = 'guildwise-readers';
/** MIN_TRUSTED_RUNNER (apps/runner/src/update/floor.ts): state written by an older runner is never carried over (R21).
 * Raised by hand with the floor, never with RUNNER_VERSION; a test keeps the two equal (this file may not import it). */
const RUNNER_FLOOR = '1.10.0';
const SUDOERS_SUDO = '/etc/sudoers.d/guildwise-runner';
const SUDOERS_DOCKER = '/etc/sudoers.d/guildwise-runner-docker';
/** Narrow-mode approvals of before 1.10.0 (removed by `cleanup-legacy`). */
const APPS_CONF_DIR = '/etc/guildwise-runner/apps';
/** `service install --ca-file`: the root-owned copy of a private CA the runner service trusts (NODE_EXTRA_CA_CERTS). */
const RUNNER_CA_FILE = '/etc/guildwise-runner/ca.pem';
const MAX_CA_FILE = 256 * 1024;
const STATE_DIR = '/var/lib/guildwise';
const MIGRATE_MARKER = `${STATE_DIR}/migrate-user.json`;
const SYSTEMD_UNIT = '/etc/systemd/system/guildwise-runner.service';
const LAUNCHD_LABEL = 'com.guildwisehq.runner';
const LAUNCHD_PLIST = `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`;
const MAC_HOME = '/var/guildwise-runner';
const MAC_STAFF_GID = 20;
const SAFE_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
/** Groups that make an account root-equivalent or an administrator; the dedicated user is never in one. */
const PRIVILEGED_GROUPS = ['sudo', 'wheel', 'admin', 'docker', 'root', 'adm', 'lxd', 'libvirt'];
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** Paths that end up inside unit files, plists and sudoers lines: no quotes, spaces, newlines or `%`. */
const SAFE_ABS_RE = /^\/[A-Za-z0-9._/-]{0,500}$/;
const MAX_COPY_FILE = 512 * 1024 * 1024;
const PLATFORMS = ['linux', 'darwin'];
/**
 * `--instance <name>`: lowercase letters, digits and inner dashes, at most 15 (`guildwise-runner-<name>` stays within the
 * 32 characters of a Linux user name). No underscore, so the instance's sudoers files (`..._sudo`, `..._docker`) and
 * compose projects (`guildwise_<name>_<app>`) can never collide with the default runner's or another instance's: every
 * default project, volume and network starts `guildwise-`, every instance's starts `guildwise_`, and the first `_` after
 * it ends the instance name.
 */
const INSTANCE_RE = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/;
/** Names already taken inside /usr/local/lib/guildwise (an instance's tools folder may never be one of them). */
const RESERVED_INSTANCES = ['node', 'guildwise-admin', 'deploy-compose', 'docker'];
/** Where Docker's sockets live: the default ones and one level below /run (a shared daemon such as /run/docker-svc). */
const DOCKER_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock'];
/** A Mac's Docker Desktop socket of the logged-in user (`docker host` on macOS). */
const DESKTOP_SOCKET_RE = /^\/Users\/([^/]+)\/\.docker\/run\/docker\.sock$/;
/** Subordinate id ranges for rootless Docker: 65536 ids, aligned, from 100000 up (never overlapping another entry). */
const SUBID_COUNT = 65536;
/** A shared daemon's socket one level below /run (never a dot segment, never the default /run/docker.sock). */
const SHARED_SOCKET_RE = /^\/(?:var\/)?run\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/docker\.sock$/;
const SUBID_FLOOR = 100000;

/**
 * Every name and path that belongs to one runner. `null`: the single runner of before (the exact constants above); a
 * name: a fully separate set, so two instances share nothing they could read or write of each other's.
 */
function instanceLayout(name) {
  if (name === undefined || name === null || name === '')
    return Object.freeze({
      instance: null,
      user: RUNNER_USER,
      service: 'guildwise-runner',
      systemdUnit: SYSTEMD_UNIT,
      mergeCheckService: 'guildwise-runner-merge-check',
      mergeCheckUnit: '/etc/systemd/system/guildwise-runner-merge-check.service',
      launchdLabel: LAUNCHD_LABEL,
      launchdPlist: LAUNCHD_PLIST,
      macHome: MAC_HOME,
      sudoersSudo: SUDOERS_SUDO,
      sudoersDocker: SUDOERS_DOCKER,
      etcDir: '/etc/guildwise-runner',
      appsConfDir: APPS_CONF_DIR,
      appsStateDir: `${STATE_DIR}/apps`,
      composePrefix: 'guildwise-',
      caFile: RUNNER_CA_FILE,
      migrateMarker: MIGRATE_MARKER,
      readersGroup: READERS_GROUP,
      logName: 'guildwise-runner.log',
      toolsDir: ADMIN_DIR,
      adminPath: SELF_PATH,
      deployCompose: DEPLOY_COMPOSE,
      dockerDir: `${ADMIN_DIR}/docker`,
      apparmorProfile: `/etc/apparmor.d/${RUNNER_USER}-rootlesskit`,
      nodePath: NODE_PATH,
      flag: [],
    });
  if (!INSTANCE_RE.test(String(name)) || RESERVED_INSTANCES.includes(String(name)))
    throw new AdminError(
      `not a valid instance name: ${JSON.stringify(name)} (lowercase letters, digits and inner dashes, at most 15)`,
      64,
    );
  const user = `${RUNNER_USER}-${name}`;
  const etcDir = `/etc/${user}`;
  return Object.freeze({
    instance: name,
    user,
    service: user,
    systemdUnit: `/etc/systemd/system/${user}.service`,
    mergeCheckService: `${user}-merge-check`,
    mergeCheckUnit: `/etc/systemd/system/${user}-merge-check.service`,
    launchdLabel: `${LAUNCHD_LABEL}.${name}`,
    launchdPlist: `/Library/LaunchDaemons/${LAUNCHD_LABEL}.${name}.plist`,
    macHome: `/var/${user}`,
    sudoersSudo: `/etc/sudoers.d/${user}_sudo`,
    sudoersDocker: `/etc/sudoers.d/${user}_docker`,
    etcDir,
    appsConfDir: `${etcDir}/apps`,
    appsStateDir: `${STATE_DIR}/apps-${name}`,
    composePrefix: `guildwise_${name}_`,
    caFile: `${etcDir}/ca.pem`,
    migrateMarker: `${STATE_DIR}/migrate-user-${name}.json`,
    readersGroup: `${READERS_GROUP}-${name}`,
    logName: `${user}.log`,
    toolsDir: `${ADMIN_DIR}/${name}`,
    adminPath: `${ADMIN_DIR}/${name}/guildwise-admin`,
    deployCompose: `${ADMIN_DIR}/${name}/deploy-compose`,
    dockerDir: `${ADMIN_DIR}/${name}/docker`,
    apparmorProfile: `/etc/apparmor.d/${user}-rootlesskit`,
    nodePath: `${ADMIN_DIR}/${name}/node/bin/node`,
    flag: ['--instance', name],
  });
}

const DEFAULT_LAYOUT = instanceLayout(null);

/** `sudo guildwise-admin [--instance <name>] <args>` for the messages this tool prints. */
function adminHint(L, args) {
  return ['sudo', L.adminPath, ...L.flag, ...args].join(' ');
}

class AdminError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.exitCode = code;
  }
}

// ----------------------------------------------------------------------------------------------- the system

/**
 * The real system. Tests pass their own (a temp `root` that system paths are mapped into, a fake `run`, a recording
 * `chown`), so nothing here needs real root, real users or real system files to be exercised.
 */
function realSystem() {
  return {
    platform: process.platform,
    root: '/',
    execPath: process.execPath,
    uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
    env: process.env,
    now: () => new Date(),
    dryRun: false,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    /** Runs a program with a clean environment (fixed PATH, no caller variables). `input` goes to stdin only. */
    run(cmd, args, opts = {}) {
      const r = childProcess.spawnSync(cmd, args, {
        input: opts.input,
        encoding: 'utf8',
        env: { PATH: SAFE_PATH, LANG: 'C', ...(opts.env || {}) },
        stdio: opts.inherit ? 'inherit' : 'pipe',
        timeout: opts.timeoutMs || 120000,
      });
      return {
        code: r.error ? 127 : r.status === null ? 1 : r.status,
        stdout: r.stdout || '',
        stderr: r.stderr || (r.error ? String(r.error.message) : ''),
      };
    },
    chown: (p, uid, gid) => fs.lchownSync(p, uid, gid),
    fchown: (fd, uid, gid) => fs.fchownSync(fd, uid, gid),
    pidAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return e && e.code === 'EPERM';
      }
    },
    /** The processes above this one (the uninstall refuses to run below a runner user's process). */
    ancestors: realAncestors,
    isTTY: () => Boolean(process.stdin.isTTY),
    async ask(question) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await new Promise((resolve) => rl.question(question, resolve));
      } finally {
        rl.close();
      }
    },
  };
}

/** A system path mapped into the system root (the identity on a real machine). */
function P(sys, abs) {
  return sys.root === '/' ? abs : path.join(sys.root, abs);
}

function note(sys, line) {
  sys.out(line);
}

function mustRun(sys, cmd, args, opts = {}) {
  if (sys.dryRun && !opts.readOnly) {
    note(sys, `would run: ${[cmd, ...args].join(' ')}${opts.input ? ' (with input on stdin)' : ''}`);
    return { code: 0, stdout: '', stderr: '' };
  }
  const r = sys.run(cmd, args, opts);
  if (r.code !== 0 && !opts.allowFail)
    throw new AdminError(
      `${cmd} ${args[0] || ''} failed (exit ${r.code}): ${String(r.stderr).trim().slice(0, 400)}`,
    );
  return r;
}

// ----------------------------------------------------------------------------------------------- guards

/** [rv7-12] Only the bundled, root-owned Node may run this file (never /usr/bin/node, nvm or Homebrew). */
function checkInterpreter(sys, L = DEFAULT_LAYOUT) {
  if (sys.execPath !== L.nodePath)
    throw new AdminError(
      `guildwise-admin runs only under the bundled Node at ${L.nodePath} (this is ${sys.execPath}). Run it as \`sudo ${L.adminPath} ...\`.`,
      2,
    );
}

/**
 * The instance whose tools are running: the bundled Node of /usr/local/lib/guildwise/<name>/ belongs to instance
 * <name>; the top-level one (or any other interpreter, refused by checkInterpreter) to no instance.
 */
function toolsInstance(execPath) {
  const prefix = `${ADMIN_DIR}/`;
  const tail = '/node/bin/node';
  const p = String(execPath || '');
  if (!p.startsWith(prefix) || !p.endsWith(tail)) return null;
  const name = p.slice(prefix.length, p.length - tail.length);
  return INSTANCE_RE.test(name) && !RESERVED_INSTANCES.includes(name) ? name : null;
}

function checkRoot(sys) {
  if (sys.dryRun) return;
  if (sys.uid() !== 0)
    throw new AdminError(`guildwise-admin needs root: run it as \`sudo ${SELF_PATH} ...\`.`, 2);
}

function checkPlatform(sys) {
  if (!PLATFORMS.includes(sys.platform))
    throw new AdminError(
      `guildwise-admin supports Linux and macOS (inside its private space in WSL on Windows); this is ${sys.platform}.`,
    );
}

function checkUserName(name) {
  if (!USER_RE.test(String(name || '')))
    throw new AdminError(`not a valid user name: ${JSON.stringify(name)}`);
  return name;
}

function checkSafeAbs(p, what) {
  if (!SAFE_ABS_RE.test(String(p || '')) || String(p).includes('..'))
    throw new AdminError(
      `${what} must be an absolute path of letters, digits, '.', '_', '-' and '/': ${JSON.stringify(p)}`,
    );
  return p;
}

// ----------------------------------------------------------------------------------------------- users

/** `{name, uid, gid, home}` or null. */
function lookupUser(sys, name) {
  checkUserName(name);
  if (sys.platform === 'darwin') {
    const r = sys.run('dscl', [
      '.',
      '-read',
      `/Users/${name}`,
      'UniqueID',
      'PrimaryGroupID',
      'NFSHomeDirectory',
    ]);
    if (r.code !== 0) return null;
    const get = (k) => {
      const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(r.stdout);
      return m ? m[1].trim() : '';
    };
    const uid = Number(get('UniqueID'));
    const gid = Number(get('PrimaryGroupID'));
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) return null;
    return { name, uid, gid, home: get('NFSHomeDirectory') };
  }
  const r = sys.run('getent', ['passwd', name]);
  if (r.code !== 0) return null;
  const f = r.stdout.trim().split('\n')[0].split(':');
  if (f.length < 7 || f[0] !== name) return null;
  return { name, uid: Number(f[2]), gid: Number(f[3]), home: f[5] };
}

function requireUser(sys, name, hint) {
  const u = lookupUser(sys, name);
  if (!u) throw new AdminError(`user ${name} does not exist${hint ? `: ${hint}` : ''}`);
  return u;
}

function groupsOf(sys, name) {
  if (sys.platform === 'darwin') {
    const r = sys.run('id', ['-Gn', name]);
    return r.code === 0 ? r.stdout.trim().split(/\s+/).filter(Boolean) : [];
  }
  const r = sys.run('id', ['-nG', name]);
  return r.code === 0 ? r.stdout.trim().split(/\s+/).filter(Boolean) : [];
}

function removeFromGroup(sys, name, group) {
  if (sys.platform === 'darwin') mustRun(sys, 'dseditgroup', ['-o', 'edit', '-d', name, '-t', 'user', group]);
  else mustRun(sys, 'gpasswd', ['-d', name, group]);
}

function addToGroup(sys, name, group) {
  if (sys.platform === 'darwin') mustRun(sys, 'dseditgroup', ['-o', 'edit', '-a', name, '-t', 'user', group]);
  else mustRun(sys, 'usermod', ['-aG', group, name]);
}

/** Picks a free UniqueID below 500 (hidden from the login window), from the top down. */
function freeMacUid(sys) {
  const r = mustRun(sys, 'dscl', ['.', '-list', '/Users', 'UniqueID'], { readOnly: true });
  const used = new Set(
    r.stdout
      .split('\n')
      .map((l) => Number(l.trim().split(/\s+/)[1]))
      .filter((n) => Number.isInteger(n)),
  );
  for (let id = 499; id >= 400; id--) if (!used.has(id)) return id;
  throw new AdminError('no free user id between 400 and 499 for the hidden app user');
}

/** R20 step 1: the dedicated user, not in sudo or docker, with its own HOME and `~/src` for its own clones. */
function userCreate(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const name = checkUserName(opts.name || L.user);
  // it removes the account from admin groups: only ever the dedicated user, never a person's account
  if (name !== L.user) throw new AdminError(`user create is only for the dedicated ${L.user} user`);
  let u = lookupUser(sys, name);
  if (u) note(sys, `User ${name} exists (uid ${u.uid}, home ${u.home}).`);
  else if (sys.platform === 'darwin') {
    const uid = freeMacUid(sys);
    const rec = `/Users/${name}`;
    mustRun(sys, 'dscl', ['.', '-create', rec]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'UserShell', '/usr/bin/false']);
    mustRun(sys, 'dscl', [
      '.',
      '-create',
      rec,
      'RealName',
      L.instance ? `Guildwise runner ${L.instance}` : 'Guildwise runner',
    ]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'UniqueID', String(uid)]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'PrimaryGroupID', String(MAC_STAFF_GID)]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'NFSHomeDirectory', L.macHome]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'IsHidden', '1']);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'Password', '*']);
    u = { name, uid, gid: MAC_STAFF_GID, home: L.macHome };
    note(sys, `Created the hidden standard user ${name} (uid ${uid}, home ${L.macHome}).`);
  } else {
    mustRun(sys, 'useradd', ['--system', '--create-home', '--shell', '/usr/sbin/nologin', name]);
    u = sys.dryRun ? { name, uid: -1, gid: -1, home: `/home/${name}` } : requireUser(sys, name);
    note(sys, `Created the system user ${name} (home ${u.home}, no login shell).`);
  }
  if (!sys.dryRun || lookupUser(sys, name)) {
    for (const g of groupsOf(sys, name))
      if (PRIVILEGED_GROUPS.includes(g)) {
        removeFromGroup(sys, name, g);
        note(sys, `Removed ${name} from the ${g} group (it must not be root-equivalent).`);
      }
  }
  ensureOwnedDir(sys, u.home, u, 0o700);
  ensureOwnedDir(sys, path.posix.join(u.home, 'src'), u, 0o700);
  note(sys, `The Guildwise app works only in its own clones under ${path.posix.join(u.home, 'src')}.`);
  return u;
}

// ----------------------------------------------------------------------------------------------- files

/** Writes a root-owned file atomically (temp file in the same directory, then rename). */
function writeRootFile(sys, abs, content, mode) {
  if (sys.dryRun) {
    note(sys, `would write ${abs} (mode ${mode.toString(8)})`);
    return;
  }
  const real = P(sys, abs);
  fs.mkdirSync(path.dirname(real), { recursive: true, mode: 0o755 });
  // sudoers skips file names with a '.', so the temp file is never read by sudo
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.${process.pid}.new`);
  fs.rmSync(tmp, { force: true });
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow(),
    mode,
  );
  try {
    fs.writeSync(fd, content);
    fs.fchmodSync(fd, mode);
    sys.fchown(fd, 0, 0);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, real);
}

function noFollow() {
  return fs.constants.O_NOFOLLOW || 0;
}

function removeFile(sys, abs) {
  if (!fs.existsSync(P(sys, abs))) return false;
  if (sys.dryRun) note(sys, `would remove ${abs}`);
  else fs.rmSync(P(sys, abs), { force: true });
  return true;
}

/**
 * Every component of `abs` below `base` must be a real directory (no symlink), so a user cannot redirect a root write
 * out of their own HOME. Returns the mapped path.
 */
function assertNoSymlinkBelow(sys, base, abs) {
  const rel = path.posix.relative(base, abs);
  if (rel.startsWith('..') || path.posix.isAbsolute(rel))
    throw new AdminError(`${abs} is not inside ${base}`);
  let cur = base;
  for (const part of rel.split('/').filter(Boolean)) {
    cur = path.posix.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(P(sys, cur));
    } catch {
      return;
    }
    if (st.isSymbolicLink()) throw new AdminError(`refusing to follow the symlink ${cur}`);
  }
}

/** A directory owned by `u` with `mode` (no setgid, no group or other write). */
function ensureOwnedDir(sys, abs, u, mode) {
  if (sys.dryRun) {
    note(sys, `would ensure ${abs}/ (owner ${u.name}, mode ${mode.toString(8)})`);
    return;
  }
  const real = P(sys, abs);
  const st = fs.lstatSync(real, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new AdminError(`${abs} exists and is not a directory`);
  if (!st) fs.mkdirSync(real, { mode });
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow());
  try {
    sys.fchown(fd, u.uid, u.gid);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes a file owned by `u` inside `u`'s HOME without following symlinks (temp + rename). */
function writeUserFile(sys, u, abs, content, mode) {
  if (sys.dryRun) {
    note(sys, `would write ${abs} (owner ${u.name}, mode ${mode.toString(8)})`);
    return;
  }
  assertNoSymlinkBelow(sys, u.home, abs);
  const real = P(sys, abs);
  const dir = path.dirname(real);
  const tmp = path.join(dir, `.${path.basename(real)}.${process.pid}.new`);
  fs.rmSync(tmp, { force: true });
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow(),
    mode,
  );
  try {
    fs.writeSync(fd, content);
    fs.fchmodSync(fd, mode);
    sys.fchown(fd, u.uid, u.gid);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, real);
}

/** Reads a small regular file owned by `uid` without following a symlink; null when absent. */
function readOwnedFile(sys, abs, uid, maxBytes = 1024 * 1024) {
  const real = P(sys, abs);
  const st = fs.lstatSync(real, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new AdminError(`${abs} is not a regular file`);
  if (uid !== undefined && st.uid !== uid && !isTestOwner(sys, st.uid))
    throw new AdminError(`${abs} is not owned by the expected user`);
  if (st.size > maxBytes) throw new AdminError(`${abs} is too large`);
  const fd = fs.openSync(real, fs.constants.O_RDONLY | noFollow());
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Tests run unprivileged: their system lists the uid that owns every fixture file. */
function isTestOwner(sys, uid) {
  return Array.isArray(sys.ownerAliases) && sys.ownerAliases.includes(uid);
}

// ----------------------------------------------------------------------------------------------- service

/**
 * NoNewPrivileges for the runner unit (UAT 1.10.0 bug 6). Since 1.10.0 nothing the runner starts needs to gain privileges:
 * no sudo, and rootless Docker's setuid newuidmap runs in the runner's systemd USER service, not under this unit. The one
 * open point is bubblewrap (the agents' sandbox, `aom devops install`) on a host that restricts unprivileged user
 * namespaces (Ubuntu 24.04+), where bwrap gets its namespace through an AppArmor profile transition. So it is probed the
 * way the unit runs it: as the runner user, with no_new_privs set. `yes` when that works; `no` (as before) only where it
 * fails, with the reason printed.
 */
function noNewPrivilegesWorks(sys, u) {
  const r = sys.run(
    'setpriv',
    [
      '--reuid',
      String(u.uid),
      '--regid',
      String(u.gid),
      '--clear-groups',
      '--no-new-privs',
      '--',
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--unshare-user',
      '--unshare-net',
      'true',
    ],
    { timeoutMs: 30000 },
  );
  return r.code === 0;
}

function unitText(u, runnerRoot, caFile = null, L = DEFAULT_LAYOUT, noNewPrivileges = false) {
  checkSafeAbs(runnerRoot, '--runner-root');
  checkSafeAbs(u.home, "the app user's HOME");
  if (caFile) checkSafeAbs(caFile, 'the CA file');
  return [
    '# Written by guildwise-admin (R20, R18-P). The runner runs as its own unprivileged user.',
    '[Unit]',
    `Description=Guildwise runner${L.instance ? ` ${L.instance}` : ''} (user ${u.name})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${u.name}`,
    `WorkingDirectory=${u.home}`,
    `Environment="HOME=${u.home}"`,
    `Environment="PATH=${u.home}/.local/bin:/usr/local/bin:/usr/bin:/bin"`,
    // a private CA in addition to the system ones; TLS verification stays on
    ...(caFile ? [`Environment="NODE_EXTRA_CA_CERTS=${caFile}"`] : []),
    `ExecStart="${runnerRoot}/current/aom-runner" start`,
    'Restart=always',
    'RestartSec=10',
    // the start-up refusal exits 78: no restart loop
    'RestartPreventExitStatus=78',
    // yes unless bubblewrap fails under it on this host (noNewPrivilegesWorks)
    `NoNewPrivileges=${noNewPrivileges ? 'yes' : 'no'}`,
    'ProtectSystem=full',
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

const CPU_QUOTA_RE = /^[1-9][0-9]{1,5}%$/;
const MEMORY_MAX_RE = /^[1-9][0-9]{0,8}[MG]$/;

/**
 * The totals of the merge-check unit: `--merge-check-cpu` (a CPUQuota such as `400%`, default half the cores, at least
 * one core) and `--merge-check-memory` (a MemoryMax such as `8G`, default a quarter of the RAM, at least 4G). Root sets
 * them; the runner user cannot raise them.
 */
function mergeCheckTotals(sys, opts = {}) {
  const cores = Math.max(1, Number(sys.cpus ?? os.cpus().length) || 1);
  const memBytes = Number(sys.totalMemBytes ?? os.totalmem()) || 0;
  const cpu = opts.cpu ?? `${Math.max(100, Math.floor(cores / 2) * 100)}%`;
  const memory = opts.memory ?? `${Math.max(4096, Math.floor(memBytes / 4 / (1024 * 1024)))}M`;
  if (!CPU_QUOTA_RE.test(String(cpu)))
    throw new AdminError(`--merge-check-cpu must be a percentage of one core such as 200%: ${cpu}`, 64);
  if (!MEMORY_MAX_RE.test(String(memory)))
    throw new AdminError(`--merge-check-memory must be a size such as 8G or 4096M: ${memory}`, 64);
  const mb = /G$/.test(memory) ? Number.parseInt(memory, 10) * 1024 : Number.parseInt(memory, 10);
  if (mb < 1024) throw new AdminError('--merge-check-memory must be at least 1G', 64);
  return { cpu: String(cpu), memory: String(memory) };
}

/**
 * The merge-check service: a second system unit next to the runner's. `PartOf`/`WantedBy` the runner unit, so stopping,
 * starting or restarting the runner does the same to it; the runner's self-update is seen by the service itself (it
 * exits when `current` moves). `Delegate` lets it put each job in its own cgroup below the totals set here.
 */
function mergeCheckUnitText(u, runnerRoot, caFile, L, noNewPrivileges, totals) {
  checkSafeAbs(runnerRoot, '--runner-root');
  checkSafeAbs(u.home, "the app user's HOME");
  if (caFile) checkSafeAbs(caFile, 'the CA file');
  if (!CPU_QUOTA_RE.test(totals.cpu) || !MEMORY_MAX_RE.test(totals.memory))
    throw new AdminError('the merge-check limits are not valid', 64);
  const runnerUnit = `${L.service}.service`;
  return [
    '# Written by guildwise-admin: the merge check runs test suites in a sealed box, below these totals.',
    '[Unit]',
    `Description=Guildwise merge check${L.instance ? ` ${L.instance}` : ''} (user ${u.name})`,
    `After=${runnerUnit}`,
    `PartOf=${runnerUnit}`,
    '',
    '[Service]',
    'Type=simple',
    `User=${u.name}`,
    `WorkingDirectory=${u.home}`,
    `Environment="HOME=${u.home}"`,
    `Environment="PATH=${u.home}/.local/bin:/usr/local/bin:/usr/bin:/bin"`,
    ...(caFile ? [`Environment="NODE_EXTRA_CA_CERTS=${caFile}"`] : []),
    `ExecStart="${runnerRoot}/current/aom-runner" merge-check serve`,
    'Restart=always',
    'RestartSec=10',
    'RestartPreventExitStatus=78',
    `NoNewPrivileges=${noNewPrivileges ? 'yes' : 'no'}`,
    'ProtectSystem=full',
    'Delegate=cpu memory pids',
    'CPUWeight=20',
    'IOWeight=20',
    'Nice=10',
    `CPUQuota=${totals.cpu}`,
    `MemoryMax=${totals.memory}`,
    'MemorySwapMax=0',
    // a job that runs out of memory is killed in its own cgroup; the service goes on with the next job
    'OOMPolicy=continue',
    'TasksMax=8192',
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    `WantedBy=${runnerUnit}`,
    '',
  ].join('\n');
}

function plistText(u, runnerRoot, caFile = null, L = DEFAULT_LAYOUT) {
  checkSafeAbs(runnerRoot, '--runner-root');
  checkSafeAbs(u.home, "the app user's HOME");
  if (caFile) checkSafeAbs(caFile, 'the CA file');
  const s = (v) => `<string>${v}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${s(L.launchdLabel)}`,
    `  <key>UserName</key>${s(u.name)}`,
    '  <key>ProgramArguments</key>',
    `  <array>${s(`${runnerRoot}/current/aom-runner`)}${s('start')}</array>`,
    `  <key>WorkingDirectory</key>${s(u.home)}`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>HOME</key>${s(u.home)}`,
    `    <key>PATH</key>${s(`${u.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`)}`,
    ...(caFile ? [`    <key>NODE_EXTRA_CA_CERTS</key>${s(caFile)}`] : []),
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    // launchd has no "do not restart on exit 78": restart after a crash only, so the start-up refusal cannot loop
    '  <key>KeepAlive</key><dict><key>Crashed</key><true/></dict>',
    '  <key>ThrottleInterval</key><integer>30</integer>',
    `  <key>StandardOutPath</key>${s(`${u.home}/Library/Logs/${L.logName}`)}`,
    `  <key>StandardErrorPath</key>${s(`${u.home}/Library/Logs/${L.logName}`)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function defaultRunnerRoot(u) {
  return path.posix.join(u.home, '.local/share/guildwise/runner');
}

/**
 * `--ca-file <pem>`: copies the certificate(s) to a root-owned RUNNER_CA_FILE (a snapshot: the runner cannot change what
 * its service trusts). Without the option a copy installed before is kept. Returns the path for the service, or null.
 */
function installRunnerCa(sys, caFile, L = DEFAULT_LAYOUT) {
  if (caFile) {
    checkSafeAbs(caFile, '--ca-file');
    const pem = readOwnedFile(sys, caFile, undefined, MAX_CA_FILE);
    if (pem === null) throw new AdminError(`--ca-file ${caFile} does not exist`);
    if (!pem.includes('-----BEGIN CERTIFICATE-----'))
      throw new AdminError(`--ca-file ${caFile} holds no PEM certificate`);
    if (/PRIVATE KEY/.test(pem))
      throw new AdminError(`--ca-file ${caFile} holds a private key: give the certificate only`);
    writeRootFile(sys, L.caFile, pem, 0o644);
    note(sys, `Wrote ${L.caFile} (the Guildwise app service trusts this certificate authority as well).`);
    return L.caFile;
  }
  return fs.existsSync(P(sys, L.caFile)) ? L.caFile : null;
}

function serviceInstall(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const u = requireUser(sys, opts.user || L.user, `run \`${adminHint(L, ['user', 'create'])}\` first`);
  // an instance's service runs only as that instance's user (never the other instance's, never a person)
  if (L.instance && u.name !== L.user)
    throw new AdminError(`the service of instance ${L.instance} runs only as ${L.user}`);
  const runnerRoot = opts.runnerRoot || defaultRunnerRoot(u);
  checkSafeAbs(runnerRoot, '--runner-root');
  if (L.instance) checkInsideHome(u, runnerRoot, '--runner-root');
  const ca = installRunnerCa(sys, opts.caFile, L);
  if (sys.platform === 'darwin') {
    writeRootFile(sys, L.launchdPlist, plistText(u, runnerRoot, ca, L), 0o644);
    ensureOwnedDir(sys, path.posix.join(u.home, 'Library'), u, 0o700);
    ensureOwnedDir(sys, path.posix.join(u.home, 'Library/Logs'), u, 0o700);
    note(sys, `Wrote ${L.launchdPlist} (LaunchDaemon, UserName ${u.name}).`);
    if (opts.start) {
      mustRun(sys, 'launchctl', ['bootstrap', 'system', L.launchdPlist], { allowFail: true });
      mustRun(sys, 'launchctl', ['enable', `system/${L.launchdLabel}`]);
      mustRun(sys, 'launchctl', ['kickstart', '-k', `system/${L.launchdLabel}`]);
    }
    return;
  }
  const totals = mergeCheckTotals(sys, { cpu: opts.mergeCheckCpu, memory: opts.mergeCheckMemory });
  const nnp = noNewPrivilegesWorks(sys, u);
  writeRootFile(sys, L.systemdUnit, unitText(u, runnerRoot, ca, L, nnp), 0o644);
  note(sys, `Wrote ${L.systemdUnit} (system unit, User=${u.name}).`);
  writeMergeCheckUnit(sys, u, runnerRoot, ca, L, nnp, totals);
  note(
    sys,
    nnp
      ? 'NoNewPrivileges=yes: nothing the Guildwise app starts can gain privileges.'
      : `NoNewPrivileges=no: bubblewrap could not start as ${u.name} with no_new_privs on this host (an AppArmor user-namespace rule?), and the team's private space needs it.`,
  );
  mustRun(sys, 'systemctl', ['daemon-reload']);
  mustRun(sys, 'systemctl', opts.start ? ['enable', '--now', L.service] : ['enable', L.service]);
  mustRun(
    sys,
    'systemctl',
    opts.start ? ['enable', '--now', L.mergeCheckService] : ['enable', L.mergeCheckService],
  );
}

function writeMergeCheckUnit(sys, u, runnerRoot, ca, L, nnp, totals) {
  writeRootFile(sys, L.mergeCheckUnit, mergeCheckUnitText(u, runnerRoot, ca, L, nnp, totals), 0o644);
  note(
    sys,
    `Wrote ${L.mergeCheckUnit} (merge check, User=${u.name}, CPUQuota=${totals.cpu}, MemoryMax=${totals.memory}).`,
  );
}

/** `fix merge-check-unit`: the merge-check unit on a computer installed before it existed (Linux with systemd only). */
function fixMergeCheckUnit(sys, L, opts = {}) {
  if (sys.platform === 'darwin')
    throw new AdminError('the merge check runs on Linux with systemd only; nothing to install here.');
  const u = requireUser(sys, L.user, `run \`${adminHint(L, ['user', 'create'])}\` first`);
  const runnerRoot = opts.runnerRoot || defaultRunnerRoot(u);
  checkSafeAbs(runnerRoot, '--runner-root');
  const ca = fs.existsSync(P(sys, L.caFile)) ? L.caFile : null;
  const totals = mergeCheckTotals(sys, { cpu: opts.mergeCheckCpu, memory: opts.mergeCheckMemory });
  writeMergeCheckUnit(sys, u, runnerRoot, ca, L, noNewPrivilegesWorks(sys, u), totals);
  mustRun(sys, 'systemctl', ['daemon-reload']);
  mustRun(sys, 'systemctl', ['enable', '--now', L.mergeCheckService]);
  return 'The merge check service is installed and started.';
}

function serviceRemove(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  if (sys.platform === 'darwin') {
    mustRun(sys, 'launchctl', ['bootout', `system/${L.launchdLabel}`], { allowFail: true });
    if (removeFile(sys, L.launchdPlist)) note(sys, `Removed ${L.launchdPlist}.`);
    return;
  }
  mustRun(sys, 'systemctl', ['disable', '--now', L.mergeCheckService], { allowFail: true });
  if (removeFile(sys, L.mergeCheckUnit)) note(sys, `Removed ${L.mergeCheckUnit}.`);
  mustRun(sys, 'systemctl', ['disable', '--now', L.service], { allowFail: true });
  if (removeFile(sys, L.systemdUnit)) note(sys, `Removed ${L.systemdUnit}.`);
  mustRun(sys, 'systemctl', ['daemon-reload']);
}

/** `abs` lies inside the user's HOME (an instance's runner root and data never reach another account). */
function checkInsideHome(u, abs, what) {
  const rel = path.posix.relative(u.home, abs);
  if (rel === '' || rel.startsWith('..') || path.posix.isAbsolute(rel))
    throw new AdminError(`${what} must be inside ${u.home} (the home of ${u.name}): ${abs}`);
  return abs;
}

// ----------------------------------------------------------------------------------------------- runner data

function runnerDataRoot(u, dataDir) {
  if (!dataDir) return path.posix.join(u.home, '.aom-runner');
  const abs = path.posix.isAbsolute(dataDir) ? dataDir : path.posix.join(u.home, dataDir);
  const rel = path.posix.relative(u.home, abs);
  if (rel.startsWith('..')) throw new AdminError(`--data-dir must be inside ${u.home}`);
  return abs;
}

const PAIRING_DIR_RE = /^(\.|pairings\/[a-z0-9][a-z0-9-]{0,63})$/;

/** The data directory of every pairing (`pairings.json`, else the data root itself). */
function pairingDirs(sys, u, dataRoot) {
  const text = readOwnedFile(sys, path.posix.join(dataRoot, 'pairings.json'), u.uid);
  if (!text) return [dataRoot];
  let index;
  try {
    index = JSON.parse(text);
  } catch {
    throw new AdminError(`${dataRoot}/pairings.json is not valid JSON`);
  }
  const dirs = [];
  for (const e of Array.isArray(index.pairings) ? index.pairings : []) {
    if (!e || typeof e.dir !== 'string' || !PAIRING_DIR_RE.test(e.dir)) continue;
    dirs.push(e.dir === '.' ? dataRoot : path.posix.join(dataRoot, e.dir));
  }
  return dirs.length > 0 ? [...new Set(dirs)] : [dataRoot];
}

// ----------------------------------------------------------------------------------------------- short command

/** One short command per runner: `/usr/local/bin/<runner user>`, on the default PATH of Linux and macOS. */
const SHORT_COMMAND_DIR = '/usr/local/bin';
/** `# guildwise-runner-command v<n> user=<user>`: the line that marks our command (the runner's check reads it too). */
const SHORT_COMMAND_MARKER_RE = /^# guildwise-runner-command v[0-9]+ user=([a-z_][a-z0-9_-]{0,31})$/m;
const SHORT_COMMAND_HEAD = 4096;

function shortCommandPath(L) {
  return `${SHORT_COMMAND_DIR}/${L.user}`;
}

/** The program the short command runs: the runner's own `~/.local/bin/guildwise-runner` link. */
function shortCommandProgram(u) {
  return checkSafeAbs(path.posix.join(u.home, '.local/bin/guildwise-runner'), 'the Guildwise app program');
}

/**
 * The short command: a fixed shell wrapper that names its user and program literally and reads nothing else. Called as
 * the runner user it runs the program directly; anyone else goes through sudo, as the full command of before did.
 */
function shortCommandText(user, program) {
  checkUserName(user);
  checkSafeAbs(program, 'the Guildwise app program');
  return [
    '#!/bin/sh',
    `# guildwise-runner-command v1 user=${user}`,
    `# Runs the Guildwise runner of this computer as ${user}. Written by guildwise-admin, owned by root and read-only;`,
    '# the installer keeps it up to date and guildwise-admin uninstall removes it.',
    `if [ "$(/usr/bin/id -un)" = '${user}' ]; then`,
    `  exec '${program}' "$@"`,
    'fi',
    `exec /usr/bin/sudo -u '${user}' -H -- '${program}' "$@"`,
    '',
  ].join('\n');
}

/** The first bytes of a regular file, never through a link; '' when it cannot be read. */
function readHead(sys, abs) {
  let fd;
  try {
    fd = fs.openSync(P(sys, abs), fs.constants.O_RDONLY | noFollow());
    const buf = Buffer.alloc(SHORT_COMMAND_HEAD);
    const n = fs.readSync(fd, buf, 0, SHORT_COMMAND_HEAD, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The user the marker line of a regular file at `abs` names; null for a link, a folder or a file without the marker. */
function markerUser(sys, abs) {
  const st = lstatOf(sys, abs);
  if (!st || !st.isFile()) return null;
  const m = SHORT_COMMAND_MARKER_RE.exec(readHead(sys, abs));
  return m ? m[1] : null;
}

/** Our command of this runner: a regular file, owned by root, named after L.user, whose marker names L.user. */
function isOurCommand(sys, L) {
  const abs = shortCommandPath(L);
  const st = lstatOf(sys, abs);
  return Boolean(
    st && st.isFile() && (st.uid === 0 || isTestOwner(sys, st.uid)) && markerUser(sys, abs) === L.user,
  );
}

/**
 * The runner command a person types for runner user `u`: its short command when ours is in place, else the full form
 * with the absolute program path (sudo's secure_path never finds a bare guildwise-runner). Never the short form on WSL.
 */
function runnerCmd(sys, L, u, sub) {
  if (!isWsl(sys) && u.name === L.user && isOurCommand(sys, L)) return `${L.user} ${sub}`;
  return `sudo -u ${u.name} -H ${path.posix.join(u.home, '.local/bin/guildwise-runner')} ${sub}`;
}

/** The uids and gids of every runner user on this computer (the folders of the command must not be theirs to write). */
function runnerIds(sys, u) {
  const uids = new Set([u.uid]);
  const gids = new Set([u.gid]);
  for (const n of listUserNames(sys)) {
    if (!isRunnerUserName(n)) continue;
    const o = n === u.name ? u : lookupUser(sys, n);
    if (o) uids.add(o.uid);
  }
  const r = sys.run('id', ['-G', u.name]);
  if (r.code === 0) for (const g of r.stdout.trim().split(/\s+/)) if (/^[0-9]+$/.test(g)) gids.add(Number(g));
  return { uids, gids };
}

/**
 * The folders up to /usr/local/bin: a missing one is created root-owned 0755 (a fresh Apple Silicon Mac has none); an
 * existing one is never changed (Homebrew may own it on an Intel Mac), only checked: a runner user must not be able to
 * write it, or it could replace the command in the administrator's PATH.
 */
function ensureCommandDir(sys, u) {
  const dirs = ['/usr', '/usr/local', SHORT_COMMAND_DIR];
  const lstat = sys.lstat || ((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
  for (const d of dirs) {
    if (lstat(P(sys, d))) continue;
    if (sys.dryRun) {
      note(sys, `would create ${d}/ (owner root, mode 755)`);
      continue;
    }
    fs.mkdirSync(P(sys, d), { mode: 0o755 });
    const fd = fs.openSync(P(sys, d), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow());
    try {
      sys.fchown(fd, 0, 0);
      fs.fchmodSync(fd, 0o755);
    } finally {
      fs.closeSync(fd);
    }
    note(sys, `Created ${d}/ (owner root, mode 755).`);
  }
  const ids = runnerIds(sys, u);
  for (const d of dirs) {
    const st = lstat(P(sys, d));
    if (!st) continue; // a dry run: it would be created as above
    const writable =
      st.isSymbolicLink() ||
      !st.isDirectory() ||
      ids.uids.has(st.uid) ||
      (st.mode & 0o002) !== 0 ||
      ((st.mode & 0o020) !== 0 && ids.gids.has(st.gid));
    if (writable)
      throw new AdminError(
        `the app user could write ${d} (or it is not a plain folder): the command ${shortCommandPath({ user: u.name })} is not placed`,
      );
  }
}

/**
 * `command install`: the root-owned /usr/local/bin/<runner user> command. Placed when missing, restored when changed,
 * left alone when it is current. A file of that name that is not ours is never touched: exit 3.
 */
function commandInstall(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const abs = shortCommandPath(L);
  if (isWsl(sys)) {
    note(sys, `No ${abs} inside WSL: Windows runs the Guildwise app through wsl.exe.`);
    return 0;
  }
  const u = lookupUser(sys, L.user);
  if (!u) {
    if (sys.dryRun) {
      note(sys, `would write ${abs} (mode 755) once the user ${L.user} exists`);
      return 0;
    }
    throw new AdminError(`user ${L.user} does not exist: run \`${adminHint(L, ['user', 'create'])}\` first`);
  }
  const want = shortCommandText(u.name, shortCommandProgram(u));
  ensureCommandDir(sys, u);
  const st = lstatOf(sys, abs);
  if (st) {
    if (markerUser(sys, abs) !== L.user) {
      if (sys.dryRun) note(sys, `would leave ${abs} (not ours)`);
      sys.err(`guildwise-admin: ${abs} is not a Guildwise command: left as it is`);
      return 3;
    }
    if (
      (st.uid === 0 || isTestOwner(sys, st.uid)) &&
      (st.mode & 0o7777) === 0o755 &&
      readHead(sys, abs) === want
    ) {
      note(sys, `${abs} is in place (unchanged).`);
      return 0;
    }
  }
  writeRootFile(sys, abs, want, 0o755);
  if (!sys.dryRun) note(sys, `Wrote ${abs} (runs the Guildwise app as ${u.name}).`);
  return 0;
}

/** `command remove`: removes the command of this runner, only when it is ours. */
function commandRemove(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const abs = shortCommandPath(L);
  if (isOurCommand(sys, L)) {
    if (sys.dryRun) note(sys, `would remove ${abs}`);
    else {
      removeRootPath(sys, abs);
      note(sys, `Removed ${abs}.`);
    }
  } else if (lstatOf(sys, abs)) note(sys, `${abs} is not a Guildwise command of ${L.user}: left as it is.`);
  else note(sys, `${abs} is not there.`);
  return 0;
}

// ----------------------------------------------------------------------------------------------- docker

/** `stat` of a system path (tests may give their own, since a fixture cannot be owned by another group). */
function statOf(sys, abs) {
  try {
    return (sys.stat || fs.statSync)(P(sys, abs));
  } catch {
    return null;
  }
}

/** The real path of a system path inside the system root, as an absolute system path; null when missing. */
function realOf(sys, abs) {
  try {
    const real = fs.realpathSync(P(sys, abs));
    if (sys.root === '/') return real;
    const rel = path.relative(fs.realpathSync(sys.root), real);
    return rel.startsWith('..') ? null : `/${rel.split(path.sep).join('/')}`;
  } catch {
    return null;
  }
}

/** Group name of a gid (`getent group <gid>`), or the number as text. */
function groupName(sys, gid) {
  const r = sys.run('getent', ['group', String(gid)]);
  const name = r.code === 0 ? r.stdout.trim().split(':')[0] : '';
  return name || String(gid);
}

/** Every Docker socket on the machine: the default ones and `/run/<x>/docker.sock`, by real path, with owner and group. */
function dockerSockets(sys) {
  const cands = [...DOCKER_SOCKETS];
  try {
    for (const d of fs.readdirSync(P(sys, '/run'), { withFileTypes: true }))
      if (d.isDirectory() && d.name !== 'user') cands.push(`/run/${d.name}/docker.sock`);
  } catch {
    // no /run
  }
  const seen = new Map();
  for (const c of cands) {
    const real = realOf(sys, c);
    if (!real || seen.has(real)) continue;
    const st = statOf(sys, real);
    if (st) seen.set(real, { path: c, real, uid: st.uid, gid: st.gid });
  }
  return [...seen.values()];
}

/**
 * The docker CLI root may run: the pinned binary in this runner's root-owned folder, else /usr/bin/docker; each must
 * resolve to a regular file owned by root and not writable by group or others (S1).
 */
function trustedDockerCli(sys, L) {
  for (const c of [`${L.dockerDir}/docker`, '/usr/bin/docker']) {
    try {
      const st = fs.statSync(fs.realpathSync(P(sys, c)));
      if (st.isFile() && st.uid === (sys.rootUid ?? 0) && !(st.mode & 0o022)) return c;
    } catch {
      // not there
    }
  }
  return null;
}

/** The groups that own a Docker socket, plus `docker`: membership of any of them reaches another daemon. */
function dockerSocketGroups(sys) {
  return [...new Set(['docker', ...dockerSockets(sys).map((s) => groupName(sys, s.gid))])];
}

function parseSubids(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^([^:#\s]+):(\d+):(\d+)\s*$/.exec(line.trim());
    if (m) out.push({ name: m[1], start: Number(m[2]), count: Number(m[3]) });
  }
  return out;
}

/** The next free range: aligned to SUBID_COUNT, at or above SUBID_FLOOR and after every existing entry of both files. */
function nextSubidStart(entries) {
  const end = entries.reduce((m, e) => Math.max(m, e.start + e.count), SUBID_FLOOR);
  return Math.ceil(end / SUBID_COUNT) * SUBID_COUNT;
}

function readSystemFile(sys, abs) {
  try {
    return fs.readFileSync(P(sys, abs), 'utf8');
  } catch {
    return '';
  }
}

/** A subuid/subgid range for the user (skipped when it has one). */
function ensureSubids(sys, u) {
  const uids = parseSubids(readSystemFile(sys, '/etc/subuid'));
  const gids = parseSubids(readSystemFile(sys, '/etc/subgid'));
  if (uids.some((e) => e.name === u.name) && gids.some((e) => e.name === u.name)) {
    note(sys, `${u.name} already has a subordinate id range.`);
    return null;
  }
  const start = nextSubidStart([...uids, ...gids]);
  const range = `${start}-${start + SUBID_COUNT - 1}`;
  mustRun(sys, 'usermod', ['--add-subuids', range, '--add-subgids', range, u.name]);
  note(
    sys,
    `Gave ${u.name} the subordinate ids ${range} (its rootless Docker maps container users into them).`,
  );
  return range;
}

function apparmorText(L) {
  return [
    '# Written by guildwise-admin (deps-without-sudo): only the root-owned rootlesskit of this runner may create',
    '# user namespaces (Ubuntu 24.04+ restricts them); a copy the runner makes gets no grant.',
    'abi <abi/4.0>,',
    'include <tunables/global>',
    '',
    `profile ${path.posix.basename(L.apparmorProfile)} "${L.dockerDir}/rootlesskit" flags=(unconfined) {`,
    '  userns,',
    '',
    `  include if exists <local/${path.posix.basename(L.apparmorProfile)}>`,
    '}',
    '',
  ].join('\n');
}

/**
 * F2: the profile only where unprivileged user namespaces are restricted (`apparmor_restrict_unprivileged_userns` = 1,
 * AppArmor 4); on an AppArmor 3 host (Debian 12) `abi <abi/4.0>` and `userns,` do not parse, and nothing needs them.
 */
function ensureAppArmor(sys, L) {
  const flag = readSystemFile(sys, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns').trim();
  if (flag !== '1') {
    note(sys, 'Unprivileged user namespaces are not restricted here: no AppArmor profile needed.');
    return false;
  }
  writeRootFile(sys, L.apparmorProfile, apparmorText(L), 0o644);
  mustRun(sys, 'apparmor_parser', ['-r', L.apparmorProfile]);
  note(sys, `Wrote and loaded ${L.apparmorProfile} (user namespaces for ${L.dockerDir}/rootlesskit only).`);
  return true;
}

function macAclEntries(user, socket) {
  const m = DESKTOP_SOCKET_RE.exec(socket);
  const home = `/Users/${m[1]}`;
  return [
    [`${user} allow search`, home],
    [`${user} allow search`, `${home}/.docker`],
    [`${user} allow list,search,add_file,read,write,append,file_inherit`, `${home}/.docker/run`],
    [`${user} allow read,write,append`, socket],
  ];
}

/**
 * installer-policy-seal: root never writes the runner's policy.json (it is sealed with a key only the runner user holds;
 * a root write kept the old seal and the runner fell back to the safe defaults at its next start). After the checks and
 * the group join, the runner records the accepted shared daemon itself, sealed: this is the command for the person (or
 * the installer) to run as the runner user. Dedicated users through sudo (named instances too), the person's own account
 * after a new login (the group join counts from the next login).
 */
function recordStepCommand(u, L) {
  const bin = `${u.home}/.local/bin/guildwise-runner`;
  return u.name === L.user
    ? `sudo -u ${u.name} -H ${bin} policy record-shared-docker`
    : `${bin} policy record-shared-docker   (as ${u.name}, after logging out and in again)`;
}

/**
 * The runner's Docker (DESIGN deps-without-sudo §3):
 *   rootless  its own rootless daemon: out of every group that owns a Docker socket, a subuid range, the AppArmor
 *             profile where needed, linger (the daemon is Docker's systemd user service). The binaries are root-owned
 *             in L.dockerDir; `setup_runner_docker` then runs as the runner.
 *   host      the installed daemon (root-equivalent; --accept-root-equivalent): the group of the real
 *             /var/run/docker.sock (never gid 0). macOS: ACLs on the logged-in user's Docker Desktop socket.
 *   shared    a rootless daemon of another user (`--docker-socket`; --accept-shared-daemon): its socket's group. The
 *             runner then records the acceptance in its sealed policy.json itself (`guildwise-runner policy
 *             record-shared-docker`, printed here); root never writes policy.json.
 *   none      undoes the above (the subuid range stays).
 * F1: when the runner is the installing person (current-user mode), groups are never changed for rootless or none.
 */
function dockerSet(sys, mode, opts = {}) {
  if (!['rootless', 'host', 'shared', 'none'].includes(mode))
    throw new AdminError('docker mode must be rootless, host, shared or none');
  const L = opts.L || DEFAULT_LAYOUT;
  const u = requireUser(sys, opts.user || L.user);
  if (L.instance && u.name !== L.user)
    throw new AdminError(`the Docker set-up of instance ${L.instance} is only for ${L.user}`);
  const dedicated = u.name === L.user;
  const mac = sys.platform === 'darwin';
  const leaveSocketGroups = () => {
    if (!dedicated) return;
    const mine = groupsOf(sys, u.name);
    for (const g of dockerSocketGroups(sys))
      if (mine.includes(g)) {
        removeFromGroup(sys, u.name, g);
        note(sys, `Removed ${u.name} from the group ${g} (it reaches another Docker daemon).`);
      }
  };

  if (mode === 'rootless') {
    if (mac)
      throw new AdminError(
        'macOS has no rootless Docker: use Docker Desktop with `docker host --desktop-socket <path>`, or none',
      );
    leaveSocketGroups();
    if (!dedicated)
      note(
        sys,
        `${u.name} is the person installing: their groups are left alone (the start-up check judges them).`,
      );
    ensureSubids(sys, u);
    ensureAppArmor(sys, L);
    mustRun(sys, 'loginctl', ['enable-linger', u.name]);
    note(
      sys,
      `${u.name} gets its own rootless Docker (run \`setup_runner_docker\` as ${u.name}; binaries in ${L.dockerDir}).`,
    );
    return { mode };
  }

  if (mode === 'host') {
    if (!opts.acceptRootEquivalent)
      throw new AdminError(
        'the installed Docker daemon makes the Guildwise app root-equivalent: add --accept-root-equivalent if you accept that (rootless is the safer choice)',
      );
    if (mac) {
      const socket = String(opts.desktopSocket || '');
      if (!DESKTOP_SOCKET_RE.test(socket))
        throw new AdminError(
          'docker host on macOS needs --desktop-socket /Users/<user>/.docker/run/docker.sock',
        );
      for (const [acl, target] of macAclEntries(u.name, socket)) mustRun(sys, 'chmod', ['+a', acl, target]);
      note(
        sys,
        `${u.name} may use the Docker Desktop socket ${socket} (root-equivalent inside Docker Desktop; containers can read and write the folders it shares). Not yet tested on hardware.`,
      );
      return { mode, socket };
    }
    const real = realOf(sys, '/var/run/docker.sock') || realOf(sys, '/run/docker.sock');
    const st = real && statOf(sys, real);
    if (!st)
      throw new AdminError('no Docker socket at /var/run/docker.sock: is Docker installed and running?');
    if (st.gid === 0)
      throw new AdminError(
        `${real} belongs to group root: adding ${u.name} to it would make it root, refused`,
      );
    const group = groupName(sys, st.gid);
    if (!groupsOf(sys, u.name).includes(group)) addToGroup(sys, u.name, group);
    note(
      sys,
      `${u.name} is in the group ${group} of ${real}: the Guildwise app is root-equivalent (accepted).`,
    );
    return { mode, socket: real, group };
  }

  if (mode === 'shared') {
    if (mac) throw new AdminError('a shared rootless daemon is a Linux set-up; on macOS use docker host');
    if (!opts.acceptSharedDaemon)
      throw new AdminError(
        'a shared Docker daemon lets the Guildwise app control every container on it: add --accept-shared-daemon if you accept that',
      );
    const given = String(opts.dockerSocket || '');
    if (!SHARED_SOCKET_RE.test(given))
      throw new AdminError('docker shared needs --docker-socket /run/<name>/docker.sock');
    // S1: everything is judged on the canonical path: a link to the default socket (or anywhere else) is refused
    const real = realOf(sys, given);
    const st = real && statOf(sys, real);
    if (!st) throw new AdminError(`${given} does not exist`);
    if (!SHARED_SOCKET_RE.test(real) || DOCKER_SOCKETS.includes(real))
      throw new AdminError(`${given} resolves to ${real}, which is not a shared daemon's socket: refused`);
    if (st.gid === 0) throw new AdminError(`${real} belongs to group root: refused`);
    if (st.uid === u.uid) throw new AdminError(`${real} is ${u.name}'s own socket: use docker rootless`);
    const group = groupName(sys, st.gid);
    if (group === 'docker')
      throw new AdminError(`${real} belongs to the docker group (root-equivalent): use docker host, refused`);
    // S1: as root, ask the daemon itself (through a root-owned docker CLI, never PATH) whether it runs rootless,
    // before any group changes; a refusal leaves the groups as they were
    const cli = trustedDockerCli(sys, L);
    if (!cli)
      throw new AdminError(
        `no root-owned docker CLI to ask ${real} with (${L.dockerDir}/docker or /usr/bin/docker): run setup again`,
      );
    const info = sys.run(cli, ['-H', `unix://${real}`, 'info', '--format', '{{json .SecurityOptions}}']);
    if (info.code !== 0 || !/name=rootless/.test(String(info.stdout)))
      throw new AdminError(
        `the daemon at ${real} does not run rootless: refused (use docker host for a root daemon)`,
      );
    if (!groupsOf(sys, u.name).includes(group)) addToGroup(sys, u.name, group);
    note(
      sys,
      `${u.name} is in the group ${group} of ${real}: it can control every container on that daemon (accepted). App users that share a daemon can each control the other's containers; this typed acceptance records that you chose it.`,
    );
    note(
      sys,
      `Then record it in the sealed policy of the Guildwise app, as ${u.name}: ${recordStepCommand(u, L)}`,
    );
    return { mode, socket: real, group };
  }

  // none
  if (mac) {
    const socket = String(opts.desktopSocket || '');
    if (DESKTOP_SOCKET_RE.test(socket))
      for (const [acl, target] of macAclEntries(u.name, socket))
        mustRun(sys, 'chmod', ['-a', acl, target], { allowFail: true });
    note(sys, 'The Guildwise app has no Docker access.');
    return { mode };
  }
  leaveSocketGroups();
  if (removeFile(sys, L.apparmorProfile)) {
    mustRun(sys, 'apparmor_parser', ['-R', L.apparmorProfile], { allowFail: true });
    note(sys, `Removed ${L.apparmorProfile}.`);
  }
  if (dedicated) mustRun(sys, 'loginctl', ['disable-linger', u.name], { allowFail: true });
  note(sys, 'The Guildwise app has no Docker access.');
  return { mode };
}

// ----------------------------------------------------------------------------------------------- cleanup-legacy

/**
 * What 1.10.0 removed, cleaned up on every install (idempotent): the sudoers files, a password the dedicated user had
 * for sudo (locked), the deploy-compose helper and its approvals, and the sealed sudo password in every pairing, which
 * is deleted and never opened. Apps narrow mode started are left running, with how to stop them.
 */
function cleanupLegacy(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  for (const f of [L.sudoersSudo, L.sudoersDocker])
    if (removeFile(sys, f)) note(sys, `Removed ${f} (sudo was removed in 1.10.0).`);
  for (const d of [L.deployCompose, L.appsConfDir]) {
    const real = P(sys, d);
    const st = fs.lstatSync(real, { throwIfNoEntry: false });
    if (!st) continue;
    if (sys.dryRun) note(sys, `would remove ${d}`);
    else fs.rmSync(real, { recursive: true, force: true });
    note(sys, `Removed ${d} (narrow mode was removed in 1.10.0).`);
  }
  const u = lookupUser(sys, opts.user || L.user);
  if (u && u.name === L.user) {
    if (sys.platform === 'darwin')
      mustRun(sys, 'dscl', ['.', '-create', `/Users/${u.name}`, 'Password', '*']);
    else mustRun(sys, 'usermod', ['-L', u.name], { allowFail: true });
  }
  if (u) {
    const dataRoot = runnerDataRoot(u, opts.dataDir);
    if (fs.existsSync(P(sys, dataRoot)))
      for (const dir of pairingDirs(sys, u, dataRoot)) {
        const f = path.posix.join(dir, 'secrets/sudo.enc');
        // never opened: refuse a link the runner planted, then unlink
        assertNoSymlinkBelow(sys, u.home, f);
        const st = fs.lstatSync(P(sys, f), { throwIfNoEntry: false });
        if (!st) continue;
        if (sys.dryRun) note(sys, `would remove ${f}`);
        else fs.unlinkSync(P(sys, f));
        note(sys, `Removed the sealed sudo password file ${f} (sudo was removed in 1.10.0).`);
      }
  }
  if (fs.existsSync(P(sys, L.appsStateDir)))
    note(
      sys,
      `Apps approved for narrow mode are left as they are in ${L.appsStateDir}; stop them with \`docker compose -p <project> down\` as root when you no longer need them.`,
    );
}

// ----------------------------------------------------------------------------------------------- readers (fetch route)

/** `git --version` text -> [major, minor, patch]. */
function parseGitVersion(text) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}

function versionAtLeast(v, min) {
  for (let i = 0; i < 3; i++) {
    if ((v[i] || 0) > (min[i] || 0)) return true;
    if ((v[i] || 0) < (min[i] || 0)) return false;
  }
  return true;
}

/** [rv7-13] The fetch route needs git >= 2.45.1 (the CVE-2024-32004 class of local-clone issues). */
const MIN_FETCH_GIT = [2, 45, 1];

function groupGid(sys, group) {
  if (sys.platform === 'darwin') {
    const r = sys.run('dscl', ['.', '-read', `/Groups/${group}`, 'PrimaryGroupID']);
    const m = /PrimaryGroupID:\s*(\d+)/.exec(r.stdout || '');
    return r.code === 0 && m ? Number(m[1]) : null;
  }
  const r = sys.run('getent', ['group', group]);
  if (r.code !== 0) return null;
  const f = r.stdout.trim().split(':');
  return f.length >= 3 ? Number(f[2]) : null;
}

/**
 * Walks `abs` (inside the runner's HOME) without following symlinks and makes every entry the runner owns
 * group-readable (and directories group-searchable) for `gid`; never group-writable, never setgid. Entries owned by
 * anyone else are left alone.
 */
function shareReadOnly(sys, u, abs, gid, counts = { changed: 0, skipped: 0 }) {
  const real = P(sys, abs);
  const st = fs.lstatSync(real, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) return counts;
  if (st.uid !== u.uid && !isTestOwner(sys, st.uid)) {
    counts.skipped++;
    return counts;
  }
  const fd = fs.openSync(
    real,
    fs.constants.O_RDONLY | noFollow() | (st.isDirectory() ? fs.constants.O_DIRECTORY || 0 : 0),
  );
  try {
    const cur = fs.fstatSync(fd);
    if (cur.ino !== st.ino) return counts;
    // owner bits kept; group read (+search on dirs, +x where the owner has x); no group/other write; no setuid/setgid/sticky
    let mode = cur.mode & 0o700;
    mode |= 0o040;
    if (cur.isDirectory() || cur.mode & 0o100) mode |= 0o010;
    sys.fchown(fd, u.uid, gid);
    fs.fchmodSync(fd, mode);
    counts.changed++;
  } finally {
    fs.closeSync(fd);
  }
  if (st.isDirectory())
    for (const name of fs.readdirSync(real)) shareReadOnly(sys, u, path.posix.join(abs, name), gid, counts);
  return counts;
}

/** Git repositories (folders with `.git`) directly under the clones folder: the exact `safe.directory` entries. */
function reposUnder(sys, abs) {
  const out = [];
  const real = P(sys, abs);
  for (const name of fs.existsSync(real) ? fs.readdirSync(real) : []) {
    const p = path.posix.join(abs, name);
    const st = fs.lstatSync(P(sys, p));
    if (st.isDirectory() && fs.existsSync(P(sys, path.posix.join(p, '.git')))) out.push(p);
  }
  return out.sort();
}

function readersAdd(sys, human, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const READERS_GROUP = L.readersGroup;
  checkUserName(human);
  if (human === L.user) throw new AdminError('the app user does not need read access to itself');
  // a runner user never reads another runner's clones (two instances stay apart)
  if (human === RUNNER_USER || human.startsWith(`${RUNNER_USER}-`))
    throw new AdminError(`${human} is an app user: app users never read each other's clones`);
  const h = requireUser(sys, human);
  const u = requireUser(sys, opts.user || L.user);
  const srcRoot = path.posix.join(u.home, 'src');
  const clones = opts.path ? checkSafeAbs(opts.path, '--path') : srcRoot;
  const rel = path.posix.relative(srcRoot, clones);
  if (rel.startsWith('..') || path.posix.isAbsolute(rel))
    throw new AdminError(
      `only the Guildwise app's own clones (${srcRoot} or below) can be shared; ${clones} is not`,
    );
  assertNoSymlinkBelow(sys, u.home, clones);
  const gv = parseGitVersion(mustRun(sys, 'git', ['--version'], { readOnly: true, allowFail: true }).stdout);
  if (!gv || !versionAtLeast(gv, MIN_FETCH_GIT))
    throw new AdminError(
      `fetching from the Guildwise app's clones needs git 2.45.1 or newer (found ${gv ? gv.join('.') : 'none'}); use the default route instead: the Guildwise app pushes branches to the remote`,
    );
  let gid = groupGid(sys, READERS_GROUP);
  if (gid === null) {
    if (sys.platform === 'darwin')
      mustRun(sys, 'dseditgroup', ['-o', 'create', '-r', 'Guildwise readers', READERS_GROUP]);
    else mustRun(sys, 'groupadd', ['--system', READERS_GROUP]);
    gid = sys.dryRun ? -1 : groupGid(sys, READERS_GROUP);
    if (gid === null) throw new AdminError(`could not create the ${READERS_GROUP} group`);
  }
  if (!groupsOf(sys, h.name).includes(READERS_GROUP)) addToGroup(sys, h.name, READERS_GROUP);
  if (sys.dryRun)
    note(sys, `would make ${u.home} searchable and ${clones} readable (not writable) for ${READERS_GROUP}`);
  else {
    // HOME: owner full, group search only (no listing, no write)
    const fd = fs.openSync(
      P(sys, u.home),
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow(),
    );
    try {
      sys.fchown(fd, u.uid, gid);
      fs.fchmodSync(fd, 0o710);
    } finally {
      fs.closeSync(fd);
    }
    const c = shareReadOnly(sys, u, clones, gid);
    note(
      sys,
      `${clones}: ${c.changed} entries readable by ${READERS_GROUP} (never writable), ${c.skipped} not owned by ${u.name} left alone.`,
    );
  }
  note(
    sys,
    `${h.name} can fetch from the Guildwise app's clones after logging in again. Add each repository you fetch from, exactly (never '*'):`,
  );
  // folder names are the runner's: only plain ones become paste-ready lines (no `;`, spaces, quotes, newlines, escapes)
  for (const repo of reposUnder(sys, clones)) {
    if (SAFE_ABS_RE.test(repo) && !repo.includes('..'))
      note(sys, `  git config --global --add safe.directory ${repo}`);
    else note(sys, `  not listed (unusual characters in the folder name): ${JSON.stringify(repo)}`);
  }
  note(sys, `  then: git fetch ${clones}/<repo> <branch>   (fetching runs no hooks)`);
}

function readersRemove(sys, human, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const h = requireUser(sys, checkUserName(human));
  if (groupsOf(sys, h.name).includes(L.readersGroup)) removeFromGroup(sys, h.name, L.readersGroup);
  const u = lookupUser(sys, opts.user || L.user);
  note(sys, `${h.name} no longer reads the Guildwise app's clones${u ? ` in ${u.home}/src` : ''}.`);
}

// ----------------------------------------------------------------------------------------------- migrate-user

function compareVersions(a, b) {
  const pa = String(a)
    .split(/[.-]/)
    .map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b)
    .split(/[.-]/)
    .map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  return 0;
}

/** The version the old install's `current` link points at (`<root>/<version>/aom-runner`), or null. */
function installedRunnerVersion(sys, home) {
  const cur = P(sys, path.posix.join(home, '.local/share/guildwise/runner/current'));
  try {
    const target = fs.readlinkSync(cur);
    const parts = target.split('/').filter(Boolean);
    const v = parts[parts.length - 2];
    return v && /^\d+\.\d+\.\d+/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** Why the old runner may not be migrated now (a shift or deploy running, or the runner itself), or null. */
function busyReason(sys, from, dirs) {
  for (const dir of dirs) {
    const status = readOwnedFile(sys, path.posix.join(dir, 'status.json'), from.uid);
    if (status) {
      let s = {};
      try {
        s = JSON.parse(status);
      } catch {
        // unreadable status: rely on the other checks
      }
      if (Number.isInteger(s.pid) && sys.pidAlive(s.pid))
        return `the Guildwise app of ${from.name} is still running (pid ${s.pid}): stop it first (\`systemctl --user stop aom-runner\` or quit the tray)`;
      if (typeof s.activeShifts === 'number' && s.activeShifts > 0)
        return `${s.activeShifts} shift(s) are running`;
    }
    const active = P(sys, path.posix.join(dir, 'active-shifts'));
    if (fs.existsSync(active) && fs.readdirSync(active).length > 0)
      return 'a shift was running when the Guildwise app stopped: start it, let the shift finish, then stop it again';
    const deploys = P(sys, path.posix.join(dir, 'deploys'));
    for (const run of fs.existsSync(deploys) ? fs.readdirSync(deploys) : []) {
      const d = path.join(deploys, run);
      if (fs.existsSync(path.join(d, 'started.json')) && !fs.existsSync(path.join(d, 'result.json')))
        return `deploy ${run} is running`;
    }
  }
  return null;
}

const SECRET_NAMES = new Set(['config.json', 'pairings.json', 'policy.json']);

/** Files that hold secrets (anything under a `secrets/` folder, the configs with the runner token) get 0600 / 0700. */
function isSecretPath(rel) {
  const parts = rel.split('/');
  return parts.includes('secrets') || SECRET_NAMES.has(parts[parts.length - 1]);
}

/**
 * Copies `src` (owned by `from`) to `dst` (owned by `to`) without ever following a symlink: symlinks are recreated as
 * symlinks, entries not owned by `from` and special files are skipped, setuid/setgid and group/other write are dropped,
 * secrets end at 0600 (dirs 0700).
 */
function copyTree(sys, from, to, src, dst, opts, stats, rel = '') {
  const st = fs.lstatSync(P(sys, src), { throwIfNoEntry: false });
  if (!st) return;
  if (opts.skip?.(rel)) return;
  if (st.uid !== from.uid && !isTestOwner(sys, st.uid)) {
    stats.skipped.push(`${src} (not owned by ${from.name})`);
    return;
  }
  const secret = isSecretPath(rel) || opts.allSecret;
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(P(sys, src));
    fs.symlinkSync(target, P(sys, dst));
    sys.chown(P(sys, dst), to.uid, to.gid);
    stats.links++;
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(P(sys, dst), { mode: 0o700 });
    // mode and owner are set on the opened directory, never by path (a symlink swapped in after mkdir is refused)
    const dirFd = fs.openSync(
      P(sys, dst),
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow(),
    );
    try {
      fs.fchmodSync(dirFd, 0o700);
    } finally {
      fs.closeSync(dirFd);
    }
    for (const name of fs.readdirSync(P(sys, src)))
      copyTree(
        sys,
        from,
        to,
        path.posix.join(src, name),
        path.posix.join(dst, name),
        opts,
        stats,
        rel ? `${rel}/${name}` : name,
      );
    const mode = secret || rel === '' ? 0o700 : st.mode & 0o755;
    const fd = fs.openSync(P(sys, dst), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow());
    try {
      fs.fchmodSync(fd, mode);
      sys.fchown(fd, to.uid, to.gid);
    } finally {
      fs.closeSync(fd);
    }
    stats.dirs++;
    return;
  }
  if (!st.isFile()) {
    stats.skipped.push(`${src} (not a regular file)`);
    return;
  }
  if (st.size > MAX_COPY_FILE) {
    stats.skipped.push(`${src} (larger than ${MAX_COPY_FILE} bytes)`);
    return;
  }
  const mode = secret ? 0o600 : st.mode & 0o755;
  const inFd = fs.openSync(P(sys, src), fs.constants.O_RDONLY | noFollow());
  try {
    // the file opened must be the one checked (no swap between lstat and open)
    const cur = fs.fstatSync(inFd);
    if (!cur.isFile() || cur.ino !== st.ino || cur.dev !== st.dev) {
      stats.skipped.push(`${src} (changed while copying)`);
      return;
    }
    const outFd = fs.openSync(
      P(sys, dst),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow(),
      mode,
    );
    try {
      const buf = Buffer.alloc(1024 * 1024);
      for (;;) {
        const n = fs.readSync(inFd, buf, 0, buf.length, null);
        if (n <= 0) break;
        fs.writeSync(outFd, buf, 0, n);
      }
      fs.fchmodSync(outFd, mode);
      sys.fchown(outFd, to.uid, to.gid);
    } finally {
      fs.closeSync(outFd);
    }
  } finally {
    fs.closeSync(inFd);
  }
  stats.files++;
  if (secret) stats.secrets++;
}

/** Replaces the old HOME prefix in every string of a JSON value (repo roots, login folders, ...). */
function rewriteHome(value, oldHome, newHome) {
  if (typeof value === 'string') {
    if (value === oldHome) return newHome;
    if (value.startsWith(`${oldHome}/`)) return newHome + value.slice(oldHome.length);
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => rewriteHome(v, oldHome, newHome));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewriteHome(v, oldHome, newHome);
    return out;
  }
  return value;
}

function loginsToRedo(sys, to, L) {
  const as = `sudo -u ${to.name} -H`;
  const lines =
    sys.platform === 'darwin'
      ? [
          `${as} claude setup-token   (then pipe the token into \`${runnerCmd(sys, L, to, 'auth oauth-token')}\`)`,
          `${as} gh auth login --insecure-storage`,
        ]
      : [`${as} claude   (sign in, then /exit)`, `${as} gh auth login`];
  return [
    ...lines,
    `git credentials or SSH keys for your remotes, as ${to.name} (never copied)`,
    `cloud CLIs the Guildwise app used (aws, gcloud, az, ...), as ${to.name} (never copied)`,
  ];
}

/**
 * [rv6-5] Moves a 1.10.0 current-user install to the dedicated user: refuses while a shift or deploy runs and refuses
 * state from a runner below the floor; copies the data dir, its own clones and the policy (secrets 0600, owned by the
 * new user), and prints the logins to redo. `--finish`, after the first good start as the new user, deletes the old
 * user's copies of the token, the sealed sudo password, the runner's Claude and git credentials and policy.json.
 */
function migrateUser(sys, opts = {}) {
  if (opts.finish) return migrateFinish(sys, opts);
  const L = opts.L || DEFAULT_LAYOUT;
  const MIGRATE_MARKER = L.migrateMarker;
  const fromName = opts.from || sys.env.SUDO_USER;
  if (!fromName) throw new AdminError('name the user whose Guildwise app to move: --from <user>');
  const from = requireUser(sys, fromName);
  const to = requireUser(sys, opts.to || L.user, `run \`${adminHint(L, ['user', 'create'])}\` first`);
  if (from.uid === 0) throw new AdminError('refusing to migrate root');
  if (from.uid === to.uid) throw new AdminError('the Guildwise app already runs as that user');
  // never from or into another runner's account: each instance keeps its own token, policy and clones
  if (L.instance && to.name !== L.user)
    throw new AdminError(`instance ${L.instance} migrates only into ${L.user}`);
  if (from.name === RUNNER_USER || from.name.startsWith(`${RUNNER_USER}-`))
    throw new AdminError(
      `${from.name} is an app user: the data of one Guildwise app is never moved into another`,
    );
  if (fs.existsSync(P(sys, MIGRATE_MARKER)))
    throw new AdminError(`a migration is waiting for --finish (${MIGRATE_MARKER}); finish it first`);
  const oldData = runnerDataRoot(from, opts.dataDir);
  const oldPolicy = path.posix.join(from.home, '.config/aom-runner/policy.json');
  if (!fs.existsSync(P(sys, oldData))) throw new AdminError(`no Guildwise app data at ${oldData}`);
  // R21: nothing is ever carried over from a runner below the floor; only 1.10.0 runners write policy.json
  const policyText = readOwnedFile(sys, oldPolicy, from.uid);
  let policy;
  try {
    policy = policyText ? JSON.parse(policyText) : null;
  } catch {
    policy = null;
  }
  const version = installedRunnerVersion(sys, from.home);
  if (policy?.version !== 1 || (version && compareVersions(version, RUNNER_FLOOR) < 0))
    throw new AdminError(
      `the Guildwise app data of ${from.name} was written by a version below ${RUNNER_FLOOR}${version ? ` (installed: ${version})` : ''}: nothing is carried over. Install the Guildwise app fresh as ${to.name} instead.`,
    );
  const dirs = pairingDirs(sys, from, oldData);
  const busy = busyReason(sys, from, dirs);
  if (busy) throw new AdminError(`not now: ${busy}.`);
  const newData = path.posix.join(to.home, path.posix.relative(from.home, oldData));
  const newPolicy = path.posix.join(to.home, '.config/aom-runner/policy.json');
  for (const p of [newData, newPolicy])
    if (fs.existsSync(P(sys, p)))
      throw new AdminError(`${p} already exists: refusing to overwrite the app user's data`);

  // own clones only [rv6-3]: repo roots under <old HOME>/guildwise-runner/src; the person's own folders (their .env
  // files) are never copied, and neither is anything a tampered config lists (~/.ssh)
  const ownClones = path.posix.join(from.home, 'guildwise-runner/src');
  // the dedicated user's clones live in ~/src (setup's clonesDir)
  const newClones = path.posix.join(to.home, 'src');
  const cloneDst = (c) => path.posix.join(newClones, path.posix.relative(ownClones, c));
  const clones = new Set();
  const notCopied = new Set();
  for (const dir of dirs) {
    const text = readOwnedFile(sys, path.posix.join(dir, 'config.json'), from.uid);
    if (!text) continue;
    let cfg = {};
    try {
      cfg = JSON.parse(text);
    } catch {
      continue;
    }
    for (const r of Array.isArray(cfg.repoRoots) ? cfg.repoRoots : []) {
      const rel = path.posix.relative(ownClones, String(r));
      if (!rel.startsWith('..') && !path.posix.isAbsolute(rel) && SAFE_ABS_RE.test(String(r)))
        clones.add(String(r));
      else notCopied.add(String(r));
    }
  }
  const plan = [
    `${oldData} -> ${newData}`,
    `${oldPolicy} -> ${newPolicy}`,
    ...[...clones].map((c) => `${c} -> ${cloneDst(c)}`),
  ];
  if (sys.dryRun) {
    for (const l of plan) note(sys, `would copy ${l}`);
    return { plan };
  }
  const stats = { files: 0, dirs: 0, links: 0, secrets: 0, skipped: [] };
  assertNoSymlinkBelow(sys, to.home, newData);
  ensureParents(sys, to, newData);
  copyTree(
    sys,
    from,
    to,
    oldData,
    newData,
    // never the status (the good-start check reads the new one), and never the sealed sudo password: in current-user
    // mode it is the person's own password, which would let the runner user become the person (and root)
    { skip: (rel) => /(^|\/)status\.json$/.test(rel) || /(^|\/)secrets\/sudo\.enc$/.test(rel) },
    stats,
  );
  for (const c of clones) {
    const dst = cloneDst(c);
    if (fs.existsSync(P(sys, dst)) && fs.readdirSync(P(sys, dst)).length > 0) {
      stats.skipped.push(`${c} (${dst} exists)`);
      continue;
    }
    assertNoSymlinkBelow(sys, to.home, dst);
    ensureParents(sys, to, dst);
    if (fs.existsSync(P(sys, dst))) fs.rmdirSync(P(sys, dst));
    copyTree(sys, from, to, c, dst, {}, stats);
  }
  // configs point at the old HOME: point them at the new one
  for (const dir of pairingDirs(sys, to, newData)) {
    for (const f of ['config.json']) {
      const p = path.posix.join(dir, f);
      const text = fs.existsSync(P(sys, p)) ? fs.readFileSync(P(sys, p), 'utf8') : null;
      if (!text) continue;
      try {
        writeUserFile(
          sys,
          to,
          p,
          `${JSON.stringify(rewriteHome(rewriteHome(JSON.parse(text), ownClones, newClones), from.home, to.home), null, 2)}\n`,
          0o600,
        );
      } catch {
        stats.skipped.push(`${p} (could not rewrite paths)`);
      }
    }
  }
  ensureParents(sys, to, newPolicy);
  const nextPolicy = {
    ...policy,
    devops: { ...(policy.devops || {}), sudo: false },
    acceptRootEquivalent: false,
    runnerUser: { mode: 'dedicated', name: to.name },
  };
  writeUserFile(sys, to, newPolicy, `${JSON.stringify(nextPolicy, null, 2)}\n`, 0o600);
  stats.files++;
  stats.secrets++;
  const marker = {
    from: from.name,
    to: to.name,
    startedAt: sys.now().toISOString(),
    oldDataDirs: dirs,
    oldPolicy,
    newData,
  };
  writeRootFile(sys, MIGRATE_MARKER, `${JSON.stringify(marker, null, 2)}\n`, 0o600);
  note(
    sys,
    `Copied ${stats.files} files (${stats.secrets} secret files at 0600), ${stats.dirs} folders and ${stats.links} links to ${to.name}.`,
  );
  for (const s of stats.skipped) note(sys, `  skipped: ${s}`);
  for (const r of notCopied)
    note(
      sys,
      `  not copied (not one of the Guildwise app's own clones in ${ownClones}): ${r} -- clone it fresh as ${to.name}`,
    );
  note(
    sys,
    `Sudo is off for ${to.name} (your sealed sudo password was not copied): \`${adminHint(L, ['sudo', 'on'])}\` if you want it, then run \`${runnerCmd(sys, L, to, 'setup')}\`.`,
  );
  disableOldService(sys, from);
  if (Array.isArray(policy.signingKeys) && policy.signingKeys.length > 0)
    note(
      sys,
      `  release signing key files are never moved: add them again as the app user (\`${runnerCmd(sys, L, to, 'signing add-key')}\`)`,
    );
  note(sys, `Redo these logins as ${to.name}:`);
  for (const l of loginsToRedo(sys, to, L)) note(sys, `  ${l}`);
  note(
    sys,
    `Then start the Guildwise app as ${to.name}, and after its first good start run: ${adminHint(L, ['migrate-user', '--finish'])}`,
  );
  return { stats, marker };
}

/** The old current-user service: the systemd user unit or the LaunchAgent of the 1.10.0 installer. */
function oldServiceEnabled(sys, from) {
  const candidates =
    sys.platform === 'darwin'
      ? [path.posix.join(from.home, 'Library/LaunchAgents/com.guildwisehq.runner.plist')]
      : [path.posix.join(from.home, '.config/systemd/user/default.target.wants/aom-runner.service')];
  return candidates.find((c) => fs.lstatSync(P(sys, c), { throwIfNoEntry: false })) || null;
}

function oldServiceHint(sys, from) {
  return sys.platform === 'darwin'
    ? `As ${from.name}: launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.guildwisehq.runner.plist && mv ~/Library/LaunchAgents/com.guildwisehq.runner.plist ~/com.guildwisehq.runner.plist.disabled`
    : `As ${from.name}: systemctl --user disable --now aom-runner`;
}

/** Stops and disables the old user's runner service, so it does not start again with the same token. */
function disableOldService(sys, from) {
  const r =
    sys.platform === 'darwin'
      ? mustRun(sys, 'launchctl', ['bootout', `gui/${from.uid}/com.guildwisehq.runner`], { allowFail: true })
      : mustRun(sys, 'systemctl', ['--user', '-M', `${from.name}@`, 'disable', '--now', 'aom-runner'], {
          allowFail: true,
        });
  const still = oldServiceEnabled(sys, from);
  if (r.code === 0 && !still) note(sys, `Stopped and disabled ${from.name}'s old Guildwise app service.`);
  else
    note(
      sys,
      `Disable ${from.name}'s old Guildwise app service now (it would start again at the next login). ${oldServiceHint(sys, from)}`,
    );
}

function ensureParents(sys, u, abs) {
  const rel = path.posix.relative(u.home, path.posix.dirname(abs));
  let cur = u.home;
  for (const part of rel.split('/').filter(Boolean)) {
    cur = path.posix.join(cur, part);
    if (!fs.existsSync(P(sys, cur))) ensureOwnedDir(sys, cur, u, 0o700);
  }
}

function migrateFinish(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const MIGRATE_MARKER = L.migrateMarker;
  const text = fs.existsSync(P(sys, MIGRATE_MARKER)) ? readOwnedFile(sys, MIGRATE_MARKER, 0) : null;
  if (!text) throw new AdminError('no migration is waiting to be finished');
  const m = JSON.parse(text);
  const from = requireUser(sys, m.from);
  const to = requireUser(sys, m.to);
  if (L.instance && to.name !== L.user)
    throw new AdminError(`the waiting migration is into ${to.name}, not instance ${L.instance}`);
  const startedAt = Date.parse(m.startedAt);
  let good = false;
  for (const dir of pairingDirs(sys, to, m.newData)) {
    let s;
    try {
      s = JSON.parse(readOwnedFile(sys, path.posix.join(dir, 'status.json'), to.uid) || 'null');
    } catch {
      s = null;
    }
    if (s && s.connected === true && Date.parse(s.updatedAt) > startedAt) good = true;
  }
  if (!good)
    throw new AdminError(
      `the Guildwise app has not started well as ${to.name} yet (no connected status since ${m.startedAt}); start it, check the Computers page, then run --finish again`,
    );
  const enabled = oldServiceEnabled(sys, from);
  if (enabled)
    throw new AdminError(
      `${from.name}'s old Guildwise app service is still enabled (${enabled}): it would start again with the same token. ${oldServiceHint(sys, from)}, then run --finish again`,
    );
  const removed = [];
  // removed with the old user's own rights (runuser / sudo -u), so a path swapped for a symlink cannot make root delete
  // anything that user could not delete anyway
  const rm = (abs) => {
    const rel = path.posix.relative(from.home, abs);
    if (rel.startsWith('..') || path.posix.isAbsolute(rel) || !SAFE_ABS_RE.test(abs)) return;
    assertNoSymlinkBelow(sys, from.home, abs);
    const st = fs.lstatSync(P(sys, abs), { throwIfNoEntry: false });
    if (!st) return;
    const args = ['rm', '-rf', '--', P(sys, abs)];
    if (sys.platform === 'darwin') mustRun(sys, 'sudo', ['-u', from.name, '--', '/bin/rm', ...args.slice(1)]);
    else mustRun(sys, 'runuser', ['-u', from.name, '--', ...args]);
    removed.push(abs);
  };
  for (const dir of m.oldDataDirs || []) {
    // config.json holds the runner token; secrets/ the sealed sudo password, the runner key, Claude and git credentials
    rm(path.posix.join(dir, 'config.json'));
    rm(path.posix.join(dir, 'secrets'));
  }
  rm(m.oldPolicy);
  if (!sys.dryRun) fs.rmSync(P(sys, MIGRATE_MARKER), { force: true });
  note(sys, `Removed ${from.name}'s copies of the Guildwise app's secrets:`);
  for (const r of removed) note(sys, `  ${r}`);
  note(
    sys,
    `Your own logins in ${from.home} (~/.claude, ~/.config/gh) were not touched; log out of them if only the Guildwise app used them.`,
  );
  return { removed };
}

// ----------------------------------------------------------------------------------------------- verify

/**
 * [rv6-1] The admin tools (and the rootless Docker binaries) and every parent up to / are root-owned and not writable by
 * group or others; no sudoers rule names the runner; root's PATH (and sudo's secure_path) never reaches into the
 * runner's HOME.
 */
function verifyInstall(sys, opts = {}) {
  const problems = [];
  const rootUid = opts.rootUid ?? sys.rootUid ?? 0;
  // `tree`: the root-owned folder being walked. A root-owned link inside it that stays inside it is part of the tree (the
  // Node tarball's bin/npm, bin/npx and bin/corepack): a link's own mode is always 777 and means nothing, its target is
  // walked and checked on its own. A link that leaves the tree, dangles, or is a parent of the tools folder is a problem.
  const checkNode = (abs, mustExist, tree = null) => {
    const st = fs.lstatSync(P(sys, abs), { throwIfNoEntry: false });
    if (!st) {
      if (mustExist) problems.push(`${abs} is missing`);
      return null;
    }
    if (st.isSymbolicLink()) {
      if (st.uid !== rootUid) problems.push(`${abs} is not owned by root`);
      if (!tree) problems.push(`${abs} is a symlink`);
      else if (!linkStaysInside(sys, abs, tree))
        problems.push(`${abs} is a symlink that leads out of ${tree}`);
      return st;
    }
    if (st.uid !== rootUid) problems.push(`${abs} is not owned by root`);
    if (st.mode & 0o022)
      problems.push(`${abs} is writable by group or others (mode ${(st.mode & 0o777).toString(8)})`);
    return st;
  };
  const L = opts.L || DEFAULT_LAYOUT;
  let cur = L.toolsDir;
  const parents = [];
  while (cur !== '/') {
    parents.unshift(cur);
    cur = path.posix.dirname(cur);
  }
  parents.unshift('/');
  for (const p of parents) checkNode(p, true);
  const walk = (abs, tree) => {
    const st = checkNode(abs, true, abs === tree ? null : tree);
    if (st?.isDirectory()) for (const n of fs.readdirSync(P(sys, abs))) walk(path.posix.join(abs, n), tree);
  };
  for (const f of ['guildwise-admin', 'node']) {
    const top = path.posix.join(L.toolsDir, f);
    walk(top, top);
  }
  if (fs.existsSync(P(sys, L.dockerDir))) walk(L.dockerDir, L.dockerDir);
  const u = lookupUser(sys, opts.user || L.user);
  // 1.10.0 has no sudoers rule for a runner: anything left is reported (cleanup-legacy removes ours)
  const runnerName = u ? u.name : L.user;
  try {
    for (const n of fs.readdirSync(P(sys, '/etc/sudoers.d')))
      if (n === runnerName || n.startsWith(`${runnerName}_`) || n.startsWith(`${runnerName}-`))
        problems.push(
          `/etc/sudoers.d/${n} gives the Guildwise app sudo (run \`${adminHint(L, ['cleanup-legacy'])}\`)`,
        );
  } catch {
    // no drop-in folder
  }
  // the merge-check unit belongs to every Linux runner unit (`fix merge-check-unit` on a computer installed before it)
  if (
    sys.platform !== 'darwin' &&
    fs.existsSync(P(sys, L.systemdUnit)) &&
    !fs.existsSync(P(sys, L.mergeCheckUnit))
  )
    problems.push(`${L.mergeCheckUnit} is missing (run \`${adminHint(L, ['fix', 'merge-check-unit'])}\`)`);
  // the short command (missing is fine: an older install or WSL); ours must stay root's and read-only
  const cmd = shortCommandPath(L);
  const cmdSt = lstatOf(sys, cmd);
  if (cmdSt && markerUser(sys, cmd) === L.user) {
    if (cmdSt.uid !== rootUid) problems.push(`${cmd} is not owned by root (run setup again)`);
    if (cmdSt.mode & 0o022)
      problems.push(
        `${cmd} is writable by group or others (mode ${(cmdSt.mode & 0o777).toString(8)}; run setup again)`,
      );
  }
  if (u) {
    const pathVars = [sys.env.PATH || '', ...securePaths(sys)];
    for (const v of pathVars)
      for (const entry of v.split(':').filter(Boolean))
        if (entry === u.home || entry.startsWith(`${u.home}/`))
          problems.push(`root's PATH includes the app user's HOME (${entry})`);
  }
  for (const p of problems) sys.err(`problem: ${p}`);
  if (problems.length === 0)
    note(sys, "The root-owned tools, the sudoers drop-ins and root's PATH are as they should be.");
  return problems;
}

/**
 * Does the link at `abs` stay inside `tree` the way the kernel resolves it, at EVERY hop (REVIEW B1)? Each hop's target may
 * use `..` only as leading segments, is resolved from the link's physical folder, must land inside the tree's real path,
 * and may pass through no directory link on the way (only its last component may be a link: the next hop). An absolute
 * target must name a path inside `tree` with no `..`. A hop that leaves the tree, even to come back later, a dangling
 * chain, or a loop is refused.
 */
function linkStaysInside(sys, abs, tree) {
  const posix = path.posix;
  let baseReal;
  let cur;
  try {
    baseReal = fs.realpathSync.native(P(sys, tree));
    cur = posix.join(fs.realpathSync.native(posix.dirname(P(sys, abs))), posix.basename(abs));
  } catch {
    return false;
  }
  const inside = (p) => p === baseReal || p.startsWith(`${baseReal}/`);
  if (!inside(cur)) return false;
  for (let hop = 0; hop < 40; hop++) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (!st.isSymbolicLink()) return true;
    const target = fs.readlinkSync(cur);
    const seg = target.split('/').filter((x) => x !== '' && x !== '.');
    let next;
    if (posix.isAbsolute(target)) {
      if (seg.includes('..')) return false;
      const t = `/${seg.join('/')}`;
      if (t !== tree && !t.startsWith(`${tree}/`)) return false;
      next = posix.join(baseReal, posix.relative(tree, t));
    } else {
      const firstReal = seg.findIndex((x) => x !== '..');
      if (firstReal !== -1 && seg.slice(firstReal).includes('..')) return false;
      // the folder of `cur` is physical (checked below for every hop), so leading `..` resolve exactly as the kernel does
      next = posix.join(posix.dirname(cur), ...seg);
    }
    if (!inside(next)) return false;
    const parts = posix.relative(baseReal, next).split('/').filter(Boolean);
    let p = baseReal;
    for (let k = 0; k < parts.length - 1; k++) {
      p = posix.join(p, parts[k]);
      try {
        if (fs.lstatSync(p).isSymbolicLink()) return false;
      } catch {
        return false;
      }
    }
    cur = next;
  }
  return false;
}

function securePaths(sys) {
  const out = [];
  const dropIn = P(sys, '/etc/sudoers.d');
  const files = ['/etc/sudoers'];
  try {
    for (const n of fs.readdirSync(dropIn))
      if (!n.includes('.') && !n.endsWith('~')) files.push(`/etc/sudoers.d/${n}`);
  } catch {
    // no drop-in folder
  }
  for (const f of files) {
    try {
      const text = fs.readFileSync(P(sys, f), 'utf8');
      for (const m of text.matchAll(/^\s*Defaults\s+secure_path\s*=\s*"?([^"\n]+)"?/gm)) out.push(m[1]);
    } catch {
      // not readable: nothing to check
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------- apply (installer flags)

function envFlag(env, name) {
  const v = env[`GUILDWISE_${name}`];
  return v === undefined || v === '' ? undefined : v;
}

/**
 * The installer's non-interactive form (R20 "Non-interactive"): the same flags as `guildwise-runner setup`, root half
 * only. Always cleans up what 1.10.0 removed first. `--yes` alone gives the safest values: a dedicated user, no Docker.
 */
async function apply(sys, o) {
  const env = sys.env || {};
  const runnerUser = o['runner-user'] || envFlag(env, 'RUNNER_USER') || (o.yes ? 'dedicated' : undefined);
  const docker = o.docker || envFlag(env, 'DOCKER') || 'none';
  const accept = o['accept-root-equivalent'] || envFlag(env, 'ACCEPT_ROOT_EQUIVALENT') === '1';
  const acceptShared = o['accept-shared-daemon'] || envFlag(env, 'ACCEPT_SHARED_DAEMON') === '1';
  if (!['dedicated', 'current'].includes(runnerUser || ''))
    throw new AdminError(
      '--runner-user dedicated|current is required (or --yes for --runner-user dedicated)',
    );
  if (!['rootless', 'host', 'shared', 'none'].includes(docker))
    throw new AdminError('--docker must be rootless, host, shared or none');
  if (docker === 'host' && !accept) throw new AdminError('--docker host needs --accept-root-equivalent');
  if (docker === 'shared' && !acceptShared)
    throw new AdminError('--docker shared needs --accept-shared-daemon');
  const L = o.L || DEFAULT_LAYOUT;
  if (L.instance && runnerUser !== 'dedicated')
    throw new AdminError('--instance needs its own app user (--runner-user dedicated, or --yes)');
  let user = L.user;
  if (runnerUser === 'dedicated') {
    userCreate(sys, { L });
    serviceInstall(sys, {
      L,
      runnerRoot: o['runner-root'],
      caFile: o['ca-file'],
      start: o.start,
      mergeCheckCpu: o['merge-check-cpu'],
      mergeCheckMemory: o['merge-check-memory'],
    });
    // never fatal: a file of that name that is not ours stays as it is (commandInstall said so), and a folder the runner
    // could write gets no command; the full command still works in both cases
    try {
      commandInstall(sys, { L });
    } catch (e) {
      if (!(e instanceof AdminError)) throw e;
      note(sys, `No short command: ${e.message}`);
    }
  } else {
    user = o.user || sys.env.SUDO_USER;
    if (!user) throw new AdminError('with --runner-user current, name the user: --user <name>');
    note(
      sys,
      `Keeping the current user ${user}: the Guildwise app refuses to start while that user is root-equivalent, unless accepted.`,
    );
  }
  cleanupLegacy(sys, { L, user, dataDir: o['data-dir'] });
  dockerSet(sys, docker, {
    L,
    user,
    acceptRootEquivalent: accept,
    acceptSharedDaemon: acceptShared,
    desktopSocket: o['desktop-socket'],
    dockerSocket: o['docker-socket'],
  });
}

// ----------------------------------------------------------------------------------------------- desktop app

/** Progress files for the desktop app: root-owned folder, names the app chose from a fixed alphabet only. */
const PROGRESS_DIR = '/var/run/guildwise-app';
const PROGRESS_NAME_RE = /^[a-z0-9]{16,40}$/;

/**
 * `--progress-file <name>`: JSON lines appended to PROGRESS_DIR/<name>.jsonl (0644, created with O_EXCL|O_NOFOLLOW), so
 * the app can follow a batch it started. Root never writes to a path the person chose. Returns a writer (a no-op
 * without the option).
 */
function openProgress(sys, name) {
  if (name === undefined) return () => {};
  if (!PROGRESS_NAME_RE.test(String(name)))
    throw new AdminError('--progress-file must be 16-40 of a-z and 0-9', 64);
  if (sys.dryRun) return (rec) => note(sys, `would report progress ${JSON.stringify(rec)}`);
  const dir = P(sys, PROGRESS_DIR);
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || st.isSymbolicLink()))
    throw new AdminError(`${PROGRESS_DIR} is not a directory`);
  if (!st) {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o755 });
    fs.mkdirSync(dir, { mode: 0o755 });
  }
  const dfd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow());
  try {
    sys.fchown(dfd, 0, 0);
    fs.fchmodSync(dfd, 0o755);
  } finally {
    fs.closeSync(dfd);
  }
  const fd = fs.openSync(
    path.join(dir, `${name}.jsonl`),
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | noFollow(),
    0o644,
  );
  sys.fchown(fd, 0, 0);
  fs.fchmodSync(fd, 0o644);
  return (rec) => fs.writeSync(fd, `${JSON.stringify(rec)}\n`);
}

/** The administrator fixes of the shared fix registry (`runAs: 'admin'`); anything else is refused (exit 64). */
const ADMIN_FIX_IDS = ['userns-bwrap', 'set-up-docker', 'merge-check-unit'];

function bwrapProfileText(L) {
  const name = `${L.user}-bwrap`;
  return [
    '# Written by guildwise-admin (fix userns-bwrap): the root-owned bubblewrap may create user namespaces for the',
    "# agents' sandbox (Ubuntu 24.04+ restricts them).",
    'abi <abi/4.0>,',
    'include <tunables/global>',
    '',
    `profile ${name} /usr/bin/bwrap flags=(unconfined) {`,
    '  userns,',
    '',
    `  include if exists <local/${name}>`,
    '}',
    '',
  ].join('\n');
}

function fixUsernsBwrap(sys, L) {
  const flag = readSystemFile(sys, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns').trim();
  if (flag !== '1') return 'User namespaces are not restricted on this computer: nothing to change.';
  const st = fs.lstatSync(P(sys, '/usr/bin/bwrap'), { throwIfNoEntry: false });
  if (!st || !st.isFile()) throw new AdminError('bubblewrap is not installed at /usr/bin/bwrap.');
  if (!isTestOwner(sys, st.uid) && st.uid !== 0) throw new AdminError('/usr/bin/bwrap is not owned by root.');
  const profile = `/etc/apparmor.d/${L.user}-bwrap`;
  writeRootFile(sys, profile, bwrapProfileText(L), 0o644);
  mustRun(sys, 'apparmor_parser', ['-r', profile]);
  return 'The private space can now be created.';
}

/**
 * `fix <id...>`: the administrator half of the one fix registry. Every id is checked first (an unknown one: exit 64,
 * nothing run); then every fix runs, also after one failed, and prints one JSON result line.
 */
function adminFix(sys, ids, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const progress = opts.progress || (() => {});
  if (ids.length === 0) throw new AdminError('name at least one fix', 64);
  const unknown = ids.filter((id) => !ADMIN_FIX_IDS.includes(id));
  if (unknown.length) throw new AdminError(`not an administrator fix: ${unknown.join(', ')}`, 64);
  const results = [];
  for (const id of ids) {
    progress({ step: id, status: 'running', detail: '' });
    let r;
    try {
      const detail =
        id === 'userns-bwrap'
          ? fixUsernsBwrap(sys, L)
          : id === 'merge-check-unit'
            ? fixMergeCheckUnit(sys, L, opts)
            : (dockerSet(sys, 'rootless', { L }), "The agents' private Docker is set up.");
      r = { id, ok: true, detail };
    } catch (e) {
      r = { id, ok: false, detail: String(e && e.message ? e.message : e).slice(0, 500) };
    }
    results.push(r);
    progress({ step: id, status: r.ok ? 'ok' : 'failed', detail: r.detail });
    sys.out(JSON.stringify(r));
  }
  return results;
}

/** The runner's own command line, run as the runner user (root never runs runner-tree code as root). */
function asRunner(sys, u, args) {
  const bin = path.posix.join(u.home, '.local/bin/guildwise-runner');
  checkSafeAbs(bin, 'the Guildwise app command');
  return sys.platform === 'darwin'
    ? { cmd: 'sudo', args: ['-u', u.name, '-H', '--', bin, ...args] }
    : { cmd: 'runuser', args: ['-u', u.name, '--', bin, ...args] };
}

/** `fix --needed`: the admin fixes the runner's own `doctor --json` names on failing lines (read as data only). */
function adminFixNeeded(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const u = requireUser(sys, L.user);
  const c = asRunner(sys, u, ['doctor', '--json']);
  const r = sys.run(c.cmd, c.args, { timeoutMs: 180000 });
  let report;
  try {
    report = JSON.parse(String(r.stdout || ''));
  } catch {
    throw new AdminError('the Guildwise app did not return its checks');
  }
  const ids = [];
  for (const rec of Array.isArray(report && report.checks) ? report.checks : []) {
    if (!rec || !['failed', 'needs_you'].includes(rec.state)) continue;
    if (ADMIN_FIX_IDS.includes(rec.fixId) && !ids.includes(rec.fixId)) ids.push(rec.fixId);
  }
  if (ids.length === 0) {
    note(sys, 'No administrator fix is needed.');
    return [];
  }
  return adminFix(sys, ids, opts);
}

/** `service start|stop|restart` of the dedicated runner's system service. */
function serviceControl(sys, verb, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  if (!['start', 'stop', 'restart'].includes(verb)) throw new AdminError('service start|stop|restart', 64);
  if (sys.platform === 'darwin') {
    const target = `system/${L.launchdLabel}`;
    if (verb === 'stop') mustRun(sys, 'launchctl', ['bootout', target], { allowFail: true });
    else {
      if (verb === 'start')
        mustRun(sys, 'launchctl', ['bootstrap', 'system', L.launchdPlist], { allowFail: true });
      mustRun(sys, 'launchctl', ['kickstart', '-k', target]);
    }
  } else {
    mustRun(sys, 'systemctl', [verb, L.service]);
    // PartOf already carries stop and restart; done here too so start and an older systemd behave the same. A computer
    // installed before the merge check has no such unit: `fix merge-check-unit` adds it.
    if (fs.existsSync(P(sys, L.mergeCheckUnit)))
      mustRun(sys, 'systemctl', [verb, L.mergeCheckService], { allowFail: true });
  }
  note(sys, `Guildwise app service: ${verb} done.`);
}

/** The person's app link file (read by the desktop app). */
function operatorLinkPath(sys, op, L) {
  const file = `app-link${L.instance ? `-${L.instance}` : ''}.json`;
  return sys.platform === 'darwin'
    ? path.posix.join(op.home, 'Library/Application Support/Guildwise', file)
    : path.posix.join(op.home, '.config/guildwise', file);
}

/** Creates the missing folders from `u.home` down to `dir` as `u` (0700); existing ones are left as they are. */
function ensureUserDirs(sys, u, dir) {
  assertNoSymlinkBelow(sys, u.home, dir);
  let cur = u.home;
  for (const part of path.posix.relative(u.home, dir).split('/').filter(Boolean)) {
    cur = path.posix.join(cur, part);
    if (!fs.existsSync(P(sys, cur))) ensureOwnedDir(sys, cur, u, 0o700);
  }
}

async function freePort(sys) {
  if (typeof sys.portFree !== 'function') {
    const net = require('node:net');
    sys.portFree = (port) =>
      new Promise((resolve) => {
        const s = net.createServer();
        s.once('error', () => resolve(false));
        s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
      });
  }
  for (let port = 47700; port <= 47799; port++) if (await sys.portFree(port)) return port;
  throw new AdminError('no free port for the app link between 47700 and 47799');
}

/**
 * `app-link --for-user <name>`: a new token for the desktop app of <name>. The runner keeps only its SHA-256
 * (`<data root>/app-link.json`, runner user, 0600); the person gets the token (their own file, 0600). Running it again
 * rotates the token. The service is restarted so the runner starts the app API on the port.
 */
async function appLink(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const u = requireUser(sys, L.user);
  if (opts.stdout && opts.forUser) throw new AdminError('give --for-user or --stdout, not both', 64);
  // --stdout: the Windows app, which runs this through `wsl.exe -u root` and keeps the link in its own Windows profile
  // (the person has no account inside the runner's distribution)
  const op = opts.stdout ? null : requireUser(sys, checkUserName(opts.forUser));
  if (op && op.uid === 0) throw new AdminError('--for-user must be a person, not root');
  let port = opts.port === undefined ? undefined : Number(opts.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 47700 && port <= 47799))
    throw new AdminError('--port must be between 47700 and 47799', 64);
  if (port === undefined) port = await freePort(sys);
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenSha256 = crypto.createHash('sha256').update(token).digest('hex');
  const dataRoot = runnerDataRoot(u, opts.dataDir);
  ensureUserDirs(sys, u, dataRoot);
  // A6: the one safety choice of a new computer. Only the first link of this runner opens it (a stat, not a read of
  // runner-owned content); a rotation or a re-link never does. The runner closes it when used, after 7 days, when any
  // approval passkey exists or when its policy already holds a profile.
  const firstLink = !fs.existsSync(P(sys, path.posix.join(dataRoot, 'app-link.json')));
  const operator = op ? op.name : 'windows';
  const runnerFile = { version: 1, tokenSha256, operator, port, createdAt: sys.now().toISOString() };
  // The ticket is root's (0644, one link): the runner accepts no other, so the runner user cannot make one itself.
  if (opts.firstChoice && firstLink)
    writeUserFile(
      sys,
      { name: 'root', uid: 0, gid: 0, home: u.home },
      path.posix.join(dataRoot, 'safety-first-choice.json'),
      `${JSON.stringify({ version: 1, createdAt: sys.now().toISOString() })}\n`,
      0o644,
    );
  writeUserFile(sys, u, path.posix.join(dataRoot, 'app-link.json'), `${JSON.stringify(runnerFile)}\n`, 0o600);
  const opFile = { version: 1, port, token, instance: L.instance };
  if (op) {
    const linkPath = operatorLinkPath(sys, op, L);
    ensureUserDirs(sys, op, path.posix.dirname(linkPath));
    writeUserFile(sys, op, linkPath, `${JSON.stringify(opFile)}\n`, 0o600);
  }
  note(sys, `Linked the desktop app of ${operator} to the Guildwise app on this computer (port ${port}).`);
  if (opts.restart !== false) serviceControl(sys, 'restart', { L });
  // the one line the Windows app reads (only to the pipe of the process that asked)
  if (!op) sys.out(JSON.stringify(opFile));
}

/** `pair --server <url> --code <code>`: the runner's own pairing, run as the runner user. The code is never printed. */
function adminPair(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const server = String(opts.server || '');
  const code = String(opts.code || '').trim();
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(?:\/[A-Za-z0-9._~/-]*)?$/.test(server))
    throw new AdminError('--server must be an http(s) address', 64);
  if (!/^[A-Za-z0-9-]{4,20}$/.test(code)) throw new AdminError('--code is not a pairing code', 64);
  const u = requireUser(sys, L.user);
  const c = asRunner(sys, u, ['pair', '--server', server, '--code', code]);
  const r = sys.run(c.cmd, c.args, { timeoutMs: 120000 });
  if (r.code !== 0) throw new AdminError('pairing failed: the code may be wrong or used up');
  note(sys, 'Paired.');
}

// ----------------------------------------------------------------------------------------------- uninstall

const UNINSTALL_WORD = 'UNINSTALL';
const LOSE_WORK_WORD = 'LOSE WORK';
/** Set inside an agent's session (the runner's shell and its sandbox): an agent never starts an uninstall. */
const AGENT_ENV = ['AOM_SHIFT_ID', 'AOM_SHIFT_TOKEN', 'AOM_IPC_SOCKET', 'AOM_SESSIONS_DIR', 'AOM_SCRATCH'];
/** The `saved work <ISO time>` stashes of the runner (SAVED_WORK_RE in apps/runner/src/devops/saved-work.ts). */
const SAVED_WORK_RE = /saved work \d{4}-\d{2}-\d{2}T/;
/** Tool leftovers of an interrupted update in the top-level tools folder (always this runner's own when no instance). */
const TOOL_LEFTOVERS = ['docker', 'node.new', 'node.old', 'docker.new', 'docker.old'];
/** Folders a runner's home may never be (a broken user record must not make root delete one). */
const NEVER_HOME = ['/', '/home', '/Users', '/var', '/root', '/usr', '/etc', '/opt', '/tmp'];
const GENERAL_PROGRAMS =
  'Homebrew, Node.js, git, gh, Claude Code, Docker Engine or Docker Desktop, the Xcode command line tools and every other program you installed';

function isRunnerUserName(name) {
  return name === RUNNER_USER || String(name || '').startsWith(`${RUNNER_USER}-`);
}

function uninstallRecordPath(L) {
  return `${STATE_DIR}/uninstall${L.instance ? `-${L.instance}` : ''}.json`;
}

/** Every account name on this computer (`getent passwd`, `dscl . -list /Users`). */
function listUserNames(sys) {
  const r =
    sys.platform === 'darwin'
      ? mustRun(sys, 'dscl', ['.', '-list', '/Users'], { readOnly: true, allowFail: true })
      : mustRun(sys, 'getent', ['passwd'], { readOnly: true, allowFail: true });
  if (r.code !== 0) return [];
  return r.stdout
    .split('\n')
    .map((l) => (sys.platform === 'darwin' ? l.trim().split(/\s+/)[0] : l.split(':')[0]))
    .filter((n) => n && USER_RE.test(n));
}

function lstatOf(sys, abs) {
  return fs.lstatSync(P(sys, abs), { throwIfNoEntry: false }) || null;
}

/** The other runners on this computer: their users, their tools folders and their services (data only). */
function otherRunners(sys, L, self) {
  const others = new Set();
  for (const n of listUserNames(sys)) if (isRunnerUserName(n) && n !== self) others.add(n);
  const real = P(sys, ADMIN_DIR);
  for (const n of fs.existsSync(real) ? fs.readdirSync(real) : [])
    if (INSTANCE_RE.test(n) && !RESERVED_INSTANCES.includes(n) && n !== L.instance) {
      const st = lstatOf(sys, `${ADMIN_DIR}/${n}`);
      if (st && st.isDirectory()) others.add(`${RUNNER_USER}-${n}`);
    }
  const units = sys.platform === 'darwin' ? '/Library/LaunchDaemons' : '/etc/systemd/system';
  const unitRe =
    sys.platform === 'darwin'
      ? /^com\.guildwisehq\.runner(?:\.([a-z0-9-]+))?\.plist$/
      : /^guildwise-runner(?:-([a-z0-9-]+))?\.service$/;
  for (const f of fs.existsSync(P(sys, units)) ? fs.readdirSync(P(sys, units)) : []) {
    const m = unitRe.exec(f);
    if (!m || (m[1] || '').endsWith('merge-check')) continue;
    const n = m[1] ? `${RUNNER_USER}-${m[1]}` : RUNNER_USER;
    if (n !== self) others.add(n);
  }
  return [...others].sort();
}

/** The processes above this one, up to pid 1 (`/proc/<pid>/status` on Linux, `ps` on macOS). */
function realAncestors() {
  const out = [];
  let pid = process.ppid;
  for (let i = 0; i < 64 && pid > 1; i++) {
    let ppid = 0;
    let uid = -1;
    if (process.platform === 'linux') {
      let text = '';
      try {
        text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      } catch {
        break;
      }
      ppid = Number((/^PPid:\s*(\d+)/m.exec(text) || [])[1] || 0);
      uid = Number((/^Uid:\s*(\d+)/m.exec(text) || [])[1] ?? -1);
    } else {
      const r = childProcess.spawnSync('/bin/ps', ['-o', 'ppid=,uid=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { PATH: SAFE_PATH },
      });
      const f = String(r.stdout || '')
        .trim()
        .split(/\s+/);
      if (f.length < 2) break;
      ppid = Number(f[0]);
      uid = Number(f[1]);
    }
    out.push({ pid, uid });
    pid = ppid;
  }
  return out;
}

/**
 * Who may start an uninstall: root, obtained by an administrator. Never the runner user (through sudo, pkexec or doas,
 * or as a process below one of its processes), never an agent's session, never without a terminal to confirm on.
 */
function uninstallGuards(sys, dryRun) {
  if (sys.uid() !== 0)
    throw new AdminError(
      `uninstall needs root, also with --dry-run: run it as \`sudo ${SELF_PATH} uninstall ...\` with the administrator's password.`,
      2,
    );
  const env = sys.env || {};
  const agent = AGENT_ENV.filter((k) => env[k] !== undefined && env[k] !== '');
  if (agent.length)
    throw new AdminError(
      `uninstall refuses to run inside an agent's session (${agent.join(', ')} set): run it yourself in a terminal.`,
      2,
    );
  const runnerUids = new Set();
  for (const n of listUserNames(sys).filter(isRunnerUserName)) {
    const u = lookupUser(sys, n);
    if (u) runnerUids.add(u.uid);
  }
  for (const k of ['SUDO_USER', 'DOAS_USER'])
    if (env[k] && isRunnerUserName(env[k]))
      throw new AdminError(`uninstall refuses the app user ${env[k]}: an administrator must run it.`, 2);
  for (const k of ['SUDO_UID', 'PKEXEC_UID'])
    if (env[k] !== undefined && env[k] !== '' && runnerUids.has(Number(env[k])))
      throw new AdminError(
        `uninstall refuses the app user (uid ${env[k]}): an administrator must run it.`,
        2,
      );
  const ancestors = typeof sys.ancestors === 'function' ? sys.ancestors() : [];
  const theirs = ancestors.find((a) => runnerUids.has(a.uid));
  if (theirs)
    throw new AdminError(
      `uninstall refuses to run below a process of an app user (pid ${theirs.pid}): an administrator must run it.`,
      2,
    );
  if (!dryRun && !(typeof sys.isTTY === 'function' && sys.isTTY()))
    throw new AdminError(
      'uninstall asks you to confirm by typing: run it in a terminal (or use --dry-run to see the list).',
      2,
    );
}

/** Runs git as `u` (never as root: a repository's config can start programs) with fsmonitor and hooks off. */
function gitAs(sys, u, repo, args) {
  const git = ['git', '-C', P(sys, repo), '-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', ...args];
  const r =
    sys.platform === 'darwin'
      ? sys.run('sudo', ['-u', u.name, '-H', '--', ...git], { timeoutMs: 30000 })
      : sys.run('runuser', ['-u', u.name, '--', ...git], { timeoutMs: 30000 });
  if (r.code !== 0) throw new AdminError(`git ${args[0]} failed in ${repo}`);
  return String(r.stdout || '');
}

/** The number of changed or untracked paths of `git status --porcelain -z` (a rename or copy names two paths). */
function countDirty(text) {
  const parts = String(text).split('\0');
  let n = 0;
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    n++;
    if (e[0] === 'R' || e[0] === 'C') i++;
  }
  return n;
}

const CLONE_WALK_SKIP = new Set(['node_modules', 'dist', 'vendor']);

/**
 * The git folders under `abs`, found the way the runner's repository scan finds clones: a folder with `.git` stops the
 * walk, otherwise up to three levels down; links are never followed, dot folders and build folders are skipped.
 * `gitFile` also accepts a `.git` file (a worktree).
 */
function gitDirsUnder(sys, abs, opts = {}, depth = 0, out = []) {
  const st = lstatOf(sys, abs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return out;
  const dotGit = lstatOf(sys, path.posix.join(abs, '.git'));
  if (dotGit && (dotGit.isDirectory() || (opts.gitFile && dotGit.isFile()))) {
    out.push(abs);
    return out;
  }
  if (depth >= 3) return out;
  for (const name of fs.readdirSync(P(sys, abs)).sort())
    if (!name.startsWith('.') && !CLONE_WALK_SKIP.has(name))
      gitDirsUnder(sys, path.posix.join(abs, name), opts, depth + 1, out);
  return out;
}

/** True when `abs` is `home` or below it (by path; links below are refused by the walk). */
function insideHome(home, abs) {
  const rel = path.posix.relative(home, abs);
  return !rel.startsWith('..') && !path.posix.isAbsolute(rel);
}

/** The repo roots of the runner's config files that lie inside its home (others are not the runner's to remove). */
function configRepoRoots(sys, u, dirs) {
  const out = [];
  for (const dir of dirs) {
    let cfg = {};
    try {
      cfg = JSON.parse(readOwnedFile(sys, path.posix.join(dir, 'config.json'), u.uid) || '{}');
    } catch {
      continue;
    }
    for (const r of Array.isArray(cfg && cfg.repoRoots) ? cfg.repoRoots : []) {
      const s = String(r);
      if (SAFE_ABS_RE.test(s) && insideHome(u.home, s)) out.push(path.posix.normalize(s));
    }
  }
  return out;
}

/** What only this computer holds: agents working, deploys running, commits not pushed, files not saved. */
function localWork(sys, ctx) {
  const work = { shifts: [], deploys: [], repos: [], unknown: [] };
  const u = ctx.user;
  if (!u || !lstatOf(sys, u.home)) return work;
  let dirs = [];
  if (ctx.dataRoot && lstatOf(sys, ctx.dataRoot)) {
    try {
      dirs = pairingDirs(sys, u, ctx.dataRoot);
    } catch (e) {
      work.unknown.push(`${ctx.dataRoot}: ${e.message}`);
      dirs = [ctx.dataRoot];
    }
    for (const dir of dirs) {
      const active = path.posix.join(dir, 'active-shifts');
      const st = lstatOf(sys, active);
      if (st && st.isDirectory())
        for (const f of fs.readdirSync(P(sys, active)).filter((n) => n.endsWith('.json'))) {
          let name = f.slice(0, -'.json'.length);
          try {
            const s = JSON.parse(readOwnedFile(sys, path.posix.join(active, f), u.uid) || '{}');
            const m = (s && s.msg) || {};
            const ref = m.cardRef || (m.card && m.card.ref) || m.ref;
            name = printable(`${ref || m.kind || 'shift'} (shift ${m.shiftId || name})`);
          } catch {
            // an unreadable file still names a shift
          }
          work.shifts.push(name);
        }
      try {
        const s = JSON.parse(readOwnedFile(sys, path.posix.join(dir, 'status.json'), u.uid) || '{}');
        if (
          typeof s.activeShifts === 'number' &&
          s.activeShifts > 0 &&
          Number.isInteger(s.pid) &&
          sys.pidAlive(s.pid)
        )
          work.shifts.push(`${s.activeShifts} shift(s) of the running Guildwise app (pid ${s.pid})`);
      } catch {
        // no status
      }
      const deploys = path.posix.join(dir, 'deploys');
      for (const run of lstatOf(sys, deploys) ? fs.readdirSync(P(sys, deploys)) : []) {
        const d = path.posix.join(deploys, run);
        if (lstatOf(sys, `${d}/started.json`) && !lstatOf(sys, `${d}/result.json`)) work.deploys.push(run);
      }
    }
  }
  const seen = new Set();
  const scan = (repo) => {
    if (seen.has(repo)) return;
    seen.add(repo);
    try {
      const ahead = [];
      for (const b of gitAs(sys, u, repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)) {
        const n = Number(
          gitAs(sys, u, repo, ['rev-list', '--count', `refs/heads/${b}`, '--not', '--remotes']).trim(),
        );
        if (n > 0) ahead.push({ branch: b, commits: n });
      }
      const dirty = countDirty(gitAs(sys, u, repo, ['status', '--porcelain', '-z', '--untracked-files=all']));
      const saved = gitAs(sys, u, repo, ['stash', 'list'])
        .split('\n')
        .filter((l) => SAVED_WORK_RE.test(l)).length;
      if (ahead.length || dirty || saved) work.repos.push({ path: repo, ahead, dirty, saved });
      for (const l of gitAs(sys, u, repo, ['worktree', 'list', '--porcelain']).split('\n')) {
        if (!l.startsWith('worktree ')) continue;
        let wt = l.slice('worktree '.length).trim();
        if (sys.root !== '/' && wt.startsWith(sys.root)) wt = `/${path.relative(sys.root, wt)}`;
        const rel = path.posix.relative(u.home, wt);
        if (wt !== repo && !rel.startsWith('..') && !path.posix.isAbsolute(rel) && lstatOf(sys, wt)) scan(wt);
      }
    } catch {
      work.unknown.push(repo);
    }
  };
  // the clones folder and the config's repo roots in the home (three levels, as the runner scans them), then each
  // pairing's card worktrees directly: a worktree whose main clone was not found is still checked
  const roots = [ctx.srcDir, ...configRepoRoots(sys, u, dirs)].filter((r) => r && insideHome(u.home, r));
  for (const root of [...new Set(roots)]) for (const repo of gitDirsUnder(sys, root)) scan(repo);
  for (const dir of dirs)
    for (const wt of gitDirsUnder(sys, path.posix.join(dir, 'worktrees'), { gitFile: true })) scan(wt);
  return work;
}

function hasLocalWork(w) {
  return w.shifts.length + w.deploys.length + w.repos.length + w.unknown.length > 0;
}

function printLocalWork(sys, w) {
  note(sys, 'Work that exists only on this computer:');
  for (const s of w.shifts) note(sys, `  Agent working: ${s}`);
  for (const d of w.deploys) note(sys, `  Deploy running: ${d}`);
  for (const r of w.repos) {
    const parts = r.ahead.map((a) => `branch ${a.branch} has ${a.commits} commit(s) not pushed`);
    if (r.dirty) parts.push(`${r.dirty} file(s) not saved`);
    if (r.saved) parts.push(`${r.saved} saved-work stash(es)`);
    note(sys, `  ${r.path}: ${parts.join('; ')}`);
  }
  for (const x of w.unknown) note(sys, `  Could not be checked (it may hold work): ${x}`);
}

/** Runs a removal with `u`'s own rights (runuser / sudo -u), never root's: a planted link cannot widen it. */
function rmAs(sys, u, abs, flags = '-rf') {
  // a program argument, never a shell word: spaces are fine (macOS "Application Support"), `..` and control characters not
  if (
    !path.posix.isAbsolute(abs) ||
    abs.split('/').includes('..') ||
    [...abs].some((ch) => ch.charCodeAt(0) < 32)
  )
    throw new AdminError(`not a plain absolute path: ${JSON.stringify(abs)}`);
  // the parents must be real folders; the last part may be a link, which rm removes and never follows
  assertNoSymlinkBelow(sys, u.home, path.posix.dirname(abs));
  if (!lstatOf(sys, abs)) return;
  if (sys.platform === 'darwin')
    mustRun(sys, 'sudo', ['-u', u.name, '--', '/bin/rm', flags, '--', P(sys, abs)]);
  else mustRun(sys, 'runuser', ['-u', u.name, '--', 'rm', flags, '--', P(sys, abs)]);
}

/** Removes a root-owned folder or file of an exact, fixed path (never a link: it is unlinked, never followed). */
function removeRootPath(sys, abs) {
  const st = lstatOf(sys, abs);
  if (!st) return;
  fs.rmSync(P(sys, abs), { recursive: st.isDirectory() && !st.isSymbolicLink(), force: true });
}

/** `rmdir` of a shared folder: only when it is empty. */
function removeIfEmpty(sys, abs) {
  const st = lstatOf(sys, abs);
  if (st && st.isDirectory() && fs.readdirSync(P(sys, abs)).length === 0) fs.rmdirSync(P(sys, abs));
}

/** Mount points at or below `abs` (`/proc/self/mountinfo`, field 5, octal escapes undone). */
function mountsBelow(sys, abs) {
  return readSystemFile(sys, '/proc/self/mountinfo')
    .split('\n')
    .map((l) =>
      (l.split(' ')[4] || '').replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(Number.parseInt(o, 8))),
    )
    .filter((mp) => mp === abs || mp.startsWith(`${abs}/`));
}

/** The dedicated runner's home: only a real folder named after the runner user, owned by it, with nothing mounted below. */
function removeRunnerHome(sys, L, u) {
  checkSafeAbs(u.home, "the app user's home");
  if (path.posix.basename(u.home) !== u.name || NEVER_HOME.includes(u.home) || !isRunnerUserName(u.name))
    throw new AdminError(`${u.home} does not look like the home of ${u.name}: not removed`);
  if (sys.platform === 'darwin' && u.home !== L.macHome)
    throw new AdminError(`${u.home} is not ${L.macHome}: not removed`);
  const st = lstatOf(sys, u.home);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new AdminError(`${u.home} is not a real folder: not removed`);
  if (st.uid !== u.uid && !isTestOwner(sys, st.uid))
    throw new AdminError(`${u.home} is not owned by ${u.name}: not removed`);
  const mounts = sys.platform === 'darwin' ? [] : mountsBelow(sys, u.home);
  if (mounts.length)
    throw new AdminError(
      `${mounts[0]} is still mounted inside ${u.home} (rootless Docker or a private space): run \`loginctl terminate-user ${u.name}\` or restart, then run uninstall again`,
    );
  // macOS: an agent of the user can still write into the folder while it is removed
  fs.rmSync(P(sys, u.home), {
    recursive: true,
    force: true,
    ...(sys.platform === 'darwin' ? { maxRetries: 5, retryDelay: 200 } : {}),
  });
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processesOf(sys, name) {
  return mustRun(sys, 'pgrep', ['-u', name], { readOnly: true, allowFail: true }).code === 0;
}

/** Program paths of macOS's own background programs: a process of the runner user counts as one only with these. */
const MAC_SYSTEM_PREFIXES = ['/usr/sbin/', '/usr/libexec/', '/System/'];

/**
 * The processes of `uid` (pid and program, never the arguments: `comm` is the command without them), or null when
 * `ps` could not run. `comm` is last, so a program path with spaces stays whole.
 */
function userProcesses(sys, uid) {
  const r = mustRun(sys, 'ps', ['-A', '-ww', '-o', 'pid=,uid=,comm='], { readOnly: true, allowFail: true });
  if (r.code !== 0) return null;
  const out = [];
  for (const line of String(r.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m && Number(m[2]) === uid) out.push({ pid: Number(m[1]), program: m[3] });
  }
  return out;
}

/** Strict: an absolute, normalised program path below /usr/sbin, /usr/libexec or /System (no list of names). */
function isMacSystemProcess(p) {
  const prog = String(p.program);
  return (
    prog === path.posix.normalize(prog) &&
    !/\p{Cc}/u.test(prog) &&
    MAC_SYSTEM_PREFIXES.some((pre) => prog.startsWith(pre))
  );
}

/** The program's name for a message: the file name of its first word only, so nothing after a space can show. */
function programName(p) {
  return printable(path.posix.basename(String(p.program).trim().split(/\s/)[0] || '') || '?').slice(0, 40);
}

/** The stop of the `processes` step: at most five processes by pid and name (those that block first), then advice. */
function stillRunningMessage(user, left) {
  const list = (left || [])
    .slice()
    .sort((a, b) => Number(isMacSystemProcess(a)) - Number(isMacSystemProcess(b)) || a.pid - b.pid);
  const shown = list.slice(0, 5).map((p) => `${p.pid} ${programName(p)}`);
  const more = list.length > 5 ? `, and ${list.length - 5} more` : '';
  return `Programs of ${user} are still running and would not stop${shown.length ? ` (${shown.join(', ')}${more})` : ''}. Restart the computer, then run uninstall again.`;
}

/** macOS: ends the user's launchd domain (launchd would start its agents again), then kills what is left. */
function endMacUser(sys, uid) {
  // no domain for a user that never logged in is normal: never a stop
  mustRun(sys, 'launchctl', ['bootout', `user/${uid}`], { allowFail: true });
  mustRun(sys, 'pkill', ['-KILL', '-u', String(uid)], { allowFail: true });
}

/** The pairings recorded in `pairings.json` (`{id, label, serverUrl}`), read as data. */
function readServers(sys, u, dataRoot) {
  let text = null;
  try {
    text = readOwnedFile(sys, path.posix.join(dataRoot, 'pairings.json'), u.uid);
  } catch {
    return [];
  }
  let index;
  try {
    index = JSON.parse(text || '{}');
  } catch {
    return [];
  }
  return (Array.isArray(index.pairings) ? index.pairings : [])
    .filter((p) => p && typeof p.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id))
    .map((p) => ({ id: p.id, label: printable(p.label || p.id), serverUrl: printable(p.serverUrl || '') }));
}

/** A runner-written string as one plain line for the administrator's terminal: control characters become `?`. */
function printable(v) {
  return String(v)
    .replace(/\p{Cc}/gu, '?')
    .slice(0, 200);
}

/** The person whose desktop app is linked to this runner (`operator` of `<data>/app-link.json`), or null. */
function readOperator(sys, u, dataRoot) {
  try {
    const rec = JSON.parse(readOwnedFile(sys, path.posix.join(dataRoot, 'app-link.json'), u.uid) || 'null');
    const op = rec && rec.operator;
    return typeof op === 'string' && USER_RE.test(op) && !isRunnerUserName(op) && op !== 'root' ? op : null;
  } catch {
    return null;
  }
}

/** The Docker Desktop sockets of the people on a Mac (`/Users/<p>/.docker/run/docker.sock`). */
function desktopSockets(sys) {
  const out = [];
  const users = P(sys, '/Users');
  for (const n of fs.existsSync(users) ? fs.readdirSync(users) : []) {
    const s = `/Users/${n}/.docker/run/docker.sock`;
    if (USER_RE.test(n) && DESKTOP_SOCKET_RE.test(s) && lstatOf(sys, s)) out.push(s);
  }
  return out;
}

/**
 * Everything one runner owns, in removal order. Each item is shown, then checked and removed on its own, so a second
 * run after an interruption starts at the first one still present. Paths are exact (L, constants, the user record).
 */
function uninstallPlan(sys, L, ctx) {
  const mac = sys.platform === 'darwin';
  const u = ctx.user;
  const person = ctx.mode === 'current';
  // a runner as a person uses the default layout: its AppArmor profiles and app link file are the dedicated runner's
  // too, so they stay while that runner exists
  const sharedWithDedicated = sharesDedicated(L, ctx);
  const items = [];
  const add = (key, label, present, remove) => items.push({ key, label, present, remove });
  const exists = (abs) => Boolean(lstatOf(sys, abs));

  if (person) {
    const units = mac
      ? [path.posix.join(u.home, 'Library/LaunchAgents/com.guildwisehq.runner.plist')]
      : [
          path.posix.join(u.home, '.config/systemd/user/default.target.wants/aom-runner.service'),
          path.posix.join(u.home, '.config/systemd/user/aom-runner.service'),
        ];
    add(
      'service',
      `Guildwise app service of ${u.name} (${units[units.length - 1]})`,
      () => units.some(exists),
      () => {
        disableOldService(sys, u);
        for (const f of units) rmAs(sys, u, f, '-f');
      },
    );
  } else if (mac)
    add(
      'service',
      `Guildwise app service ${L.launchdLabel} (${L.launchdPlist})`,
      () => exists(L.launchdPlist),
      () => serviceRemove(sys, { L }),
    );
  else
    add(
      'service',
      `Guildwise app service ${L.service} and merge check service ${L.mergeCheckService} (${L.systemdUnit}, ${L.mergeCheckUnit})`,
      () => exists(L.systemdUnit) || exists(L.mergeCheckUnit),
      () => serviceRemove(sys, { L }),
    );

  // only this runner's own command: another runner's, or a file of that name that is not ours, stays (staysList)
  if (!person) {
    const cmd = shortCommandPath(L);
    add(
      'command',
      `Command ${cmd} (runs the Guildwise app as ${L.user})`,
      () => isOurCommand(sys, L),
      () => {
        if (isOurCommand(sys, L)) removeRootPath(sys, cmd);
      },
    );
  }

  add(
    'pairings',
    `Pairings with servers: each server is told this computer leaves, then the pairing is forgotten on this computer (${ctx.servers.map((s) => `${s.label} on ${s.serverUrl}`).join(', ') || 'none'})`,
    () =>
      Boolean(u && exists(u.home) && exists(path.posix.join(ctx.dataRoot, 'pairings.json'))) &&
      ctx.servers.length > 0,
    () => {
      for (const s of ctx.servers) {
        // First tell the server that this computer leaves (Guildwise unlinks it): the token and the signed release it
        // needs are still here. One server failing never stops the others.
        try {
          leaveServerAs(sys, u, ctx, s);
        } catch (e) {
          note(sys, retireByHandLine(s, `the leave failed: ${printable(e && e.message ? e.message : e)}`));
        }
        const c = asRunner(sys, u, ['unpair', s.id, ...(ctx.dataDir ? ['--data-dir', ctx.dataRoot] : [])]);
        const r = sys.run(c.cmd, c.args, { timeoutMs: 60000 });
        note(
          sys,
          r.code === 0
            ? `Forgot the pairing ${s.label} with ${s.serverUrl} on this computer.`
            : `Could not run the Guildwise app's unpair for ${s.label} (${s.serverUrl}); its files go with the app.`,
        );
      }
    },
  );

  if (!person) {
    const linger = `/var/lib/systemd/linger/${L.user}`;
    add(
      'processes',
      mac
        ? `Processes of ${L.user}`
        : `Processes and lingering of ${L.user} (its rootless Docker, ${linger})`,
      () => (!mac && exists(linger)) || (Boolean(lookupUser(sys, L.user)) && processesOf(sys, L.user)),
      () => {
        if (!mac) {
          mustRun(sys, 'loginctl', ['disable-linger', L.user], { allowFail: true });
          mustRun(sys, 'loginctl', ['terminate-user', L.user], { allowFail: true });
          removeRootPath(sys, linger);
        }
        const cur = lookupUser(sys, L.user);
        if (cur) {
          const kill = () => mustRun(sys, 'pkill', ['-KILL', '-u', L.user], { allowFail: true });
          const sleep = typeof sys.sleep === 'function' ? sys.sleep : sleepMs;
          // macOS: launchd starts the user's agents again while its domain lives; a failed bootout (no such
          // domain) is normal and never a stop
          if (mac) mustRun(sys, 'launchctl', ['bootout', `user/${cur.uid}`], { allowFail: true });
          kill();
          for (let i = 0; i < 20 && processesOf(sys, L.user); i++) {
            sleep(500);
            if (mac) kill(); // launchd may have started an agent again
          }
          if (processesOf(sys, L.user)) {
            const left = userProcesses(sys, cur.uid);
            if (mac && left && left.length > 0 && left.every(isMacSystemProcess))
              note(
                sys,
                `Only macOS's own background programs of ${L.user} were still running; the uninstall goes on (they end with the user).`,
              );
            else throw new AdminError(stillRunningMessage(L.user, left));
          }
        }
      },
    );
  }

  const legacy = [L.sudoersSudo, L.sudoersDocker, L.deployCompose, L.appsConfDir];
  add(
    'legacy',
    `Old sudo rules and narrow-mode helper of before 1.10.0 (${legacy.join(', ')})`,
    () => legacy.some(exists),
    () => {
      for (const f of legacy) removeRootPath(sys, f);
    },
  );

  if (!mac && !sharedWithDedicated) {
    const profiles = [L.apparmorProfile, `/etc/apparmor.d/${L.user}-bwrap`];
    add(
      'apparmor',
      `AppArmor profiles of ${L.user} (${profiles.join(', ')})`,
      () => profiles.some(exists),
      () => {
        for (const f of profiles)
          if (exists(f)) {
            mustRun(sys, 'apparmor_parser', ['-R', f], { allowFail: true });
            removeRootPath(sys, f);
          }
      },
    );
  }

  if (!person && !mac) {
    const mine = () =>
      ['/etc/subuid', '/etc/subgid'].map((f) => ({
        f,
        e: parseSubids(readSystemFile(sys, f)).filter((x) => x.name === L.user),
      }));
    add(
      'subids',
      `Subordinate id range of ${L.user} (/etc/subuid, /etc/subgid)`,
      () => mine().some((m) => m.e.length > 0),
      () => {
        if (lookupUser(sys, L.user)) {
          const [uids, gids] = mine();
          for (const e of uids.e)
            mustRun(sys, 'usermod', ['--del-subuids', `${e.start}-${e.start + e.count - 1}`, L.user], {
              allowFail: true,
            });
          for (const e of gids.e)
            mustRun(sys, 'usermod', ['--del-subgids', `${e.start}-${e.start + e.count - 1}`, L.user], {
              allowFail: true,
            });
        }
        for (const { f, e } of mine())
          if (e.length) {
            const keep = readSystemFile(sys, f)
              .split('\n')
              .filter((l) => l.trim().split(':')[0] !== L.user);
            writeRootFile(sys, f, keep.join('\n'), 0o644);
          }
      },
    );
  }

  if (mac && !person) {
    add(
      'docker-acl',
      `Docker Desktop access of ${L.user} (ACL entries on /Users/<you>/.docker)`,
      () => Boolean(lookupUser(sys, L.user)) && desktopSockets(sys).length > 0,
      () => {
        for (const socket of desktopSockets(sys))
          for (const [acl, target] of macAclEntries(L.user, socket))
            mustRun(sys, 'chmod', ['-a', acl, target], { allowFail: true });
      },
    );
  }

  const op = ctx.operator && !sharedWithDedicated ? lookupUser(sys, ctx.operator) : null;
  const opLink = op ? operatorLinkPath(sys, op, L) : null;
  if (op)
    add(
      'app-link',
      `Desktop app link of ${op.name} (${opLink})`,
      () => exists(opLink),
      () => rmAs(sys, op, opLink, '-f'),
    );

  if (!person) {
    add(
      'readers',
      `Readers group ${L.readersGroup}`,
      () => groupGid(sys, L.readersGroup) !== null,
      () =>
        mac
          ? mustRun(sys, 'dseditgroup', ['-o', 'delete', L.readersGroup])
          : mustRun(sys, 'groupdel', [L.readersGroup]),
    );
    add(
      'settings',
      `Settings folder with the certificate copy (${L.etcDir})`,
      () => exists(L.etcDir),
      () => {
        if (lstatOf(sys, L.etcDir).isSymbolicLink())
          throw new AdminError(`${L.etcDir} is a link: not followed`);
        removeRootPath(sys, L.etcDir);
      },
    );
    add(
      'state',
      `Migration marker and old narrow-mode app state (${L.migrateMarker}, ${L.appsStateDir})`,
      () => exists(L.migrateMarker) || exists(L.appsStateDir),
      () => {
        if (exists(L.appsStateDir))
          note(
            sys,
            `Apps approved for narrow mode may still run: stop them with \`docker compose -p ${L.composePrefix}<app> down\` as root.`,
          );
        removeRootPath(sys, L.appsStateDir);
        removeRootPath(sys, L.migrateMarker);
      },
    );
  }

  if (person) {
    const runnerRoot = defaultRunnerRoot(u);
    const bins = ['guildwise-runner', 'aom-runner', 'aom'].map((b) =>
      path.posix.join(u.home, '.local/bin', b),
    );
    const ownLink = (b) => {
      const st = lstatOf(sys, b);
      if (!st || !st.isSymbolicLink()) return false;
      const t = fs.readlinkSync(P(sys, b));
      return t === runnerRoot || t.startsWith(`${runnerRoot}/`);
    };
    const clones = path.posix.join(u.home, 'guildwise-runner');
    const paths = [runnerRoot, ctx.dataRoot, path.posix.join(u.home, '.config/aom-runner'), `${clones}/src`];
    add(
      'home',
      `The Guildwise app's own files in ${u.home} (${paths.join(', ')}, its command links in ~/.local/bin)`,
      () => paths.some(exists) || bins.some(ownLink),
      () => {
        for (const b of bins) if (ownLink(b)) rmAs(sys, u, b, '-f');
        for (const p of paths) rmAs(sys, u, p);
        const st = lstatOf(sys, clones);
        if (st && st.isDirectory() && fs.readdirSync(P(sys, clones)).length === 0) rmAs(sys, u, clones, '-d');
      },
    );
  } else {
    add(
      'home',
      `Home folder of ${L.user} (${u ? u.home : mac ? L.macHome : `/home/${L.user}`}: the Guildwise app, data, clones, worktrees, logs, its logins and Docker data)`,
      () => Boolean(u && exists(u.home)),
      () => {
        if (mac) {
          // a macOS agent started again since the processes step: quiet it before the folder goes
          const cur = lookupUser(sys, L.user);
          if (cur) endMacUser(sys, cur.uid);
        }
        removeRunnerHome(sys, L, u);
      },
    );
    add(
      'user',
      `App user ${L.user}`,
      () => Boolean(lookupUser(sys, L.user)),
      () => {
        const cur = lookupUser(sys, L.user);
        if (mac) {
          mustRun(sys, 'dscl', ['.', '-delete', `/Users/${L.user}`]);
          if (cur) {
            endMacUser(sys, cur.uid); // an agent of the removed uid must not run on
            if (lstatOf(sys, cur.home)) removeRunnerHome(sys, L, cur); // an agent made the home again
          }
        } else {
          mustRun(sys, 'userdel', [L.user]);
          if (cur && groupGid(sys, L.user) === cur.gid)
            mustRun(sys, 'groupdel', [L.user], { allowFail: true });
        }
      },
    );
  }

  // The root-owned tools come last: an instance's own copy removes the folder it runs from.
  const keepTop = ctx.others.length > 0;
  if (L.instance) {
    add(
      'tools',
      `Root-owned tools of instance ${L.instance} (${L.toolsDir}: guildwise-admin, node, docker)`,
      () => exists(L.toolsDir),
      () => {
        if (L.toolsDir !== `${ADMIN_DIR}/${L.instance}`)
          throw new AdminError(`${L.toolsDir} is not an instance folder`);
        const st = lstatOf(sys, L.toolsDir);
        if (st.isSymbolicLink() || !st.isDirectory())
          throw new AdminError(`${L.toolsDir} is not a real folder: not removed`);
        removeRootPath(sys, L.toolsDir);
      },
    );
  } else {
    const always = person ? (keepTop ? [] : TOOL_LEFTOVERS) : TOOL_LEFTOVERS;
    const top = keepTop ? [] : ['guildwise-admin', 'node', 'deploy-compose'];
    const tools = [...always, ...top].map((n) => `${ADMIN_DIR}/${n}`);
    if (tools.length)
      add(
        'tools',
        `Root-owned tools in ${ADMIN_DIR} (${tools.map((t) => path.posix.basename(t)).join(', ')})`,
        () => tools.some(exists),
        () => {
          for (const t of tools) removeRootPath(sys, t);
        },
      );
  }
  add(
    'shared',
    `Shared Guildwise folders when empty (${ADMIN_DIR}, ${STATE_DIR}${keepTop ? '' : `, ${PROGRESS_DIR}`})`,
    () => {
      const empty = (d) => exists(d) && fs.readdirSync(P(sys, d)).length === 0;
      return empty(ADMIN_DIR) || empty(STATE_DIR) || (!keepTop && exists(PROGRESS_DIR));
    },
    () => {
      if (!keepTop) removeRootPath(sys, PROGRESS_DIR);
      removeIfEmpty(sys, ADMIN_DIR);
      removeIfEmpty(sys, STATE_DIR);
    },
  );
  return items;
}

/** True for a runner as a person (`--user`) while the dedicated default runner, which shares its layout, exists. */
function sharesDedicated(L, ctx) {
  return ctx.mode === 'current' && !L.instance && ctx.others.includes(RUNNER_USER);
}

function isWsl(sys) {
  return /microsoft|wsl/i.test(readSystemFile(sys, '/proc/sys/kernel/osrelease'));
}

/** The deb and rpm of the desktop app install these (package `guildwise`). */
const DESKTOP_APP_LINUX = ['/opt/Guildwise', '/usr/share/applications/guildwise.desktop'];

/** How a person removes the desktop app here; null on Linux when it is not installed. */
function desktopAppLine(sys) {
  if (isWsl(sys))
    return 'The Guildwise desktop app on Windows, if you use it: remove it in Windows under Settings > Apps > Installed apps.';
  if (sys.platform === 'darwin')
    return 'The Guildwise desktop app, if you use it: move the Guildwise app from Applications to the Bin.';
  if (!DESKTOP_APP_LINUX.some((p) => lstatOf(sys, p))) return null;
  return 'The Guildwise desktop app: remove it with your package tool (for example `sudo apt remove guildwise` or `sudo dnf remove guildwise`).';
}

function staysList(sys, L, ctx) {
  const stays = [
    `General programs: ${GENERAL_PROGRAMS}.`,
    'Your own folders and logins (~/.claude, ~/.config/gh and everything else in your home).',
  ];
  const app = desktopAppLine(sys);
  if (app) stays.push(app);
  if (ctx.mode === 'current')
    stays.push(`The user ${ctx.user.name}, their home folder, groups and subordinate ids.`);
  for (const o of ctx.others) stays.push(`The other app user ${o}, its service and its files.`);
  if (ctx.mode !== 'current' && lstatOf(sys, shortCommandPath(L)) && !isOurCommand(sys, L))
    stays.push(`${shortCommandPath(L)}: not a Guildwise command, left as it is.`);
  if (ctx.others.length && !L.instance)
    stays.push(`The shared tools in ${ADMIN_DIR} (guildwise-admin, node): another app user still uses them.`);
  if (sharesDedicated(L, ctx))
    stays.push(
      `The AppArmor profiles and desktop app link file of ${RUNNER_USER}: that app user uses them (they share its names).`,
    );
  if (L.instance) stays.push(`The shared tools folder ${ADMIN_DIR} and everything in it but ${L.toolsDir}.`);
  if (isWsl(sys))
    stays.push(
      'The private space in WSL itself and its Windows task: on Windows, `wsl --unregister guildwise-runner` removes the whole private space.',
    );
  return stays;
}

/**
 * A `--data-dir` is removed with the runner: it must be a real folder below the home (never the home itself) that holds
 * the runner's `config.json` or `pairings.json`, so a mistyped folder of the person is never taken. A folder already gone
 * (a second run) passes: there is nothing left to remove.
 */
function checkUninstallDataDir(sys, u, dataRoot) {
  const rel = path.posix.relative(u.home, dataRoot);
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel))
    throw new AdminError(`--data-dir must be a folder below ${u.home}, not ${dataRoot}`, 64);
  const st = lstatOf(sys, dataRoot);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new AdminError(`--data-dir ${dataRoot} is not a real folder: not removed`, 64);
  if (!['config.json', 'pairings.json'].some((f) => lstatOf(sys, path.posix.join(dataRoot, f))))
    throw new AdminError(
      `--data-dir ${dataRoot} holds no config.json or pairings.json of the Guildwise app: it does not look like its data folder`,
      64,
    );
}

/** The Computers page of a server, where Retire is (Settings > Computers). */
function computersPage(serverUrl) {
  return `${String(serverUrl).replace(/\/+$/, '')}/settings/computers`;
}

function retireLines(servers) {
  return servers.map(
    (s) =>
      `Guildwise is told that ${s.label} leaves ${s.serverUrl}. If that server cannot be told, retire ${s.label} in Guildwise under Settings > Computers (${computersPage(s.serverUrl)}) by hand after this.`,
  );
}

const LEAVE_OUTCOMES = new Set(['left', 'already_unlinked', 'refused', 'older_server', 'unreachable']);

/** What `guildwise-runner leave --json` printed (its last stdout line), read as data; null when it is not that. */
function parseLeaveResult(stdout) {
  const last = String(stdout || '')
    .trim()
    .split('\n')
    .pop();
  try {
    const r = JSON.parse(last || '');
    if (!r || typeof r !== 'object' || !LEAVE_OUTCOMES.has(r.outcome)) return null;
    return { outcome: r.outcome, detail: printable(typeof r.detail === 'string' ? r.detail : '') };
  } catch {
    return null;
  }
}

function retireByHandLine(s, detail) {
  return `Could not tell ${s.serverUrl} that ${s.label} leaves (${detail}): retire it in Guildwise under Settings > Computers (${computersPage(s.serverUrl)}) by hand.`;
}

/**
 * Runs the runner's own `leave <pairing> --json` as the runner user (or the person): the server unlinks the computer.
 * Bounded: the runner gives up after 15 s, the process after 45 s. Records a server that unlinked it in `ctx.left`.
 */
function leaveServerAs(sys, u, ctx, s) {
  const c = asRunner(sys, u, ['leave', s.id, '--json', ...(ctx.dataDir ? ['--data-dir', ctx.dataRoot] : [])]);
  const r = sys.run(c.cmd, c.args, { timeoutMs: 45000 });
  const res = parseLeaveResult(r.stdout) || {
    outcome: 'not_told',
    detail: 'the Guildwise app on this computer could not ask the server (too old or it failed)',
  };
  if (res.outcome === 'left' || res.outcome === 'already_unlinked') {
    ctx.left.add(s.id);
    if (ctx.saveRecord) ctx.saveRecord();
  }
  note(
    sys,
    res.outcome === 'left'
      ? `Guildwise ${s.serverUrl} unlinked ${s.label}.`
      : res.outcome === 'already_unlinked'
        ? `${s.label} was already unlinked on ${s.serverUrl}.`
        : retireByHandLine(s, res.detail),
  );
  return res;
}

/**
 * `uninstall [--instance <name>] [--user <person>] [--dry-run]`: removes everything one runner owns from this computer,
 * after showing the list and two typed confirmations. Safe to run again: it finishes what an interrupted run left.
 */
async function uninstall(sys, opts = {}) {
  const L = opts.L || DEFAULT_LAYOUT;
  const dryRun = Boolean(sys.dryRun);
  uninstallGuards(sys, dryRun);
  const recordPath = uninstallRecordPath(L);
  let record = null;
  if (lstatOf(sys, recordPath)) {
    try {
      record = JSON.parse(readOwnedFile(sys, recordPath, 0) || 'null');
    } catch (e) {
      throw new AdminError(`${recordPath} is not readable (${e.message}): remove it and run uninstall again`);
    }
  }
  let mode = 'dedicated';
  let name = L.user;
  if (opts.user) {
    if (L.instance)
      throw new AdminError('--user is for a Guildwise app that runs as a person: not with --instance', 64);
    name = checkUserName(opts.user);
    if (isRunnerUserName(name) || name === 'root')
      throw new AdminError(`--user names the person the Guildwise app runs as, not ${name}`, 64);
    mode = 'current';
  }
  let u = lookupUser(sys, name);
  if (mode === 'current' && !u) throw new AdminError(`user ${name} does not exist`);
  if (u && u.uid === 0) throw new AdminError('the app user may never be root');
  if (!u && record && record.user === name && Number.isInteger(record.uid) && typeof record.home === 'string')
    u = { name, uid: record.uid, gid: record.gid, home: checkSafeAbs(record.home, 'the recorded home') };
  const dataRoot = u ? runnerDataRoot(u, opts.dataDir) : null;
  if (opts.dataDir && u) checkUninstallDataDir(sys, u, dataRoot);
  const homeThere = Boolean(u && lstatOf(sys, u.home));
  const ctx = {
    mode,
    user: u,
    dataDir: opts.dataDir,
    dataRoot,
    srcDir: u ? path.posix.join(u.home, mode === 'current' ? 'guildwise-runner/src' : 'src') : null,
    servers: homeThere ? readServers(sys, u, dataRoot) : [],
    operator: homeThere ? readOperator(sys, u, dataRoot) : null,
    others: otherRunners(sys, L, mode === 'current' ? null : L.user),
    /** Ids of the servers that unlinked this computer (the leave), kept in the progress record across a rerun. */
    left: new Set(),
    saveRecord: null,
  };
  if (record && record.user === name) {
    if (!ctx.servers.length && Array.isArray(record.servers)) ctx.servers = readServersFrom(record.servers);
    if (Array.isArray(record.left))
      for (const id of record.left)
        if (typeof id === 'string' && ctx.servers.some((s) => s.id === id)) ctx.left.add(id);
    if (!ctx.operator && typeof record.operator === 'string' && USER_RE.test(record.operator))
      ctx.operator = record.operator;
  }
  const items = uninstallPlan(sys, L, ctx);
  const present = items.filter((i) => i.present());
  if (present.length === 0) {
    if (record && !dryRun) removeRootPath(sys, recordPath);
    note(sys, `Nothing of the Guildwise app ${name} is left on this computer.`);
    if (
      mode === 'dedicated' &&
      !L.instance &&
      sys.env &&
      sys.env.SUDO_USER &&
      !isRunnerUserName(sys.env.SUDO_USER)
    ) {
      const me = lookupUser(sys, checkUserName(sys.env.SUDO_USER));
      if (me && lstatOf(sys, path.posix.join(me.home, '.local/share/guildwise/runner')))
        note(
          sys,
          `A Guildwise app runs as ${me.name}: run \`sudo ${SELF_PATH} uninstall --user ${me.name}\` to remove it.`,
        );
    }
    return 0;
  }
  note(sys, `Will be removed (the Guildwise app ${name}${L.instance ? `, instance ${L.instance}` : ''}):`);
  for (const i of present) note(sys, `  - ${i.label}`);
  note(sys, 'Stays on this computer:');
  for (const s of staysList(sys, L, ctx)) note(sys, `  - ${s}`);
  for (const l of retireLines(ctx.servers)) note(sys, l);
  const work = localWork(sys, ctx);
  if (hasLocalWork(work)) printLocalWork(sys, work);
  if (dryRun) {
    note(sys, 'Dry run: nothing was changed.');
    return 0;
  }
  const answer = String(await sys.ask(`Type ${UNINSTALL_WORD} to remove the Guildwise app ${name}: `)).trim();
  if (answer !== UNINSTALL_WORD) {
    note(sys, 'Nothing was changed.');
    return 1;
  }
  if (hasLocalWork(work)) {
    const lose = String(
      await sys.ask(`Type ${LOSE_WORK_WORD} to confirm that the work above may be lost: `),
    ).trim();
    if (lose !== LOSE_WORK_WORD) {
      note(sys, 'Nothing was changed.');
      return 1;
    }
  }
  const startedAt = (record && record.startedAt) || sys.now().toISOString();
  if (u) {
    ctx.saveRecord = () =>
      writeRootFile(
        sys,
        recordPath,
        `${JSON.stringify({
          version: 1,
          user: name,
          uid: u.uid,
          gid: u.gid,
          home: u.home,
          mode,
          servers: ctx.servers,
          left: [...ctx.left],
          operator: ctx.operator,
          startedAt,
        })}\n`,
        0o600,
      );
    ctx.saveRecord();
  }
  for (const i of items) {
    if (i.key === 'tools') {
      removeRootPath(sys, recordPath);
      ctx.saveRecord = null;
    }
    if (!i.present()) {
      note(sys, `Already gone: ${i.label}`);
      continue;
    }
    i.remove();
    note(sys, `Removed: ${i.label}`);
  }
  removeRootPath(sys, recordPath);
  removeIfEmpty(sys, STATE_DIR);
  note(sys, `The Guildwise app ${name} is removed.`);
  for (const s of ctx.servers)
    note(
      sys,
      ctx.left.has(s.id)
        ? `${s.label} is unlinked on ${s.serverUrl}.`
        : `Still to do: retire ${s.label} in Guildwise under Settings > Computers (${computersPage(s.serverUrl)}).`,
    );
  note(sys, 'Stayed on this computer:');
  for (const s of staysList(sys, L, ctx)) note(sys, `  - ${s}`);
  note(
    sys,
    `To install again: run the install command from the Add a computer page of the server${L.instance ? ` (the same --instance ${L.instance} works)` : ''}.`,
  );
  return 0;
}

/** The servers of a progress record (root-owned, written by this tool), checked again before use. */
function readServersFrom(list) {
  return list
    .filter((p) => p && typeof p.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id))
    .map((p) => ({ id: p.id, label: printable(p.label || p.id), serverUrl: printable(p.serverUrl || '') }));
}

// ----------------------------------------------------------------------------------------------- main

// ================================================================================================ apple: begin
// Apple builds on a Mac (APP-21). `apple setup` and `apple remove` run as root; the same file copied root-owned to
// APPLE_BROKER_PATH is the broker: run there (by sudo, as the build user only) it takes the verbs hello, run, reset and
// stop and nothing else. Every kill and every home reset is preceded by a fresh appleMarkCheck.

const APPLE_ROOT = '/Library/GuildwiseApple';
const APPLE_BROKER_PATH = `${APPLE_ROOT}/broker`;
const APPLE_SUDOERS_PREFIX = '/etc/sudoers.d/guildwise_apple_';
const APPLE_SLOT_RE = /^[1-9]$/;
const APPLE_USER_PREFIX = '_gwapple';
const APPLE_RUN_ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const APPLE_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const APPLE_UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const APPLE_PATH_PART_RE = /^[A-Za-z0-9._][A-Za-z0-9._ -]{0,127}$/;
const APPLE_SCHEME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const APPLE_DEVICE_RE = /^[A-Za-z0-9][A-Za-z0-9 ().,-]{0,63}$/;
const APPLE_ONLY_TESTING_RE = /^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+){0,2}$/;
const APPLE_KINDS = ['build', 'phone', 'watch'];
const APPLE_MARK_KEYS = [
  'v',
  'slot',
  'buildUser',
  'uid',
  'gid',
  'userGeneratedUid',
  'groupGeneratedUid',
  'home',
  'runnerUser',
  'runnerUid',
  'createdAt',
  'madeBy',
];
const APPLE_MARK_MAX = 4096;
const APPLE_PROFILE_MAX = 64 * 1024;
const APPLE_HEADER_MAX = 64 * 1024;
const APPLE_FULL_LOG_MAX = 20 * 1024 * 1024;
const APPLE_SIM_NAMES = { phone: 'gw-phone', watch: 'gw-watch' };
const APPLE_LIMITS_DEFAULT = {
  wallMinutes: 30,
  waiting: 5,
  runsPerDay: 40,
  sourceMaxBytes: 200 * 1024 * 1024,
  diskFloorGb: 30,
  runWriteGb: 20,
};
const APPLE_LIMITS_RANGE = {
  wallMinutes: [5, 60],
  waiting: [0, 20],
  runsPerDay: [1, 500],
  sourceMaxBytes: [1024 * 1024, 200 * 1024 * 1024],
  diskFloorGb: [5, 500],
  runWriteGb: [1, 200],
};
const APPLE_MAX_PROCS = 2000;
const APPLE_MAX_CPU_SECONDS = 3600;
const APPLE_NICE = 10;
const APPLE_CHILD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const APPLE_SECRET_RE = /(^|\/)\.env[^/]*$|\.(p12|p8|cer|mobileprovision|key|pem)$/i;
const APPLE_RESULT_STEPS = [
  'source',
  'simulators',
  'build-for-testing',
  'helper',
  'test-without-building',
  'results',
];

function appleSlotPaths(slot) {
  const s = String(slot);
  if (!APPLE_SLOT_RE.test(s)) throw new AdminError(`not a valid slot: ${JSON.stringify(slot)}`, 64);
  const dir = `${APPLE_ROOT}/people/${s}`;
  return {
    slot: Number(s),
    dir,
    mark: `${dir}/mark.json`,
    limits: `${dir}/limits.json`,
    profile: `${dir}/profile.sb`,
    template: `${dir}/home-template`,
    control: `${dir}/control`,
    stopped: `${dir}/control/stopped`,
    home: `${dir}/home`,
    sudoers: `${APPLE_SUDOERS_PREFIX}${s}`,
    buildUser: `${APPLE_USER_PREFIX}${s}`,
  };
}

/** Exactly one line: this Guildwise app user may start exactly the broker as exactly the build user of the slot. */
function sudoersLine(runnerUser, slot) {
  const name = String(runnerUser || '');
  if (!USER_RE.test(name) || name === 'root' || name.startsWith(APPLE_USER_PREFIX))
    throw new AdminError(`not a valid user for Apple builds: ${JSON.stringify(runnerUser)}`, 64);
  const p = appleSlotPaths(slot);
  return `${name} ALL=(${p.buildUser}) NOPASSWD: ${APPLE_BROKER_PATH}\n`;
}

/** The rules a Seatbelt profile must meet before it is installed (design 9.3); returns the problems found. */
function appleProfileRules(text) {
  const t = String(text || '');
  const bad = [];
  if (Buffer.byteLength(t) > APPLE_PROFILE_MAX) bad.push('the profile is larger than 64 KB');
  if (!t.startsWith('(version 1)\n')) bad.push('the profile does not start with (version 1)');
  const lines = t.split('\n');
  if (!lines.includes('(deny network-outbound)')) bad.push('the profile does not deny the network');
  for (const l of lines)
    if (l.startsWith('(allow network-outbound')) {
      const rest = l.replace(/\(remote ip "localhost:\*"\)|\(remote unix-socket\)/g, '');
      if (rest !== '(allow network-outbound )') bad.push(`the profile allows more than this Mac: ${l}`);
    }
  const homeAllow = lines.findIndex((l) => l.startsWith('(allow file-write* (subpath '));
  const agents = lines.findIndex(
    (l) => l.startsWith('(deny file-write*') && l.includes('/Library/LaunchAgents"'),
  );
  if (homeAllow < 0 || agents < homeAllow)
    bad.push('the profile does not deny writing LaunchAgents after the home write');
  if (!t.includes('(global-name "com.apple.SecurityServer")'))
    bad.push('the profile does not deny the keychain');
  const allowedRoots = ['/Users', '/Volumes', '/private/var', '/dev', APPLE_ROOT];
  for (const m of t.matchAll(/\((?:subpath|path-literal|literal) "([^"]*)"\)/g)) {
    const p = m[1];
    if (!allowedRoots.some((r) => p === r || p.startsWith(`${r}/`)))
      bad.push(`the profile names a path outside the allowed places: ${p}`);
  }
  return bad;
}

function appleLimitsCheck(input) {
  const out = { ...APPLE_LIMITS_DEFAULT };
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in APPLE_LIMITS_RANGE)) throw new AdminError(`not a limit: ${k}`, 64);
    if (v === undefined) continue;
    const n = Number(v);
    const [lo, hi] = APPLE_LIMITS_RANGE[k];
    if (!Number.isInteger(n) || n < lo || n > hi)
      throw new AdminError(`the limit ${k} must be a whole number from ${lo} to ${hi}`, 64);
    out[k] = n;
  }
  return out;
}

/** lstat of a system path, never following a link (tests map ownership through sys.appleLstat). */
function appleLstat(sys, abs) {
  if (typeof sys.appleLstat === 'function') return sys.appleLstat(abs);
  const st = fs.lstatSync(P(sys, abs), { throwIfNoEntry: false });
  if (!st) return null;
  return {
    uid: st.uid,
    gid: st.gid,
    mode: st.mode & 0o7777,
    size: st.size,
    isFile: st.isFile(),
    isDir: st.isDirectory(),
    isLink: st.isSymbolicLink(),
  };
}

function appleDsRead(sys, kind, name, keys) {
  const r = sys.run('dscl', ['.', '-read', `/${kind}/${name}`, ...keys]);
  if (r.code !== 0) return null;
  const get = (k) => {
    const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(r.stdout);
    return m ? m[1].trim() : '';
  };
  const out = {};
  for (const k of keys) out[k] = get(k);
  return out;
}

function appleUserRecord(sys, name) {
  const u = appleDsRead(sys, 'Users', name, [
    'UniqueID',
    'PrimaryGroupID',
    'GeneratedUID',
    'NFSHomeDirectory',
  ]);
  if (!u) return null;
  return {
    uid: Number(u.UniqueID),
    gid: Number(u.PrimaryGroupID),
    generatedUid: u.GeneratedUID,
    home: u.NFSHomeDirectory,
  };
}

function appleGroupRecord(sys, name) {
  const g = appleDsRead(sys, 'Groups', name, ['PrimaryGroupID', 'GeneratedUID']);
  if (!g) return null;
  return { gid: Number(g.PrimaryGroupID), generatedUid: g.GeneratedUID };
}

function appleIsMember(sys, user, group) {
  const r = sys.run('dsmemberutil', ['checkmembership', '-U', user, '-G', group]);
  return r.code === 0 && /is a member/.test(r.stdout) && !/is not a member/.test(r.stdout);
}

function appleRootOwnedDir(st) {
  return Boolean(st && st.isDir && !st.isLink && st.uid === 0 && (st.mode & 0o022) === 0);
}

/**
 * The admin-only mark check (design 3.3). `saved`: the mark read earlier (after the user record is gone, remove checks
 * the saved values instead of the live record). Returns { ok, reason, mark }.
 */
function appleMarkCheck(sys, slot, opts = {}) {
  const p = appleSlotPaths(slot);
  const fail = (reason) => ({ ok: false, reason, mark: null });
  for (const dir of ['/', '/Library', APPLE_ROOT, `${APPLE_ROOT}/people`, p.dir]) {
    const st = appleLstat(sys, dir);
    if (!st) return fail(`there is no mark for slot ${p.slot} (${dir} is missing)`);
    if (!appleRootOwnedDir(st)) return fail(`${dir} is not a folder only an administrator can change`);
  }
  const st = appleLstat(sys, p.mark);
  if (!st) return fail(`there is no mark for slot ${p.slot}`);
  if (st.isLink || !st.isFile) return fail('the mark is not a plain file');
  if (st.uid !== 0) return fail('the mark is not owned by an administrator');
  if (st.mode & 0o022) return fail('the mark can be changed by others than an administrator');
  if (st.size > APPLE_MARK_MAX) return fail('the mark is too large');
  let mark;
  try {
    const fd = fs.openSync(P(sys, p.mark), fs.constants.O_RDONLY | noFollow());
    try {
      const buf = Buffer.alloc(APPLE_MARK_MAX + 1);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > APPLE_MARK_MAX) return fail('the mark is too large');
      mark = JSON.parse(buf.subarray(0, n).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return fail('the mark cannot be read');
  }
  if (!mark || typeof mark !== 'object' || Array.isArray(mark)) return fail('the mark is not valid');
  const keys = Object.keys(mark).sort();
  if (keys.join(',') !== [...APPLE_MARK_KEYS].sort().join(','))
    return fail('the mark has other settings than expected');
  if (mark.v !== 1 || mark.slot !== p.slot) return fail('the mark is for another slot or version');
  if (mark.buildUser !== p.buildUser)
    return fail(`the mark names ${String(mark.buildUser)}, not ${p.buildUser}`);
  if (mark.home !== p.home) return fail('the mark names another home folder');
  if (!USER_RE.test(String(mark.runnerUser)) || mark.runnerUser === 'root')
    return fail('the mark names an unexpected user of the Guildwise app');
  for (const k of ['uid', 'gid', 'runnerUid'])
    if (!Number.isInteger(mark[k]) || mark[k] <= 0) return fail(`the mark has no valid ${k}`);
  if (opts.saved) {
    for (const k of APPLE_MARK_KEYS)
      if (opts.saved[k] !== mark[k]) return fail('the mark changed while this was running');
    if (opts.noLiveUser) return { ok: true, reason: null, mark };
  }
  const u = appleUserRecord(sys, p.buildUser);
  if (!u) return fail(`the user ${p.buildUser} does not exist`);
  if (u.uid !== mark.uid)
    return fail(`the user ${p.buildUser} has user id ${u.uid}, the mark says ${mark.uid}`);
  if (u.gid !== mark.gid)
    return fail(`the user ${p.buildUser} has group id ${u.gid}, the mark says ${mark.gid}`);
  if (u.generatedUid !== mark.userGeneratedUid)
    return fail(`the user ${p.buildUser} is not the one setup made (another GeneratedUID)`);
  if (u.home !== mark.home) return fail(`the user ${p.buildUser} has another home folder than the mark`);
  const g = appleGroupRecord(sys, p.buildUser);
  if (!g || g.gid !== mark.gid || g.generatedUid !== mark.groupGeneratedUid)
    return fail(`the group ${p.buildUser} is not the one setup made`);
  if (appleIsMember(sys, p.buildUser, 'admin')) return fail(`the user ${p.buildUser} is an administrator`);
  if (appleIsMember(sys, p.buildUser, '_developer')) return fail(`the user ${p.buildUser} is in _developer`);
  return { ok: true, reason: null, mark };
}

function appleMustMark(sys, slot, opts = {}) {
  const c = appleMarkCheck(sys, slot, opts);
  if (!c.ok)
    throw new AdminError(`${c.reason[0].toUpperCase()}${c.reason.slice(1)}. Nothing was changed.`, 3);
  return c.mark;
}

function appleFreeId(sys) {
  const ids = (kind, key) =>
    new Set(
      mustRun(sys, 'dscl', ['.', '-list', `/${kind}`, key], { readOnly: true })
        .stdout.split('\n')
        .map((l) => Number(l.trim().split(/\s+/)[1]))
        .filter((n) => Number.isInteger(n)),
    );
  const users = ids('Users', 'UniqueID');
  const groups = ids('Groups', 'PrimaryGroupID');
  for (let id = 399; id >= 300; id--) if (!users.has(id) && !groups.has(id)) return id;
  throw new AdminError('no free user and group id between 300 and 399 for the build user');
}

/** Home folders other users can open (group or others may read or enter). */
function appleOpenHomes(sys, skip) {
  const r = mustRun(sys, 'dscl', ['.', '-list', '/Users', 'NFSHomeDirectory'], { readOnly: true });
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^(\S+)\s+(\/\S.*)$/.exec(line.trim());
    if (!m || m[1] === skip) continue;
    const home = m[2].trim();
    if (!home.startsWith('/') || home === '/var/empty' || home === '/dev/null') continue;
    const st = appleLstat(sys, home);
    if (!st || !st.isDir || st.isLink) continue;
    if (st.mode & 0o055)
      out.push({ user: m[1], home, mode: st.mode & 0o777, shared: home === '/Users/Shared' });
  }
  return out;
}

async function appleAskHomes(sys, homes) {
  if (!homes.length) {
    note(sys, 'No home folder on this Mac can be opened by other users.');
    return;
  }
  note(sys, 'These home folders can be opened by other users of this Mac, the builds included:');
  for (const h of homes)
    note(
      sys,
      `  ${h.home}   (mode ${h.mode.toString(8)})${h.shared ? ' shared by design, left as it is' : ''}`,
    );
  const closable = homes.filter((h) => !h.shared);
  let yes = false;
  if (closable.length && !sys.dryRun && sys.isTTY()) {
    const a = String(
      await sys.ask(
        'Close them to everyone but their owner (chmod 700)? Web sharing from ~/Sites stops working for a closed folder. [y/N] ',
      ),
    )
      .trim()
      .toLowerCase();
    yes = a === 'y' || a === 'yes';
  }
  if (!yes) {
    note(sys, 'Nothing was changed. To close one yourself: chmod 700 <path>');
    return;
  }
  for (const h of closable) {
    const st = appleLstat(sys, h.home);
    if (!st || !st.isDir || st.isLink) continue;
    mustRun(sys, '/bin/chmod', ['-h', '700', h.home]);
    note(sys, `Closed ${h.home}.`);
  }
}

/** `guildwise-admin apple setup --for <user> --profile <file> [--slot 1] [limits] [--dry-run]` (design 4.1). */
async function appleSetup(sys, o = {}) {
  if (sys.platform !== 'darwin')
    throw new AdminError(
      `Apple builds run only on a Mac (this computer runs ${sys.platform}). Nothing was changed.`,
      2,
    );
  const p = appleSlotPaths(o.slot ?? '1');
  if (p.slot !== 1) throw new AdminError('A second person on this Mac comes in a later version.', 2);
  // 1. checks before any change
  const forName = checkUserName(o.for);
  if (forName === 'root' || forName.startsWith(APPLE_USER_PREFIX))
    throw new AdminError(`${forName} cannot use Apple builds`, 64);
  const runner = requireUser(sys, forName);
  if (runner.uid === 0) throw new AdminError('root cannot use Apple builds', 64);
  const sudoers = readSystemFile(sys, '/etc/sudoers') || '';
  if (!/^[#@]includedir\s+\/private\/etc\/sudoers\.d\s*$/m.test(sudoers))
    throw new AdminError('/etc/sudoers does not read /private/etc/sudoers.d; nothing was changed', 3);
  for (const dir of ['/', '/Library'])
    if (!appleRootOwnedDir(appleLstat(sys, dir)))
      throw new AdminError(`${dir} can be changed by others than an administrator; nothing was changed`, 3);
  const pst = o.profile ? fs.lstatSync(o.profile, { throwIfNoEntry: false }) : null;
  if (!pst || !pst.isFile() || pst.isSymbolicLink() || pst.size > APPLE_PROFILE_MAX)
    throw new AdminError('--profile must name a plain file of at most 64 KB', 64);
  const profile = fs.readFileSync(o.profile, 'utf8');
  const bad = appleProfileRules(profile);
  if (bad.length) throw new AdminError(`The profile was refused: ${bad.join('; ')}. Nothing was changed.`, 3);
  const limits = appleLimitsCheck(o.limits);
  // 2. the slot
  let mark = null;
  if (appleLstat(sys, p.mark)) {
    mark = appleMustMark(sys, p.slot);
    if (mark.runnerUser !== forName)
      throw new AdminError(`Apple builds on this Mac belong to ${mark.runnerUser}. Nothing was changed.`, 3);
    note(sys, `The build user ${p.buildUser} exists and was made by this setup (user id ${mark.uid}).`);
  } else {
    if (appleUserRecord(sys, p.buildUser) || appleGroupRecord(sys, p.buildUser))
      throw new AdminError(
        `A user called ${p.buildUser} is already on this Mac and was not made by this setup. It is left alone.`,
        3,
      );
    // 3. group and user
    const id = appleFreeId(sys);
    const rec = `/Users/${p.buildUser}`;
    mustRun(sys, 'dseditgroup', [
      '-o',
      'create',
      '-i',
      String(id),
      '-r',
      'Guildwise Apple builds',
      p.buildUser,
    ]);
    mustRun(sys, 'dscl', ['.', '-create', rec]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'UserShell', '/usr/bin/false']);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'RealName', 'Guildwise Apple builds']);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'UniqueID', String(id)]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'PrimaryGroupID', String(id)]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'NFSHomeDirectory', p.home]);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'IsHidden', '1']);
    mustRun(sys, 'dscl', ['.', '-create', rec, 'Password', '*']);
    note(
      sys,
      `Created the hidden standard user ${p.buildUser} (user id ${id}), without administrator rights.`,
    );
    if (!sys.dryRun) {
      if (appleIsMember(sys, p.buildUser, 'admin') || appleIsMember(sys, p.buildUser, '_developer'))
        throw new AdminError(`${p.buildUser} is in the admin or _developer group; setup stopped`);
      const u = appleUserRecord(sys, p.buildUser);
      const g = appleGroupRecord(sys, p.buildUser);
      if (!u || !g || u.uid !== id || g.gid !== id)
        throw new AdminError(`${p.buildUser} could not be read back`);
      mark = {
        v: 1,
        slot: p.slot,
        buildUser: p.buildUser,
        uid: id,
        gid: id,
        userGeneratedUid: u.generatedUid,
        groupGeneratedUid: g.generatedUid,
        home: p.home,
        runnerUser: forName,
        runnerUid: runner.uid,
        createdAt: sys.now().toISOString(),
        madeBy: 'guildwise-admin apple setup',
      };
    }
  }
  // 4. folders
  const root = { name: 'root', uid: 0, gid: 0 };
  for (const d of [APPLE_ROOT, `${APPLE_ROOT}/people`, p.dir, p.template])
    ensureOwnedDir(sys, d, root, 0o755);
  for (const d of ['Library', 'Library/Preferences', 'Library/Caches', 'runs'])
    ensureOwnedDir(sys, `${p.template}/${d}`, root, 0o755);
  ensureOwnedDir(sys, p.control, { name: forName, uid: runner.uid, gid: 0 }, 0o755);
  const bu = mark
    ? { name: p.buildUser, uid: mark.uid, gid: mark.gid }
    : { name: p.buildUser, uid: -1, gid: -1 };
  ensureOwnedDir(sys, p.home, bu, 0o700);
  // 5.-7. mark, limits, broker, profile
  if (mark && !appleLstat(sys, p.mark))
    writeRootFile(sys, p.mark, `${JSON.stringify(mark, null, 2)}\n`, 0o644);
  writeRootFile(sys, p.limits, `${JSON.stringify(limits, null, 2)}\n`, 0o644);
  writeRootFile(sys, APPLE_BROKER_PATH, fs.readFileSync(o.selfPath || sys.adminFile || __filename), 0o755);
  writeRootFile(sys, p.profile, profile, 0o644);
  note(sys, `Installed the broker at ${APPLE_BROKER_PATH} (only an administrator can change it).`);
  // 8. the sudo line, checked by visudo before it is used
  const line = sudoersLine(forName, p.slot);
  if (!sys.dryRun) {
    const tmp = `${p.sudoers}.new`;
    writeRootFile(sys, tmp, line, 0o440);
    const v = sys.run('visudo', ['-cf', P(sys, tmp)]);
    if (v.code !== 0) {
      removeFile(sys, tmp);
      throw new AdminError(`visudo refused the sudo line: ${String(v.stderr).trim().slice(0, 200)}`);
    }
    fs.renameSync(P(sys, tmp), P(sys, p.sudoers));
  } else note(sys, `would write ${p.sudoers}: ${line.trim()}`);
  note(sys, `Wrote the sudo line: ${line.trim()}`);
  // 9. the probe
  if (!sys.dryRun) {
    const h = sys.run('sudo', ['-n', '-u', p.buildUser, '--', APPLE_BROKER_PATH, 'hello']);
    let hello = null;
    try {
      hello = JSON.parse(String(h.stdout).trim().split('\n')[0] || 'null');
    } catch {}
    if (h.code !== 0 || !hello)
      note(sys, 'Problem: the broker did not answer as the build user. Run guildwise-runner apple check.');
    else {
      note(
        sys,
        `Xcode: ${hello.xcode?.version || 'not found'}; simulator runtimes: ${(hello.runtimes || []).length}`,
      );
      note(sys, `signing identities the build user can reach: ${hello.identities}`);
      if (hello.identities > 0) note(sys, 'Problem: remove them from the build user; builds never sign.');
    }
  }
  // 10. home folders open to others
  await appleAskHomes(sys, appleOpenHomes(sys, p.buildUser));
  note(sys, 'Apple builds are set up. Confirm with: guildwise-runner apple check');
  return 0;
}

/** `guildwise-admin apple remove --slot 1 [--dry-run]` (design 4.5): only what setup made, checked by the mark. */
function appleRemove(sys, o = {}) {
  if (sys.platform !== 'darwin')
    throw new AdminError(
      `Apple builds run only on a Mac (this computer runs ${sys.platform}). Nothing was changed.`,
      2,
    );
  const p = appleSlotPaths(o.slot ?? '1');
  const c = appleMarkCheck(sys, p.slot);
  if (!c.ok)
    throw new AdminError(
      `${c.reason[0].toUpperCase()}${c.reason.slice(1)}, so nothing here is known to be made by setup. Nothing was removed.`,
      3,
    );
  const saved = c.mark;
  // processes of the build user
  for (let i = 0; i < 10; i++) {
    appleMustMark(sys, p.slot, { saved });
    if (sys.run('pgrep', ['-U', String(saved.uid)]).code !== 0) break;
    mustRun(sys, 'pkill', ['-KILL', '-U', String(saved.uid)], { allowFail: true });
  }
  // the user record, then the group only when it is still the one setup made
  appleMustMark(sys, p.slot, { saved });
  mustRun(sys, 'dscl', ['.', '-delete', `/Users/${p.buildUser}`]);
  const g = appleGroupRecord(sys, p.buildUser);
  if (g && g.gid === saved.gid && g.generatedUid === saved.groupGeneratedUid)
    mustRun(sys, 'dseditgroup', ['-o', 'delete', p.buildUser]);
  note(sys, `Removed the build user ${p.buildUser}.`);
  // the home: the recorded path, a real folder owned by the recorded uid
  appleMustMark(sys, p.slot, { saved, noLiveUser: true });
  const hst = appleLstat(sys, saved.home);
  if (hst && hst.isDir && !hst.isLink && hst.uid === saved.uid && saved.home === p.home) {
    if (sys.dryRun) note(sys, `would remove ${saved.home}`);
    else fs.rmSync(P(sys, saved.home), { recursive: true, force: true });
  } else if (hst) note(sys, `${saved.home} is not the build user's folder; left as it is.`);
  // the sudo line, only when it is the one for this mark
  const sudo = readSystemFile(sys, p.sudoers);
  if (sudo !== '') {
    if (sudo === sudoersLine(saved.runnerUser, saved.slot)) removeFile(sys, p.sudoers);
    else note(sys, `${p.sudoers} was changed after setup; left as it is.`);
  }
  // the slot's own files by their fixed names, the mark last
  removeFile(sys, p.stopped);
  if (!sys.dryRun) {
    fs.rmSync(P(sys, p.template), { recursive: true, force: true });
    try {
      fs.rmdirSync(P(sys, p.control));
    } catch {}
  }
  removeFile(sys, p.profile);
  removeFile(sys, p.limits);
  removeFile(sys, p.mark);
  if (!sys.dryRun) appleRmdirOrName(sys, p.dir);
  // the machine-wide part when no other person is left
  const peopleLeft = sys.dryRun
    ? []
    : fs.existsSync(P(sys, `${APPLE_ROOT}/people`))
      ? fs.readdirSync(P(sys, `${APPLE_ROOT}/people`))
      : [];
  if (!peopleLeft.length) {
    removeFile(sys, APPLE_BROKER_PATH);
    if (!sys.dryRun) {
      appleRmdirOrName(sys, `${APPLE_ROOT}/people`);
      appleRmdirOrName(sys, APPLE_ROOT);
    }
  }
  note(sys, 'Removed everything Apple builds setup made. Nothing else was touched.');
  return 0;
}

function appleRmdirOrName(sys, abs) {
  const real = P(sys, abs);
  if (!fs.existsSync(real)) return;
  const left = fs.readdirSync(real);
  if (left.length) {
    for (const n of left)
      if (!['people', 'broker'].includes(n) || abs !== APPLE_ROOT)
        note(sys, `${abs}/${n} was not made by setup; left as it is.`);
    return;
  }
  fs.rmdirSync(real);
}

// ----------------------------------------------------------------------------------------------- apple: the broker

/** Checks a recipe again on the broker side (the caller is not trusted more than it must be). */
function appleRecipePart(p) {
  const parts = String(p || '').split('/');
  return (
    typeof p === 'string' &&
    parts.length <= 8 &&
    parts.every((x) => APPLE_PATH_PART_RE.test(x) && x !== '.' && x !== '..')
  );
}

function appleCheckRecipeAgain(r, kind) {
  const ok =
    r &&
    r.version === 1 &&
    appleRecipePart(r.projectPath) &&
    r.container &&
    ((typeof r.container.project === 'string' &&
      appleRecipePart(r.container.project) &&
      r.container.project.endsWith('.xcodeproj')) ||
      (typeof r.container.workspace === 'string' &&
        appleRecipePart(r.container.workspace) &&
        r.container.workspace.endsWith('.xcworkspace'))) &&
    r.kinds &&
    r.kinds[kind];
  if (!ok) return false;
  const k = r.kinds[kind];
  if (kind === 'build')
    return (
      Array.isArray(k.targets) &&
      k.targets.length >= 1 &&
      k.targets.length <= 8 &&
      k.targets.every((t) => APPLE_SCHEME_RE.test(t.scheme) && ['iOS', 'watchOS'].includes(t.platform))
    );
  if (!APPLE_SCHEME_RE.test(k.scheme) || !APPLE_DEVICE_RE.test(k.device) || String(k.device).includes('='))
    return false;
  if (k.testPlan !== undefined && !APPLE_SCHEME_RE.test(k.testPlan)) return false;
  if (
    k.onlyTesting !== undefined &&
    !(
      Array.isArray(k.onlyTesting) &&
      k.onlyTesting.length <= 50 &&
      k.onlyTesting.every((t) => APPLE_ONLY_TESTING_RE.test(t))
    )
  )
    return false;
  if (
    kind === 'watch' &&
    !(k.pairWith === 'phone' && r.kinds.phone && APPLE_DEVICE_RE.test(r.kinds.phone.device))
  )
    return false;
  if (r.helper) {
    const h = r.helper;
    if (!Array.isArray(h.cmd) || h.cmd[0] !== 'python3' || !h.cmd.slice(1).every(appleRecipePart))
      return false;
    if (!Number.isInteger(h.port) || h.port < 1024 || h.port > 65535) return false;
  }
  return true;
}

/** The prefix every child of a run starts with: the profile, a lower priority, and the process and CPU limits. */
function appleChildPrefix(slot) {
  const p = appleSlotPaths(slot);
  return [
    '/usr/bin/sandbox-exec',
    '-f',
    p.profile,
    '/usr/bin/nice',
    '-n',
    String(APPLE_NICE),
    '/bin/sh',
    '-c',
    'ulimit -u "$1" && ulimit -t "$2" && shift 2 && exec "$@"',
    'gw-limits',
    String(APPLE_MAX_PROCS),
    String(APPLE_MAX_CPU_SECONDS),
  ];
}

/** The environment of every child, built from scratch. */
function appleChildEnv(home, runDir) {
  return {
    PATH: APPLE_CHILD_PATH,
    HOME: home,
    TMPDIR: `${runDir}/tmp/`,
    LANG: 'en_US.UTF-8',
    NSUnbufferedIO: 'YES',
  };
}

/** The xcodebuild settings that force signing off (command-line settings win over .xcconfig files). */
const APPLE_SIGNING_OFF = [
  'CODE_SIGN_IDENTITY=-',
  'CODE_SIGNING_REQUIRED=NO',
  'DEVELOPMENT_TEAM=',
  'PROVISIONING_PROFILE_SPECIFIER=',
];

/**
 * The exact xcodebuild argv lists of a run (design 8.1.6), without the prefix. `udids`: the simulators for phone and
 * watch. Only build-for-testing and test-without-building, only simulator destinations, signing always off.
 */
function appleXcodebuildPlan(recipe, kind, runDir, udids = {}) {
  const src = `${runDir}/src/${recipe.projectPath}`;
  const C = recipe.container.project
    ? ['-project', `${src}/${recipe.container.project}`]
    : ['-workspace', `${src}/${recipe.container.workspace}`];
  const X = [
    '-derivedDataPath',
    `${runDir}/derived`,
    '-disableAutomaticPackageResolution',
    ...APPLE_SIGNING_OFF,
  ];
  const xb = '/usr/bin/xcodebuild';
  if (kind === 'build')
    return recipe.kinds.build.targets.map((t, n) => ({
      step: 'build-for-testing',
      scheme: t.scheme,
      argv: [
        xb,
        'build-for-testing',
        ...C,
        '-scheme',
        t.scheme,
        '-destination',
        `generic/platform=${t.platform} Simulator`,
        '-resultBundlePath',
        `${runDir}/results/build-${n + 1}.xcresult`,
        ...X,
      ],
    }));
  const k = recipe.kinds[kind];
  const udid = udids[kind];
  if (!APPLE_UDID_RE.test(String(udid || ''))) throw new AdminError('no simulator for this run', 75);
  const dest = `platform=${kind === 'phone' ? 'iOS' : 'watchOS'} Simulator,id=${udid}`;
  const plan = k.testPlan ? ['-testPlan', k.testPlan] : [];
  const only = (k.onlyTesting || []).map((t) => `-only-testing:${t}`);
  return [
    {
      step: 'build-for-testing',
      scheme: k.scheme,
      argv: [xb, 'build-for-testing', ...C, '-scheme', k.scheme, '-destination', dest, ...plan, ...X],
    },
    {
      step: 'test-without-building',
      scheme: k.scheme,
      argv: [
        xb,
        'test-without-building',
        ...C,
        '-scheme',
        k.scheme,
        '-destination',
        dest,
        ...plan,
        ...only,
        '-resultBundlePath',
        `${runDir}/results/${kind}.xcresult`,
        ...X,
      ],
    },
  ];
}

/** A minimal ustar writer for the result stream (regular files only). */
function appleTarEntry(name, data) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000600\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write(
    `${Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0')}\0`,
    136,
  );
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([h, data, pad]);
}

function appleTarEnd() {
  return Buffer.alloc(1024, 0);
}

function appleBrokerCtx(sys, slot) {
  const p = appleSlotPaths(slot);
  const mark = appleMustMarkBroker(sys, p.slot);
  return { p, mark };
}

/** Broker side: the mark and the uid of this very process, or exit 77. */
function appleMustMarkBroker(sys, slot, saved) {
  const c = appleMarkCheck(sys, slot, saved ? { saved } : {});
  if (!c.ok) throw new AdminError(`not the build user of the mark: ${c.reason}`, 77);
  if (sys.uid() !== c.mark.uid) throw new AdminError('not the build user of the mark', 77);
  return c.mark;
}

/** Ends every process of the build user, each round after a fresh mark check; returns how many are left. */
function appleKillMine(sys, slot, mark) {
  let left = 0;
  for (let i = 0; i < 10; i++) {
    appleMustMarkBroker(sys, slot, mark);
    const r = sys.run('pgrep', ['-U', String(mark.uid)]);
    const pids = String(r.stdout)
      .split('\n')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== sys.pid());
    left = pids.length;
    if (!left) return 0;
    appleMustMarkBroker(sys, slot, mark);
    sys.killAllOfMine(pids);
  }
  return left;
}

/** The full reset (design 4.3), as the build user. */
function appleReset(sys, slot) {
  const { p, mark } = appleBrokerCtx(sys, slot);
  const steps = [];
  const left = appleKillMine(sys, p.slot, mark);
  steps.push({ name: 'processes', ok: left === 0, detail: left ? `${left} left` : 'none left' });
  const sd = sys.run('/usr/bin/xcrun', ['simctl', 'shutdown', 'all'], { timeoutMs: 120000 });
  const er = sys.run('/usr/bin/xcrun', ['simctl', 'erase', 'all'], { timeoutMs: 120000 });
  const simOk = sd.code === 0 && er.code === 0;
  steps.push({ name: 'simulators', ok: simOk, detail: simOk ? 'erased' : 'could not erase' });
  appleMustMarkBroker(sys, p.slot, mark);
  let homeOk = true;
  try {
    const home = P(sys, p.home);
    const hst = appleLstat(sys, p.home);
    if (!hst || !hst.isDir || hst.isLink) throw new Error('the home is not a folder');
    // a build may have locked files or made folders read-only: open them up first, by full path, never through a link
    sys.run('/usr/bin/chflags', ['-R', '-P', 'nouchg', p.home], { timeoutMs: 120000 });
    sys.run('/bin/chmod', ['-R', '-P', 'u+rwX', p.home], { timeoutMs: 120000 });
    // every level that is kept must be a real folder; a link (or anything else) is removed itself, never followed
    const rm = (f) => fs.rmSync(f, { recursive: true, force: true });
    const keptDir = (f) => {
      let st;
      try {
        st = fs.lstatSync(f);
      } catch {
        return false;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) return true;
      fs.unlinkSync(f);
      return false;
    };
    for (const e of fs.readdirSync(home)) {
      if (e !== 'Library') {
        rm(path.join(home, e));
        continue;
      }
      const lib = path.join(home, 'Library');
      if (!keptDir(lib)) continue;
      for (const l of fs.readdirSync(lib)) {
        const dev = path.join(lib, l);
        if (l !== 'Developer' || !simOk) {
          rm(dev);
          continue;
        }
        if (!keptDir(dev)) continue;
        for (const d of fs.readdirSync(dev)) if (d !== 'CoreSimulator') rm(path.join(dev, d));
        const cs = path.join(dev, 'CoreSimulator');
        if (!keptDir(cs)) continue;
        for (const d of fs.readdirSync(cs)) if (d !== 'Devices') rm(path.join(cs, d));
        keptDir(path.join(cs, 'Devices'));
      }
    }
    fs.cpSync(P(sys, p.template), home, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: false,
    });
  } catch {
    homeOk = false;
  }
  steps.push({ name: 'home', ok: homeOk, detail: homeOk ? 'restored' : 'could not restore' });
  const home = P(sys, p.home);
  const runsEmpty =
    !fs.existsSync(path.join(home, 'runs')) || fs.readdirSync(path.join(home, 'runs')).length === 0;
  const clean =
    runsEmpty &&
    !fs.existsSync(path.join(home, 'Library/LaunchAgents')) &&
    !fs.existsSync(path.join(home, 'Library/Keychains'));
  steps.push({ name: 'check', ok: clean, detail: clean ? 'clean' : 'not clean' });
  const ok = steps.every((s) => s.ok);
  sys.out(JSON.stringify({ v: 1, ok, steps }));
  return ok ? 0 : 1;
}

function appleStopVerb(sys, slot) {
  const { p, mark } = appleBrokerCtx(sys, slot);
  const before = String(sys.run('pgrep', ['-U', String(mark.uid)]).stdout)
    .split('\n')
    .filter((x) => x.trim()).length;
  const left = appleKillMine(sys, p.slot, mark);
  sys.out(JSON.stringify({ v: 1, killed: Math.max(0, before - 1 - left), left }));
  return left === 0 ? 0 : 1;
}

function appleHello(sys, slot) {
  const p = appleSlotPaths(slot);
  const c = appleMarkCheck(sys, p.slot);
  const xs = sys.run('/usr/bin/xcode-select', ['-p']);
  const xv = sys.run('/usr/bin/xcodebuild', ['-version']);
  const sim = sys.run('/usr/bin/xcrun', ['simctl', 'list', '-j', 'runtimes', 'devicetypes']);
  let runtimes = [];
  let deviceTypes = [];
  try {
    const j = JSON.parse(sim.stdout);
    runtimes = (j.runtimes || []).filter((r) => r.isAvailable).map((r) => r.identifier);
    deviceTypes = (j.devicetypes || []).map((d) => d.name);
  } catch {}
  const id = sys.run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
  const idm = /(\d+) valid identities found/.exec(id.stdout);
  const svc = c.ok
    ? sys.run('pgrep', ['-U', String(c.mark.uid), '-x', 'CoreSimulatorService']).code === 0
    : false;
  const anySvc = sys.run('pgrep', ['-x', 'CoreSimulatorService']).code === 0;
  let freeGb = null;
  try {
    const s = sys.statfs(P(sys, p.home));
    freeGb = Math.floor((s.bavail * s.bsize) / 1024 ** 3);
  } catch {}
  sys.out(
    JSON.stringify({
      v: 1,
      user: p.buildUser,
      uid: sys.uid(),
      markOk: c.ok && c.mark.uid === sys.uid(),
      xcode: {
        path: String(xs.stdout).trim(),
        version: String(xv.stdout).split('\n')[0].trim(),
        firstLaunchOk: sys.run('/usr/bin/xcodebuild', ['-checkFirstLaunchStatus']).code === 0,
      },
      runtimes,
      deviceTypes,
      identities: idm ? Number(idm[1]) : 0,
      freeGb,
      simulatorService: svc ? 'own' : anySvc ? 'other' : 'none',
      stopped: fs.existsSync(P(sys, p.stopped)) || fs.existsSync(P(sys, `${APPLE_ROOT}/stopped`)),
    }),
  );
  return 0;
}

function appleRefuse(sys, why) {
  sys.err(JSON.stringify({ refused: why }));
  return 75;
}

function appleDirSize(abs) {
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      const st = fs.lstatSync(f);
      total += st.size;
      if (st.isDirectory()) walk(f);
    }
  };
  try {
    walk(abs);
  } catch {}
  return total;
}

/** The `run` verb (design 8.1): header and source on stdin, the result as a tar stream on stdout. */
function appleRunVerb(sys, slot, runId, kind) {
  const { p, mark } = appleBrokerCtx(sys, slot);
  if (fs.existsSync(P(sys, p.stopped)) || fs.existsSync(P(sys, `${APPLE_ROOT}/stopped`)))
    return appleRefuse(sys, 'stopped');
  let limits;
  try {
    limits = appleLimitsCheck(JSON.parse(fs.readFileSync(P(sys, p.limits), 'utf8')));
  } catch {
    return appleRefuse(sys, 'input');
  }
  try {
    const s = sys.statfs(P(sys, p.home));
    if ((s.bavail * s.bsize) / 1024 ** 3 < limits.diskFloorGb) return appleRefuse(sys, 'disk');
  } catch {
    return appleRefuse(sys, 'disk');
  }
  const input = sys.readStdin(APPLE_HEADER_MAX + limits.sourceMaxBytes + 1);
  const nl = input.indexOf(10);
  if (nl < 0 || nl > APPLE_HEADER_MAX) return appleRefuse(sys, 'input');
  let head;
  try {
    head = JSON.parse(input.subarray(0, nl).toString('utf8'));
  } catch {
    return appleRefuse(sys, 'input');
  }
  const source = input.subarray(nl + 1);
  if (
    !head ||
    head.v !== 1 ||
    head.run !== runId ||
    head.kind !== kind ||
    !APPLE_SHA_RE.test(String(head.commit)) ||
    !Number.isInteger(head.sourceBytes) ||
    head.sourceBytes > limits.sourceMaxBytes ||
    head.sourceBytes !== source.length ||
    crypto.createHash('sha256').update(source).digest('hex') !== head.sourceSha256 ||
    !appleCheckRecipeAgain(head.recipe, kind)
  )
    return appleRefuse(sys, 'input');
  const recipe = head.recipe;
  const outFiles = [];
  const steps = [];
  let log = '';
  const addLog = (s) => {
    if (log.length < APPLE_FULL_LOG_MAX) log += String(s).slice(0, APPLE_FULL_LOG_MAX - log.length);
  };
  let code = 0;
  try {
    if (appleReset(sys, p.slot) !== 0) return appleRefuse(sys, 'busy');
    const runDir = `${p.home}/runs/${runId}`;
    for (const d of ['', '/src', '/derived', '/results', '/tmp'])
      ensureOwnedDir(sys, `${runDir}${d}`, { name: p.buildUser, uid: mark.uid, gid: mark.gid }, 0o700);
    fs.writeFileSync(P(sys, `${runDir}/source.tar`), source, { mode: 0o600, flag: 'wx' });
    const PFX = appleChildPrefix(p.slot);
    const env = appleChildEnv(p.home, runDir);
    const deadline = sys.now().getTime() + limits.wallMinutes * 60000;
    const child = (argv, opts = {}) => {
      const left = deadline - sys.now().getTime();
      if (left <= 0) throw new AdminError('wall time', 124);
      if (appleDirSize(P(sys, runDir)) > limits.runWriteGb * 1024 ** 3)
        throw new AdminError('write limit', 125);
      const marker = P(sys, `${runDir}/.over-limit`);
      const r = sys.run(PFX[0], [...PFX.slice(1), ...argv], {
        env,
        timeoutMs: left,
        cwd: opts.cwd,
        outDir: P(sys, runDir),
        watch: { dir: P(sys, runDir), limitKb: Math.floor(limits.runWriteGb * 1024 ** 2), marker },
      });
      addLog(`$ ${argv.join(' ')}\n${r.stdout}${r.stderr}\n`);
      if (fs.existsSync(marker)) throw new AdminError('write limit', 125);
      if (r.timedOut) throw new AdminError('wall time', 124);
      return r;
    };
    const t0 = () => sys.now().getTime();
    let t = t0();
    const x = child([
      '/usr/bin/tar',
      '-x',
      '--no-same-owner',
      '--no-same-permissions',
      '-f',
      `${runDir}/source.tar`,
      '-C',
      `${runDir}/src`,
    ]);
    steps.push({ name: 'source', ok: x.code === 0, seconds: Math.round((t0() - t) / 1000) });
    if (x.code !== 0) throw new AdminError('source', 1);
    const udids = {};
    if (kind !== 'build') {
      t = t0();
      const l = child(['/usr/bin/xcrun', 'simctl', 'list', '-j', 'devices', 'runtimes', 'devicetypes']);
      const j = JSON.parse(l.stdout || '{}');
      const types = j.devicetypes || [];
      const newest = (plat) =>
        (j.runtimes || [])
          .filter((r) => r.isAvailable && r.platform === plat)
          .map((r) => r.identifier)
          .pop();
      const find = (name) =>
        Object.values(j.devices || {})
          .flat()
          .find((d) => d.name === name);
      const make = (k, plat) => {
        const existing = find(APPLE_SIM_NAMES[k]);
        if (existing) return existing.udid;
        const dt = types.find((d) => d.name === recipe.kinds[k].device);
        if (!dt) throw new AdminError(`device:${types.map((d) => d.name).join(', ')}`, 75);
        const c = child([
          '/usr/bin/xcrun',
          'simctl',
          'create',
          APPLE_SIM_NAMES[k],
          dt.identifier,
          String(newest(plat)),
        ]);
        return String(c.stdout).trim();
      };
      udids.phone = make('phone', 'iOS');
      if (kind === 'watch') {
        udids.watch = make('watch', 'watchOS');
        child(['/usr/bin/xcrun', 'simctl', 'pair', udids.watch, udids.phone]);
      }
      steps.push({ name: 'simulators', ok: true, seconds: Math.round((t0() - t) / 1000) });
    }
    let helper = null;
    for (const s of appleXcodebuildPlan(recipe, kind, runDir, udids)) {
      if (s.step === 'test-without-building' && recipe.helper) {
        helper = sys.start(PFX[0], [...PFX.slice(1), '/usr/bin/python3', ...recipe.helper.cmd.slice(1)], {
          env,
          cwd: P(sys, `${runDir}/src/${recipe.projectPath}`),
        });
        steps.push({ name: 'helper', ok: true, seconds: 0 });
      }
      t = t0();
      const r = child(s.argv);
      steps.push({
        name: s.step,
        scheme: s.scheme,
        ok: r.code === 0,
        seconds: Math.round((t0() - t) / 1000),
      });
      if (r.code !== 0) break;
    }
    if (helper) helper.kill();
    t = t0();
    let counts = { passed: 0, failed: 0, skipped: 0 };
    const failures = [];
    if (kind !== 'build') {
      const bundle = `${runDir}/results/${kind}.xcresult`;
      const sum = child([
        '/usr/bin/xcrun',
        'xcresulttool',
        'get',
        'test-results',
        'summary',
        '--path',
        bundle,
      ]);
      try {
        const j = JSON.parse(sum.stdout);
        counts = { passed: j.passedTests | 0, failed: j.failedTests | 0, skipped: j.skippedTests | 0 };
        for (const f of (j.testFailures || []).slice(0, 20))
          failures.push({
            test: String(f.testIdentifierString || f.testName || ''),
            message: String(f.failureText || ''),
          });
      } catch {}
      child([
        '/usr/bin/xcrun',
        'xcresulttool',
        'export',
        'attachments',
        '--path',
        bundle,
        '--output-path',
        `${runDir}/results/shots`,
      ]);
    }
    steps.push({ name: 'results', ok: true, seconds: Math.round((t0() - t) / 1000) });
    outFiles.push(['counts.json', Buffer.from(JSON.stringify(counts))]);
    outFiles.push(['failures.json', Buffer.from(JSON.stringify(failures))]);
    const shots = P(sys, `${runDir}/results/shots`);
    let n = 0;
    if (fs.existsSync(shots))
      for (const e of fs.readdirSync(shots)) {
        const f = path.join(shots, e);
        const st = fs.lstatSync(f);
        if (!st.isFile() || !/\.png$/i.test(e) || !/^[A-Za-z0-9._-]{1,80}$/.test(e) || n >= 50) {
          addLog(`skipped result file ${e} (not a plain picture)\n`);
          continue;
        }
        n++;
        outFiles.push([`shots/${e}`, fs.readFileSync(f)]);
      }
  } catch (e) {
    code = e instanceof AdminError ? e.exitCode : 1;
    addLog(`the run ended: ${e && e.message}\n`);
    if (code === 75 && String(e.message).startsWith('device:')) {
      sys.err(JSON.stringify({ refused: 'device', have: String(e.message).slice(7).slice(0, 2000) }));
    }
  } finally {
    outFiles.push(['steps.json', Buffer.from(JSON.stringify(steps.slice(0, 20)))]);
    outFiles.push(['full.log', Buffer.from(log)]);
    const chunks = outFiles.map(([n, d]) => appleTarEntry(n, d));
    chunks.push(appleTarEnd());
    sys.writeStdout(Buffer.concat(chunks));
    try {
      appleReset(sys, p.slot);
    } catch {}
  }
  // 0 only when the run reached its end or a step reported its own failure; any other end is not a pass
  if (code === 124 || code === 125 || code === 75) return code;
  if (code !== 0 && !steps.some((s) => !s.ok)) return 1;
  return 0;
}

/** Broker mode: only the four verbs, with exactly their options; anything else exits 64 and does nothing. */
function brokerMain(argv, sys) {
  try {
    const [verb, ...rest] = argv;
    if (['hello', 'reset', 'stop'].includes(verb)) {
      if (rest.length) return 64;
      if (verb === 'hello') return appleHello(sys, 1);
      if (verb === 'reset') return appleReset(sys, 1);
      return appleStopVerb(sys, 1);
    }
    if (verb === 'run') {
      if (rest.length !== 4 || rest[0] !== '--run' || rest[2] !== '--kind') return 64;
      if (!APPLE_RUN_ID_RE.test(rest[1]) || !APPLE_KINDS.includes(rest[3])) return 64;
      return appleRunVerb(sys, 1, rest[1], rest[3]);
    }
    return 64;
  } catch (e) {
    if (e instanceof AdminError) {
      sys.err(`broker: ${e.message}`);
      return e.exitCode;
    }
    sys.err(`broker: ${e && e.message}`);
    return 1;
  }
}

/** True only for the root-owned copy: the admin tool run under its own path never enters broker mode. */
function isBrokerFile(filename) {
  return filename === APPLE_BROKER_PATH;
}

/** A fresh file for a child's output: an old entry (or a link a build left there) is removed, never followed. */
function appleOpenOutFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {}
  const c = fs.constants;
  return fs.openSync(file, c.O_WRONLY | c.O_CREAT | c.O_EXCL | (c.O_NOFOLLOW || 0), 0o600);
}

/** The first `max` bytes of a file (not through a link); the rest of a long output is cut, not an error. */
function appleReadHead(file, max) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const buf = Buffer.alloc(Math.min(max, Math.max(0, fs.fstatSync(fd).size)));
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Runs one child of a build with its output in two files of the run folder (so it counts for the write limit), and
 * reads back at most APPLE_FULL_LOG_MAX of each: a child that prints a very long log is not ended for it.
 */
function appleCaptureRun(cmd, args, opts = {}, max = APPLE_FULL_LOG_MAX) {
  if (!opts.outDir) throw new Error('a child of a build needs a folder for its output');
  const outFile = path.join(opts.outDir, '.child-out.log');
  const errFile = path.join(opts.outDir, '.child-err.log');
  const out = appleOpenOutFile(outFile);
  let err;
  let r;
  try {
    err = appleOpenOutFile(errFile);
    r = childProcess.spawnSync(cmd, args, {
      input: opts.input,
      env: opts.env,
      cwd: opts.cwd,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', out, err],
      timeout: opts.timeoutMs || 120000,
    });
  } finally {
    fs.closeSync(out);
    if (err !== undefined) fs.closeSync(err);
  }
  const read = (f) => {
    try {
      return appleReadHead(f, max);
    } catch {
      return '';
    } finally {
      try {
        fs.unlinkSync(f);
      } catch {}
    }
  };
  return {
    code: r.error && r.error.code !== 'ETIMEDOUT' ? 127 : r.status === null ? 1 : r.status,
    stdout: read(outFile),
    stderr: read(errFile),
    timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT'),
  };
}

function brokerSystem() {
  const sys = realSystem();
  sys.pid = () => process.pid;
  // Only the exact pids listed for the build user; never this process itself.
  sys.killAllOfMine = (pids) => {
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  };
  sys.statfs = (p) => fs.statfsSync(p);
  sys.readStdin = (max) => {
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      let n = 0;
      try {
        n = fs.readSync(0, buf, 0, buf.length, null);
      } catch (e) {
        if (e.code === 'EAGAIN') continue;
        if (e.code === 'EOF') break;
        throw e;
      }
      if (n === 0) break;
      total += n;
      if (total > max) throw new AdminError('input too large', 75);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks);
  };
  sys.writeStdout = (b) => fs.writeSync(1, b);
  const run = sys.run;
  sys.run = (cmd, args, opts = {}) => {
    if (!opts.env) return run(cmd, args, opts);
    // a watcher outside this process checks the write limit every 30 s while a long child runs
    let watcher = null;
    if (opts.watch) {
      watcher = childProcess.spawn(
        '/bin/sh',
        [
          '-c',
          'while kill -0 "$1" 2>/dev/null; do sleep 30; s=$(/usr/bin/du -sk "$2" | cut -f1); if [ "${s:-0}" -gt "$3" ]; then : > "$4"; /usr/bin/pkill -KILL -P "$1"; exit 0; fi; done',
          'watch',
          String(process.pid),
          opts.watch.dir,
          String(opts.watch.limitKb),
          opts.watch.marker,
        ],
        { stdio: 'ignore' },
      );
    }
    try {
      return appleCaptureRun(cmd, args, opts);
    } finally {
      if (watcher) watcher.kill('SIGKILL');
    }
  };
  sys.start = (cmd, args, opts = {}) =>
    childProcess.spawn(cmd, args, { env: opts.env, cwd: opts.cwd, stdio: 'ignore' });
  return sys;
}

async function appleAdmin(sys, sub, o) {
  if (sys.platform !== 'darwin')
    throw new AdminError(
      `Apple builds run only on a Mac (this computer runs ${sys.platform}). Nothing was changed.`,
      2,
    );
  if (sub === 'setup')
    return appleSetup(sys, {
      for: o.for,
      profile: o.profile,
      slot: o.slot,
      limits: {
        wallMinutes: o['wall-minutes'],
        runsPerDay: o['runs-per-day'],
        waiting: o.waiting,
        diskFloorGb: o['disk-floor-gb'],
        runWriteGb: o['run-write-gb'],
      },
    });
  if (sub === 'remove') return appleRemove(sys, { slot: o.slot });
  throw new AdminError('usage: apple setup --for <user> --profile <file> | apple remove --slot 1', 64);
}
// ================================================================================================ apple: end

const USAGE = `usage: sudo ${SELF_PATH} <command> [options]
  user create
  service install [--runner-root <dir>] [--ca-file <pem>] [--start]
                  [--merge-check-cpu <n>%] [--merge-check-memory <n>G] | service remove
  command install | command remove   (/usr/local/bin/<app user>: runs the Guildwise app as its user; exit 3: a file of
                                      that name that is not a Guildwise command was left as it is)
  docker rootless|none [--user <name>]
  docker host --accept-root-equivalent [--desktop-socket /Users/<u>/.docker/run/docker.sock (macOS)]
  docker shared --docker-socket <path> --accept-shared-daemon
                                 then, as the app user: <app command> policy record-shared-docker
  cleanup-legacy [--data-dir <dir>]
  readers add|remove <user> [--path <clones folder>]
  migrate-user [--from <user>] [--to <user>] [--data-dir <dir>] | migrate-user --finish
  apply --yes | --runner-user dedicated|current [--docker rootless|host|shared|none] [--accept-root-equivalent]
        [--accept-shared-daemon --docker-socket <path>] [--desktop-socket <path>] [--runner-root <dir>]
        [--ca-file <pem>] [--start]
  verify
  fix <id...> [--json] | fix --needed   (administrator fixes: userns-bwrap, set-up-docker, merge-check-unit; --json: exit 0 once all ran)
  service start|stop|restart
  app-link --for-user <name> | --stdout (the Windows app, inside WSL) [--port <n>] [--data-dir <dir>]
           [--first-choice] (a new computer: its first link allows one safety choice in the app)
  pair --server <url> --code <code>
  uninstall [--user <person> [--data-dir <dir>]]   (shows the list, then asks you to type UNINSTALL; root even for --dry-run)
  apple setup --for <user> --profile <file> [--wall-minutes n] [--runs-per-day n] [--waiting n] [--disk-floor-gb n]
              [--run-write-gb n] | apple remove --slot 1   (macOS: Apple builds; the broker copy takes hello|run|reset|stop)
desktop app: --progress-file <name> on fix and service start|stop|restart (/var/run/guildwise-app/<name>.jsonl)
every command: --dry-run (print what would change; changes nothing)
every command: --instance <name> for a named Guildwise app (user, service, CA, Docker of guildwise-runner-<name>)`;

const OPTIONS = {
  'dry-run': { type: 'boolean' },
  instance: { type: 'string' },
  yes: { type: 'boolean' },
  user: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  'data-dir': { type: 'string' },
  'runner-root': { type: 'string' },
  'ca-file': { type: 'string' },
  'merge-check-cpu': { type: 'string' },
  'merge-check-memory': { type: 'string' },
  start: { type: 'boolean' },
  path: { type: 'string' },
  finish: { type: 'boolean' },
  'accept-root-equivalent': { type: 'boolean' },
  'runner-user': { type: 'string' },
  docker: { type: 'string' },
  'accept-shared-daemon': { type: 'boolean' },
  'docker-socket': { type: 'string' },
  'desktop-socket': { type: 'string' },
  // accepted for one-to-one installer flags; handled by the installer and `guildwise-runner setup`
  'devops-orgs': { type: 'string' },
  deploy: { type: 'string' },
  'deploy-pin-commit': { type: 'boolean' },
  'allow-unsigned-from': { type: 'string', multiple: true },
  legacy: { type: 'string' },
  'wsl-distro': { type: 'string' },
  // the desktop app
  'progress-file': { type: 'string' },
  needed: { type: 'boolean' },
  json: { type: 'boolean' },
  stdout: { type: 'boolean' },
  'first-choice': { type: 'boolean' },
  'for-user': { type: 'string' },
  port: { type: 'string' },
  server: { type: 'string' },
  code: { type: 'string' },
  help: { type: 'boolean' },
  // apple setup|remove
  for: { type: 'string' },
  profile: { type: 'string' },
  slot: { type: 'string' },
  'wall-minutes': { type: 'string' },
  'runs-per-day': { type: 'string' },
  waiting: { type: 'string' },
  'disk-floor-gb': { type: 'string' },
  'run-write-gb': { type: 'string' },
};

async function main(argv, sys = realSystem()) {
  try {
    let parsed;
    try {
      parsed = util.parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    } catch (e) {
      checkInterpreter(sys, instanceLayout(toolsInstance(sys.execPath)));
      throw e;
    }
    const { values: o, positionals: pos } = parsed;
    // Only the flag, or the instance's own tools folder, names an instance (no variable: without either nothing changes
    // from before). An instance is managed only by its own copy of the tools: the top-level guildwise-admin refuses
    // --instance, and an instance's copy refuses another instance.
    const own = toolsInstance(sys.execPath);
    const L = instanceLayout(o.instance ?? own);
    checkInterpreter(sys, L);
    if (o.help || pos.length === 0) {
      sys.out(USAGE);
      return pos.length === 0 && !o.help ? 64 : 0;
    }
    sys.dryRun = Boolean(o['dry-run']);
    checkPlatform(sys);
    checkRoot(sys);
    const [cmd, sub, arg] = pos;
    if (cmd === 'user' && sub === 'create') userCreate(sys, { L, name: o.user });
    else if (cmd === 'service' && sub === 'install')
      serviceInstall(sys, {
        L,
        user: o.user,
        runnerRoot: o['runner-root'],
        caFile: o['ca-file'],
        start: o.start,
        mergeCheckCpu: o['merge-check-cpu'],
        mergeCheckMemory: o['merge-check-memory'],
      });
    else if (cmd === 'service' && sub === 'remove') serviceRemove(sys, { L });
    else if (cmd === 'command' && sub === 'install') return commandInstall(sys, { L });
    else if (cmd === 'command' && sub === 'remove') return commandRemove(sys, { L });
    else if (cmd === 'service' && ['start', 'stop', 'restart'].includes(sub)) {
      const progress = openProgress(sys, o['progress-file']);
      progress({ step: 'service', status: 'running', detail: sub });
      serviceControl(sys, sub, { L });
      progress({ step: 'service', status: 'ok', detail: sub });
    } else if (cmd === 'fix') {
      const progress = openProgress(sys, o['progress-file']);
      const ids = pos.slice(1);
      if (o.needed && ids.length) throw new AdminError('give fix ids or --needed, not both', 64);
      const results = o.needed ? adminFixNeeded(sys, { L, progress }) : adminFix(sys, ids, { L, progress });
      // --json (the desktop app): every fix ran and its own result line says how it went, so exit 0; a failed fix
      // must not hide the result lines behind an error (the macOS dialog drops stdout on a non-zero exit)
      return o.json || results.every((r) => r.ok) ? 0 : 1;
    } else if (cmd === 'app-link')
      await appLink(sys, {
        L,
        forUser: o['for-user'],
        stdout: o.stdout,
        firstChoice: o['first-choice'],
        port: o.port,
        dataDir: o['data-dir'],
      });
    else if (cmd === 'pair') adminPair(sys, { L, server: o.server, code: o.code });
    else if (cmd === 'docker' && sub)
      dockerSet(sys, sub, {
        L,
        user: o.user,
        acceptRootEquivalent: o['accept-root-equivalent'],
        acceptSharedDaemon: o['accept-shared-daemon'],
        desktopSocket: o['desktop-socket'],
        dockerSocket: o['docker-socket'],
      });
    else if (cmd === 'cleanup-legacy') cleanupLegacy(sys, { L, user: o.user, dataDir: o['data-dir'] });
    else if (cmd === 'readers' && sub === 'add' && arg)
      readersAdd(sys, arg, { L, user: o.user, path: o.path });
    else if (cmd === 'readers' && sub === 'remove' && arg) readersRemove(sys, arg, { L, user: o.user });
    else if (cmd === 'migrate-user')
      migrateUser(sys, { L, from: o.from, to: o.to, dataDir: o['data-dir'], finish: o.finish });
    else if (cmd === 'apply') await apply(sys, { ...o, L });
    else if (cmd === 'uninstall') return await uninstall(sys, { L, user: o.user, dataDir: o['data-dir'] });
    else if (cmd === 'apple') return await appleAdmin(sys, sub, o);
    else if (cmd === 'verify') return verifyInstall(sys, { L, user: o.user }).length === 0 ? 0 : 1;
    else {
      sys.err(USAGE);
      return 64;
    }
    return 0;
  } catch (e) {
    if (e instanceof AdminError) {
      sys.err(`guildwise-admin: ${e.message}`);
      return e.exitCode;
    }
    if (e && e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      sys.err(`guildwise-admin: ${e.message}`);
      return 64;
    }
    throw e;
  }
}

module.exports = {
  ADMIN_DIR,
  NODE_PATH,
  SELF_PATH,
  RUNNER_USER,
  READERS_GROUP,
  RUNNER_FLOOR,
  SUDOERS_SUDO,
  SUDOERS_DOCKER,
  MIGRATE_MARKER,
  SYSTEMD_UNIT,
  LAUNCHD_PLIST,
  RUNNER_CA_FILE,
  MIN_FETCH_GIT,
  INSTANCE_RE,
  RESERVED_INSTANCES,
  AdminError,
  instanceLayout,
  toolsInstance,
  main,
  realSystem,
  unitText,
  plistText,
  parseSubids,
  nextSubidStart,
  apparmorText,
  parseGitVersion,
  versionAtLeast,
  rewriteHome,
  isSecretPath,
  ADMIN_FIX_IDS,
  mergeCheckUnitText,
  mergeCheckTotals,
  PROGRESS_DIR,
  bwrapProfileText,
  SHORT_COMMAND_DIR,
  SHORT_COMMAND_MARKER_RE,
  shortCommandText,
  runnerCmd,
  APPLE_ROOT,
  APPLE_BROKER_PATH,
  APPLE_LIMITS_DEFAULT,
  APPLE_LIMITS_RANGE,
  APPLE_MARK_KEYS,
  APPLE_SIGNING_OFF,
  appleSlotPaths,
  sudoersLine,
  appleProfileRules,
  appleLimitsCheck,
  appleMarkCheck,
  appleSetup,
  appleRemove,
  appleOpenHomes,
  appleAskHomes,
  appleChildPrefix,
  appleChildEnv,
  appleXcodebuildPlan,
  appleCheckRecipeAgain,
  appleReset,
  appleRunVerb,
  appleCaptureRun,
  brokerMain,
  isBrokerFile,
};

if (require.main === module) {
  const entry = isBrokerFile(__filename)
    ? Promise.resolve().then(() => brokerMain(process.argv.slice(2), brokerSystem()))
    : main(process.argv.slice(2));
  entry.then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`guildwise-admin: ${e?.message ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
