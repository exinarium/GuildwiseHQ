import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CEO_NAME, devopsOfferApplies, INVOLVEMENT_WORDS, withCeoName } from '@aom/shared';
import { probeBwrap } from '../box/bwrap.ts';
import { t12Warning } from '../box/t12.ts';
import { entryDir, loadIndex } from '../pairings.ts';
import { daemonSocket, dockerAdminArgs, writeDockerChoice } from '../policy/docker-env.ts';
import { maintenanceOff, maintenanceOn } from '../policy/grants.ts';
import { sealMarkerFor } from '../policy/integrity.ts';
import { cliHint, hintText, prefixFor } from '../policy/local-command.ts';
import { auditMaintenance, MAINTENANCE_WORDS, maintenanceOnFor } from '../policy/maintenance.ts';
import { PIN_COMMIT_ALL, type Policy } from '../policy/schema.ts';
import type { Executor } from '../toolchain/exec.ts';
import { adminCommand, dedicatedUserOf, instanceOfUser, isDedicatedUser } from './admin-command.ts';
import { applyChoices, applyEdit, initialChoices, presetChoices, replacedGrants } from './choices.ts';
import { laterDevopsOffer } from './first-choice.ts';
import { saveInvolvementAnswer } from './involvement-choice.ts';
import { readAllOffers } from './offers.ts';
import {
  DESKTOP_SOCKET_RE,
  type DockerMode,
  SetupError,
  type SetupOptions,
  SHARED_SOCKET_RE,
} from './options.ts';
import { policyPath, readPolicy, writePolicy } from './policy-file.ts';
import type { Prompter } from './prompt.ts';
import { runScreen } from './screen.ts';
import { askInvolvementLevel, askSafetyLevel, askTrustProfile, codeFoldersOf } from './trust.ts';
import { clonesDir, ensureClonesDir, gitVersionAtLeast, MIN_FETCH_GIT } from './workspace.ts';

/**
 * `guildwise-runner setup` (R20, unprivileged half): asks on this machine, writes only `policy.json` (mode 600), and
 * prints the exact `guildwise-admin` command (`admin-command.ts`) for anything that needs root. Nothing is
 * taken from the server: what it reports (organizations, roles, DevOps engineers) is shown as a suggestion that
 * defaults to no. Re-runnable; the installer runs it in its "Setting local permissions" step.
 */

export interface SetupDeps {
  home: string;
  /** Effective uid; 0 refuses. */
  uid: number;
  username: string;
  /** quiet-approvals T12: tests skip asking the real Docker daemon. */
  skipT12Check?: boolean;
  platform: NodeJS.Platform;
  /** The runner data directory (`~/.aom-runner`), whose pairings carry the keys and the server's offers. */
  dataRoot: string;
  policyFile?: string;
  /** null: no questions (non-interactive); every unanswered step takes the safe value. */
  prompter: Prompter | null;
  out: (line: string) => void;
  exec: Executor;
  /**
   * Item 6 of the screen: installs a helper into the runner user's own folder with checksum verification
   * (`toolchain/extras.ts`). Absent: nothing is installed and the command is printed instead.
   */
  installExtra?: (name: 'yt-dlp') => Promise<{ ok: boolean; detail: string }>;
  /** Item 11: is the runner's own E2E browser pinned for this platform, and already in the shared cache? */
  e2eBrowserStatus?: () => { supported: boolean; installed: boolean };
  /**
   * Item 11: installs the runner's own Playwright Chromium into the shared browser cache (checksum-verified, the same
   * path the environment check uses). `libs`: the missing-libraries report after an ok install (null: none missing).
   */
  installE2eBrowser?: () => Promise<{
    ok: boolean;
    detail: string;
    libs?: { detail: string; fix?: string } | null;
  }>;
}

/** A status probe that throws only hides the line (setup never fails on it). */
function safeE2eStatus(f: () => { supported: boolean; installed: boolean }): {
  supported: boolean;
  installed: boolean;
} {
  try {
    return f();
  } catch {
    return { supported: false, installed: false };
  }
}

export interface SetupResult {
  policy: Policy | null;
  adminCommands: string[];
  /** 0 done; 3 the root part (a dedicated user) must happen first, nothing was written. */
  exitCode: number;
  wrote: boolean;
}

/** The owner's words (OWNER-TODO 2026-11-21) for Docker that is not rootless. */
/** Owner 2026-11-21: "UAT will not use github and it should be able to setup through the UI". Never required. */
export const GITHUB_OPTIONAL =
  '  (optional) gh auth login, only for GitHub repositories; repositories and set-up can come through the Guildwise UI';
export const ROOTFUL_WARNING = 'Docker detected, not running in rootless mode';
export const MAC_DOCKER_WARNING =
  'Docker Desktop: containers can read and write the folders Docker Desktop shares, by default all of /Users, your files included; narrow them in Settings > Resources > File sharing.';
export const SHARED_WARNING =
  "The Guildwise app joins that daemon's group: it can then control every container on that daemon. Guildwise apps that share a daemon can each control the other's containers; your typed acceptance records that you chose it.";
const SHARED_DAEMON_PHRASE = 'shared-daemon';
const CHANGE_DOCKER_PHRASE = 'change-docker';

function canonicalSocket(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The groups of the user that own a Docker socket (or `docker`): any of them reaches a daemon that is not the runner's
 * own. Read with `id -nG`, `stat -c %g` on the sockets and `getent group`, so it works as the unprivileged user.
 */
async function dockerGroupsOf(deps: SetupDeps): Promise<string[]> {
  const mine = (await deps.exec.run('id', ['-nG'])).stdout.trim().split(/\s+/).filter(Boolean);
  const r = await deps.exec.run('sh', [
    '-c',
    'for s in /var/run/docker.sock /run/docker.sock /run/*/docker.sock; do [ -S "$s" ] && stat -L -c %g "$s"; done 2>/dev/null | sort -u | while read g; do getent group "$g" | cut -d: -f1; done',
  ]);
  const owning = new Set(['docker', ...r.stdout.trim().split(/\s+/).filter(Boolean)]);
  return mine.filter((g) => owning.has(g));
}

const ROOT_EQUIVALENT_PHRASE = 'root-equivalent';
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function pairingDirsOf(dataRoot: string): string[] {
  try {
    return loadIndex(dataRoot).pairings.map((e) => entryDir(dataRoot, e));
  } catch {
    return [];
  }
}

/**
 * The command that runs setup as the dedicated user. sudo's `secure_path` never finds a bare `guildwise-runner`, so it is
 * the absolute path in that user's home (Linux `/home/<user>`, macOS `/var/<user>`, as guildwise-admin creates them).
 */
export function dedicatedSetupCommand(platform: NodeJS.Platform, instance: string | null): string {
  const user = dedicatedUserOf(instance);
  const home = platform === 'darwin' ? `/var/${user}` : `/home/${user}`;
  return hintText(prefixFor({ username: user, home }), 'setup');
}

/** A command to run later as this runner user: its short command when in place, else the full form. */
const setupHint = (deps: Pick<SetupDeps, 'username' | 'home'>, sub: string): string =>
  hintText(prefixFor({ username: deps.username, home: deps.home }), sub);

export async function runSetup(deps: SetupDeps, opts: SetupOptions): Promise<SetupResult> {
  if (deps.uid === 0)
    throw new SetupError(
      `\`${cliHint('setup')}\` refuses to run as root. Run it as the Guildwise app's own user (\`${dedicatedSetupCommand(deps.platform, opts.instance ?? null)}\`); the root steps it needs are printed for \`guildwise-admin\`.`,
    );
  // a named instance is the user it runs as (guildwise-runner-<name>); --instance may only confirm it
  const ownInstance = instanceOfUser(deps.username);
  if (opts.instance !== undefined && isDedicatedUser(deps.username) && opts.instance !== ownInstance)
    throw new SetupError(
      `this is ${deps.username}, not the Guildwise app's own user of instance ${opts.instance} (${dedicatedUserOf(opts.instance)}): run setup as that user`,
    );
  const instance = ownInstance ?? opts.instance ?? null;
  const DEDICATED_USER = dedicatedUserOf(instance);
  const adminCmd = (args: readonly string[]) => adminCommand(args, instance);
  // guided (the terminal installer): every question takes the --yes value; only the safety choice is asked below
  const p = opts.yes || opts.guided ? null : deps.prompter;
  const say = deps.out;
  // guided: the installer prints one line for the step, so the long notes and the summary table stay quiet
  const note = opts.guided ? (_line: string) => {} : say;
  const policyFile = deps.policyFile ?? policyPath(deps.home);
  const current = readPolicy(policyFile, sealMarkerFor(deps.dataRoot));
  const next: Policy = structuredClone(current);
  const admin: string[] = [];
  const dirs = pairingDirsOf(deps.dataRoot);
  const posix = deps.platform !== 'win32';

  // ---- 1. runner user [R20 step 1, R18-P]
  let mode: 'dedicated' | 'current';
  if (!posix) mode = 'current';
  else if (isDedicatedUser(deps.username)) mode = 'dedicated';
  else {
    const want =
      opts.runnerUser ??
      (p
        ? (await p.confirm(
            `Give the Guildwise app its own private space, the user ${DEDICATED_USER} (recommended)?`,
            true,
          ))
          ? 'dedicated'
          : 'current'
        : 'dedicated');
    if (want === 'dedicated') {
      say(
        `The Guildwise app should run as ${DEDICATED_USER}, not as ${deps.username}. As an administrator, run:`,
      );
      const cmds = [
        adminCmd(['user', 'create']),
        adminCmd(['service', 'install']),
        adminCmd(['migrate-user', '--from', deps.username]),
      ];
      for (const c of cmds) say(`  ${c}`);
      say(
        `(migrate-user only if this user already has a 1.10.0 install of the Guildwise app to move.) Then run setup as that user:`,
      );
      say(`  ${dedicatedSetupCommand(deps.platform, instance)}${instance ? ` --instance ${instance}` : ''}`);
      return { policy: null, adminCommands: cmds, exitCode: 3, wrote: false };
    }
    if (instance)
      throw new SetupError(
        `--instance ${instance} needs the Guildwise app's own user ${DEDICATED_USER} (not --runner-user current)`,
      );
    mode = 'current';
    say(
      `The Guildwise app keeps running as ${deps.username}. It refuses to start while ${deps.username} is root-equivalent (passwordless sudo, the docker group, a writable socket of another Docker daemon) unless you accept that below.`,
    );
  }
  next.runnerUser = {
    mode,
    name: deps.username,
    ...(opts.wslDistroName
      ? { wslDistro: opts.wslDistroName }
      : current.runnerUser?.wslDistro
        ? { wslDistro: current.runnerUser.wslDistro }
        : {}),
  };

  // ---- 2. own clones [rv6-3, rv7-13]
  const clones = clonesDir(deps.home, mode);
  ensureClonesDir(clones);
  note(
    `The Guildwise app works only in its own clones under ${clones}; you get its work through git (by default it pushes branches to your remote).`,
  );
  if (p && posix && mode === 'dedicated') {
    if (
      await p.confirm(
        "Also let a person on this machine fetch from the Guildwise app's clones (read-only)?",
        false,
      )
    ) {
      const gv = await deps.exec.run('git', ['--version']);
      if (!gitVersionAtLeast(gv.stdout, MIN_FETCH_GIT))
        say(
          `That needs git ${MIN_FETCH_GIT} or newer (found: ${gv.stdout.trim() || 'none'}); only the remote route is offered.`,
        );
      else {
        const who = (await p.text('Their user name on this machine:')).trim();
        // never another runner user: two instances never read each other's clones
        if (!USER_RE.test(who) || isDedicatedUser(who)) say(`Not a user name: ${who}; skipped.`);
        else admin.push(adminCmd(['readers', 'add', who]));
      }
    }
  }

  // ---- 3. the one screen (easy-runner-setup): names from the server, safe defaults, starts from the current policy [S4]
  const offered = readAllOffers(dirs);
  const offers = offered.orgs;
  const found0 = opts.dockerFound ?? (current.docker === 'rootless' ? 'own' : 'none');
  if (found0 === 'rootful' && !opts.docker && posix && deps.platform !== 'darwin') say(ROOTFUL_WARNING);
  let choices = initialChoices({
    current,
    orgs: offers,
    repos: offered.repos,
    opts,
    platform: deps.platform,
    interactive: p !== null,
    ...(deps.e2eBrowserStatus ? { e2eBrowser: safeE2eStatus(deps.e2eBrowserStatus) } : {}),
  });
  // A12.4: the Standard block, before the screen; only a person at this keyboard can type the sentence
  const codeFolders = () =>
    codeFoldersOf(dirs, clones, {
      home: deps.home,
      policyRoot: dirname(policyFile),
      runnerRoot: deps.dataRoot,
      worktrees: join(deps.dataRoot, 'worktrees'),
    });
  // A11: the one safety choice (A6), sealed through the same presetChoices + applyChoices as the app (GWP-30 repos
  // included). Without a keyboard nothing is chosen here: the profile stays as it is (Strict on a fresh install).
  if (opts.guided && !opts.yes && deps.prompter) {
    const code = codeFolders();
    const level = await askSafetyLevel(deps.prompter, say);
    choices = presetChoices({ ...choices, codeFolders: code.folders }, level);
    say(
      `${level === 'balanced' ? 'Balanced' : 'Strict'}: see the 12 settings behind this choice: ${setupHint(deps, 'setup')}`,
    );
    // GW2-07 1.1: right after the safety choice, once per organization nobody has answered for; the runner sends it
    let devopsOffered = false;
    for (const o of readAllOffers(dirs).orgs) {
      if (!o.involvement?.ask) continue;
      const lvl = await askInvolvementLevel(deps.prompter, say, o.orgName, o.ceoName);
      try {
        saveInvolvementAnswer(dirs, dirname(policyFile), { orgId: o.orgId, level: lvl });
        say(
          `Involvement: ${INVOLVEMENT_WORDS.levels[lvl].title} for ${o.orgName}. ${withCeoName('You can change what comes to you later in Settings > Ada.', o.ceoName ?? DEFAULT_CEO_NAME)}`,
        );
        // GW2-07 8.1: row 2 on this computer, once per run (it belongs to the computer, not the organization)
        if (!devopsOffered && devopsOfferApplies(lvl)) {
          devopsOffered = true;
          const words = INVOLVEMENT_WORDS.devopsOffer;
          if (level === 'strict') say(withCeoName(words.strictNote, o.ceoName ?? DEFAULT_CEO_NAME));
          else {
            say(words.callout(INVOLVEMENT_WORDS.levels[lvl].title, 'this computer'));
            const a = await deps.prompter.choose(words.terminalChoice, ['1', '2'] as const, '1');
            if (a === '1') choices = applyEdit(choices, '2', 'auto');
          }
        }
      } catch {
        say(
          withCeoName(
            'Involvement: not saved here. You can choose it later in Settings > Ada.',
            o.ceoName ?? DEFAULT_CEO_NAME,
          ),
        );
      }
    }
    // GWP-569: a later computer of organizations that already chose Hands-off or Check-ins gets the same row-2
    // question, only on its first setup (a re-run never asks again); Strict prints nothing new
    const later = laterDevopsOffer(readAllOffers(dirs).orgs);
    if (!devopsOffered && later && current.trustProfile === undefined && level === 'balanced') {
      const words = INVOLVEMENT_WORDS.devopsOffer;
      say(words.callout(INVOLVEMENT_WORDS.levels[later.level].title, 'this computer'));
      const a = await deps.prompter.choose(words.terminalChoice, ['1', '2'] as const, '1');
      if (a === '1') choices = applyEdit(choices, '2', 'auto');
    }
  } else if (p) {
    const code = codeFolders();
    choices = await askTrustProfile({ ...choices, codeFolders: code.folders }, p, say, code.notes);
    choices = await runScreen(choices, p, say);
  }
  applyChoices(choices, next);
  // item 12: the maintenance permission, only as edited at this keyboard (never by a preset or --yes); logged below
  const maintenanceChanges = (choices.maintenance ?? []).filter(
    (m) => m.on !== maintenanceOnFor(current, m.orgId),
  );
  for (const m of maintenanceChanges) {
    const changed = m.on ? maintenanceOn(next, m.orgId) : maintenanceOff(next, m.orgId);
    next.devops = changed.devops;
  }
  // UAT 1.10.0 finding 2: a grant for an agent the server no longer reports moves to the current helper (logged)
  for (const g of replacedGrants(choices))
    say(
      `DevOps grant for ${g.orgName}: now the current helper${g.agentName ? ` "${g.agentName}"` : ''} (agent ${g.to}); the old agent ${g.from} is no longer this computer's helper and was dropped.`,
    );

  // ---- 4. Docker for the runner [R20 step 4, DESIGN deps-without-sudo §3]
  const userArg = mode === 'current' ? ['--user', deps.username] : [];
  const mac = deps.platform === 'darwin';
  const found = opts.dockerFound ?? (current.docker === 'rootless' ? 'own' : 'none');
  let accept = opts.acceptRootEquivalent;
  const typed = async (why: string, phrase: string): Promise<boolean> =>
    p
      ? (await p.text(`${why} Type "${phrase}" to accept (anything else declines):`)).trim() === phrase
      : false;
  // item 3 of the screen; the checks and typed acceptances below are unchanged
  let docker: DockerMode = choices.docker;
  const socket = opts.dockerSocket;
  let acceptShared = opts.acceptSharedDaemon;
  // [S4] a re-run that keeps the same root-equivalent Docker keeps its recorded acceptance
  if (!accept && docker === current.docker && current.acceptRootEquivalent && docker === 'host')
    accept = true;
  // [A26] a re-run keeps the Docker choice unless --docker (or an edit of item 3) asks for another one; the installer's
  // --docker-found / --docker-socket are hints and never count as a change
  const reRun = current.setupDone;
  const curSocket = current.dockerHost?.replace(/^unix:\/\//, '');
  const givenSocket = socket ? canonicalSocket(socket) : undefined;
  const asked =
    reRun &&
    (docker !== current.docker || (docker === 'shared' && !!givenSocket && givenSocket !== curSocket));
  const keep = reRun && !asked;
  if (asked) {
    const sockText = (m: DockerMode, host?: string): string =>
      daemonSocket({ docker: m, ...(host ? { dockerHost: host } : {}) }, deps.uid) ?? 'no socket';
    say(
      `Docker will change from ${current.docker} (${sockText(current.docker, current.dockerHost)}) to ${docker} (${sockText(docker, docker === 'shared' || (docker === 'host' && mac) ? (socket ? `unix://${socket}` : undefined) : undefined)})`,
    );
    const refuse = (): never => {
      throw new SetupError(
        `Not accepted: Docker stays ${current.docker} (${sockText(current.docker, current.dockerHost)}); nothing was written`,
      );
    };
    if (docker === 'rootless' || docker === 'none') {
      if (!opts.acceptDockerChange && !(await typed('', CHANGE_DOCKER_PHRASE))) refuse();
    } else if (docker === 'shared') {
      if (!socket || !SHARED_SOCKET_RE.test(socket))
        throw new SetupError('--docker shared needs --docker-socket /run/<name>/docker.sock');
      if (!acceptShared) {
        say(SHARED_WARNING);
        if (!(await typed('', SHARED_DAEMON_PHRASE))) refuse();
      }
      acceptShared = true;
    } else if (!accept) {
      say(mac ? MAC_DOCKER_WARNING : ROOTFUL_WARNING);
      if (
        !(await typed(
          mac
            ? "Docker Desktop makes the Guildwise app's user root-equivalent inside Docker."
            : "The installed Docker daemon makes the Guildwise app's user root-equivalent.",
          ROOT_EQUIVALENT_PHRASE,
        ))
      )
        refuse();
      accept = true;
    }
  }
  if (!keep && found === 'shared' && socket && docker === 'shared')
    say(`A rootless Docker daemon of another user is running (${socket}).`);
  if (!keep && docker === 'host' && mac) say(MAC_DOCKER_WARNING);
  if (!keep && docker === 'rootless' && (mac || !posix))
    throw new SetupError(
      'rootless Docker is a Linux set-up: on a Mac use Docker Desktop (--docker host), or none',
    );
  if (!keep && docker === 'host' && mac) {
    if (!socket || !DESKTOP_SOCKET_RE.test(socket))
      throw new SetupError(
        '--docker host on a Mac needs --docker-socket /Users/<you>/.docker/run/docker.sock',
      );
  }
  if (!keep && docker === 'host' && !accept) {
    accept = await typed(
      mac
        ? "Docker Desktop makes the Guildwise app's user root-equivalent inside Docker."
        : "The installed Docker daemon makes the Guildwise app's user root-equivalent.",
      ROOT_EQUIVALENT_PHRASE,
    );
    if (!accept) {
      say('Not accepted: the Guildwise app gets no Docker.');
      docker = 'none';
    }
  }
  if (!keep && docker === 'shared' && !asked) {
    if (!socket || !SHARED_SOCKET_RE.test(socket))
      throw new SetupError('--docker shared needs --docker-socket /run/<name>/docker.sock');
    if (!acceptShared) {
      say(SHARED_WARNING);
      acceptShared = await typed('', SHARED_DAEMON_PHRASE);
      if (!acceptShared) {
        say('Not accepted: the Guildwise app gets its own rootless Docker instead.');
        docker = 'rootless';
      }
    }
  }
  // F1: in current-user mode the person's own groups stay as they are; a group that reaches a Docker daemon is refused
  // at start-up, so say so now instead of writing a policy that refuses
  if (mode === 'current' && posix && !mac && (docker === 'rootless' || docker === 'none') && !accept) {
    const reach = await dockerGroupsOf(deps);
    if (reach.length > 0) {
      const why = `${deps.username} is in ${reach.join(', ')}, which reaches a Docker daemon: the Guildwise app would refuse to start (the start-up check), and setup does not change your groups.`;
      if (!p)
        throw new SetupError(
          `${why} Give the Guildwise app its own private space (--runner-user dedicated, recommended) or the installed Docker (--docker host --accept-root-equivalent).`,
        );
      say(why);
      const pick = await p.choose(
        '1) a private space for the Guildwise app (recommended), 2) the installed Docker (root-equivalent)',
        ['1', '2'] as const,
        '1',
      );
      if (pick === '1') {
        const cmds = [adminCmd(['user', 'create']), adminCmd(['service', 'install'])];
        say('As an administrator, run:');
        for (const c of cmds) say(`  ${c}`);
        say(`Then run setup as that user:  ${dedicatedSetupCommand(deps.platform, instance)}`);
        return { policy: null, adminCommands: cmds, exitCode: 3, wrote: false };
      }
      accept = await typed(
        "The installed Docker daemon makes the Guildwise app's user root-equivalent.",
        ROOT_EQUIVALENT_PHRASE,
      );
      if (!accept) throw new SetupError('not accepted: nothing was written');
      docker = 'host';
    }
  }
  if (!accept && p && mode === 'current' && posix)
    accept = await typed(
      `If ${deps.username} is root-equivalent, the Guildwise app refuses to start. Accept starting anyway, with a warning?`,
      ROOT_EQUIVALENT_PHRASE,
    ).catch(() => false);
  if (keep) {
    // untouched: docker, dockerHost, sharedDocker (and the recorded acceptance) stay exactly as the sealed policy has them
    if (accept) next.acceptRootEquivalent = true;
    const args = dockerAdminArgs(
      { ...current, ...(next.runnerUser ? { runnerUser: next.runnerUser } : {}) },
      deps.platform,
    );
    if (args) admin.push(adminCmd(args));
    else if (current.docker === 'none') admin.push(adminCmd(['docker', 'none', ...userArg]));
  } else {
    next.docker = docker;
    next.acceptRootEquivalent = accept;
    delete next.dockerHost;
    if (docker !== 'shared') delete next.sharedDocker;
    if (docker === 'rootless') admin.push(adminCmd(['docker', 'rootless', ...userArg]));
    else if (docker === 'host') {
      if (mac && socket) next.dockerHost = `unix://${socket}`;
      admin.push(
        adminCmd([
          'docker',
          'host',
          '--accept-root-equivalent',
          ...(mac && socket ? ['--desktop-socket', socket] : []),
          ...userArg,
        ]),
      );
    } else if (docker === 'shared' && socket) {
      next.dockerHost = `unix://${socket}`;
      admin.push(
        adminCmd(['docker', 'shared', '--docker-socket', socket, '--accept-shared-daemon', ...userArg]),
      );
    } else if (current.docker !== 'none') admin.push(adminCmd(['docker', 'none', ...userArg]));
  }

  // ---- 5. deploy defaults [R20 step 5]: the mode is item 4 of the screen; pinning to the commit keeps its flag
  // (--deploy-pin-commit binds every deploy target; one target: `guildwise-runner deploy pin-commit on --target <id>`)
  next.deployPinCommitTargets = opts.deployPinCommit ? [PIN_COMMIT_ALL] : current.deployPinCommitTargets;
  if (opts.allowUnsignedFrom) next.allowUnsignedUpdatesFrom = opts.allowUnsignedFrom;
  else if (p && current.allowUnsignedUpdatesFrom.length > 0) {
    const keep: string[] = [];
    for (const o of current.allowUnsignedUpdatesFrom)
      if (
        await p.confirm(
          `Keep accepting unsigned updates of the Guildwise app from ${o} (test machines only)?`,
          true,
        )
      )
        keep.push(o);
    next.allowUnsignedUpdatesFrom = keep;
  }
  if (current.legacyUpdateOrigin && p) {
    const keep = await p.confirm(
      `The Guildwise app on this computer arrived by the old self-update. Keep accepting unsigned updates from your server ${current.legacyUpdateOrigin}, as before?`,
      true,
    );
    if (!keep) delete next.legacyUpdateOrigin;
  }

  // ---- 6. summary [R20 step 6]
  next.startupRefusal = true;
  next.setupDone = true;
  const written = writePolicy(policyFile, next);
  for (const m of maintenanceChanges)
    auditMaintenance(dirname(policyFile), m.orgId, m.on, { method: 'setup' }, null);
  try {
    writeDockerChoice(dirname(policyFile), written, 'setup');
  } catch {
    // a visibility record only; the policy is written
  }
  const orgName = (id: string) => offers.find((o) => o.orgId === id)?.orgName ?? id;
  note('');
  note(`Local policy written to ${policyFile} (mode 600):`);
  note(
    `  app user         ${mode === 'dedicated' ? `${deps.username} (private space${instance ? `, instance ${instance}` : ''})` : `${deps.username} (current user)`}`,
  );
  note(`  clones           ${clones}`);
  note(
    `  trust profile    ${written.trustProfile === 'standard' ? `Balanced${choices.standardAccepted ? ' (accepted at this keyboard)' : ''}` : 'Strict'}`,
  );
  if (written.trustProfile === 'standard') {
    const n = Object.keys(written.dependencyInstallRepos ?? {}).length;
    note(`  dependency installs ${n} ${n === 1 ? 'repository' : 'repositories'} without asking`);
  }
  note(`  DevOps for     ${Object.keys(written.devops.agents).map(orgName).join(', ') || 'no organization'}`);
  // only a switch made in this run is named (an untouched permission leaves the summary as it was)
  for (const m of maintenanceChanges)
    note(
      `  ${MAINTENANCE_WORDS.title} for ${m.orgName}: ${maintenanceOnFor(written, m.orgId) ? 'on' : 'off'}`,
    );
  note(`  website tasks    ${written.devopsRequests === 'ask' ? 'ask me first' : 'start without asking'}`);
  note(
    `  tool downloads   ${written.toolInstall === true ? 'without asking (checksum-checked)' : 'ask me first'}`,
  );
  note(`  daily tidy-up    ${written.hygiene === 'run' ? 'fixed routine, without asking' : 'ask me first'}`);
  note(
    `  Docker           ${written.docker}${written.acceptRootEquivalent ? ' (root-equivalence accepted)' : ''}${keep ? ', unchanged' : ''}`,
  );
  // quiet-approvals Rework 1 (REVIEW S4): DevOps needs bubblewrap 0.8 or newer for its safety box (Linux)
  if (deps.platform === 'linux' && !deps.skipT12Check) {
    const bw = probeBwrap();
    if (!bw.ok) say(`  WARNING          DevOps cannot work on this computer yet: ${bw.reason}`);
  }
  // quiet-approvals T12: the installer warns too when this Docker also runs a Guildwise server stack
  if (written.docker !== 'none' && !deps.skipT12Check) {
    const t12 = t12Warning({
      ...process.env,
      ...(written.dockerHost ? { DOCKER_HOST: written.dockerHost } : {}),
    });
    if (t12) say(`  WARNING          ${t12}`);
  }
  const bound = written.deployPinCommitTargets;
  note(
    `  deploys          ${written.deploy}${bound.includes(PIN_COMMIT_ALL) ? ', pinned to the commit for every target' : bound.length ? `, pinned to the commit for ${bound.length} target${bound.length === 1 ? '' : 's'}` : ''}`,
  );
  note(
    `  install scripts  ${Object.keys(written.installScripts).length} repositor${Object.keys(written.installScripts).length === 1 ? 'y' : 'ies'} allowed`,
  );
  if (written.allowUnsignedUpdatesFrom.length > 0)
    note(`  unsigned updates from ${written.allowUnsignedUpdatesFrom.join(', ')}`);
  note(
    '  start-up refusal on (the Guildwise app refuses to start as a root-equivalent user unless accepted)',
  );
  // item 6: yt-dlp in the runner's own folder (never system-wide) [S5]
  if (choices.ytdlp) {
    if (deps.installExtra) {
      const r = await deps.installExtra('yt-dlp').catch((err: unknown) => ({
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      }));
      say(
        r.ok
          ? `  video transcripts yt-dlp installed in the Guildwise app's own folder (${r.detail})`
          : `  video transcripts yt-dlp not installed: ${r.detail}. Later: ${setupHint(deps, 'extras install yt-dlp')}`,
      );
    } else say(`  video transcripts run later: ${setupHint(deps, 'extras install yt-dlp')}`);
  } else say('  video transcripts off (yt-dlp not installed)');
  // item 11: the end-to-end test browser in the shared browser cache (opt-in; never a package install, never a failure)
  if (choices.e2eBrowserSupported) {
    const later = `The environment check installs it when a project needs it (Check again), or run ${setupHint(deps, 'setup --with-playwright-browser')}`;
    if (choices.e2eBrowserInstalled) say('  E2E browser      already installed in the shared browser cache');
    else if (!choices.e2eBrowser)
      say('  E2E browser      not installed now (the environment check installs it when a project needs it)');
    else if (!deps.installE2eBrowser) say(`  E2E browser      not installed now. ${later}`);
    else {
      const r = await deps.installE2eBrowser().catch((err: unknown) => ({
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        libs: null,
      }));
      if (!r.ok) say(`  E2E browser      not installed: ${r.detail}. ${later}`);
      else if (r.libs)
        say(
          `  E2E browser      installed, but it cannot start yet: ${r.libs.detail}${r.libs.fix ? `. ${r.libs.fix}` : ''}`,
        );
      else say(`  E2E browser      ${r.detail}`);
    }
  }
  if (admin.length > 0) {
    say('');
    say('Finish the root part as an administrator:');
    for (const c of admin) say(`  ${c}`);
  }
  // installer-policy-seal: root never writes policy.json; the runner records the shared daemon in its sealed policy itself
  if (written.docker === 'shared' && !(keep && written.sharedDocker)) {
    say(`Then, as ${deps.username}, record the shared Docker daemon in the sealed policy:`);
    say(
      `  ${setupHint(deps, 'policy record-shared-docker')}${mode === 'current' ? '   (after logging out and in again, so the new group counts)' : ''}`,
    );
  }
  note('');
  note(
    `Sign in as ${deps.username} where the Guildwise app needs it (logins are never copied from another user):`,
  );
  if (deps.platform === 'darwin' && mode === 'dedicated') {
    note(
      `  claude setup-token   then: ${cliHint('auth oauth-token')}   (a daemon user has no login keychain)`,
    );
    note(GITHUB_OPTIONAL);
  } else {
    note('  claude               (sign in, then /exit)');
    note(GITHUB_OPTIONAL);
  }
  return { policy: written, adminCommands: admin, exitCode: 0, wrote: true };
}
