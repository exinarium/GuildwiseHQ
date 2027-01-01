#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname, platform, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  APP_ERROR_TEXT,
  ClaudeAccountKeySchema,
  CONNECTABLE_FORGES,
  type ConnectableForge,
  devcontainerText,
  FORGE_LABELS,
  INTEGRATION_STATE_LABELS,
  mergeCheckVerdict,
  RunnerPairRequestSchema,
} from '@aom/shared';
import { Command } from 'commander';
import { execa } from 'execa';
import { rememberConfigFolders } from './adapters/account-folders.ts';
import {
  checkAccountDir,
  ensureClaudeAccount,
  registerAccount,
  safeAccountDir,
  setAccountDir,
  setAccountSource,
  unregisterAccount,
} from './adapters/claude-account-provision.ts';
import { displayDir, expandHome } from './adapters/claude-accounts.ts';
import { withLock } from './adapters/claude-auth.ts';
import { removeAccountCopiesLocked } from './adapters/login-copies.ts';
import { fixPlatformOf, readOsRelease, startAppApiFromLink } from './app-api/link.ts';
import { pairForApp } from './app-api/pair.ts';
import {
  type AppsConnectOptions,
  appProviderOf,
  appsConnect,
  appsList,
  readAppKey,
  readHiddenPem,
} from './apps/cli.ts';
import { loadConfig, saveConfig } from './config.ts';
import { toWsUrl, UNPAIRED_MESSAGE } from './connection/client.ts';
import { rotateTokenByHand } from './connection/rotate.ts';
import { listGatewayModels, setGatewayBackend, writeOverrideRequest } from './direct/backend-cli.ts';
import { ProviderStore } from './direct/store.ts';
import { realDoctorProbes } from './doctor/probes.ts';
import {
  buildReport,
  evaluateDoctor,
  exitCodeOf,
  renderJson,
  renderLines,
  renderText,
  statesOf,
} from './doctor/run.ts';
import { JiraCredentialStore, jiraFile } from './external/jira-store.ts';
import { connectSteps, describeConnection, sshUploadHelp, touchRecheck } from './forge/connect.ts';
import { gitCredential } from './forge/git-credential.ts';
import { fileAccessStore } from './forge/github-access.ts';
import { AzureDevOpsForge, defaultHost, FileTokenStore, GitHubForge, gitConnections } from './forge/index.ts';
import { privateGhPaths } from './forge/private-gh.ts';
import { bindRepoLimit } from './forge/repo-limit.ts';
import { runSshAction, SshSettingsStore } from './forge/ssh.ts';
import {
  STATUS_TOKEN_SETTINGS_LINES,
  saveStatusToken,
  statusTokenStatusLines,
} from './forge/status-token-cli.ts';
import { FileStatusTokenStore } from './forge/status-tokens.ts';
import { scanAllRepos, withRemote } from './git/repo-scan.ts';
import { caLine, caPem, loadInstanceCa, serverFetch } from './health/instance-ca.ts';
import { readReadiness, SETTLE_DEFAULTS, waitReady } from './health/readiness.ts';
import { installErrorHandlers } from './health/runner-error.ts';
import { RunnerHost } from './host.ts';
import { AutomatedAppIntegration } from './integrations/automated-app.ts';
import { ClaudeCredentialStore, claudeAccountFile, claudeFile } from './integrations/claude-store.ts';
import { headlessAdapters, headlessEnv } from './integrations/headless.ts';
import { JiraIntegration } from './integrations/jira.ts';
import { isFailure, type Outcome } from './integrations/types.ts';
import { leaveCommand, MAX_LEAVE_TIMEOUT_SEC } from './leave-command.ts';
import { createLogger } from './log.ts';
import { MergeCheckClient } from './merge-check/client.ts';
import { createMergeCheckService } from './merge-check/main.ts';
import { mergeCheckSocket } from './merge-check/service.ts';
import { changeOrgFolder, ORG_ID_RE } from './org-folder.ts';
import {
  exportPairingProof,
  NEW_WORKSTATION_CONSEQUENCES,
  pairCredential,
  pairNextStep,
  pairWithServer,
  parseOfficeFlags,
  RelinkRefusedError,
  serviceRunsHere,
} from './pair-request.ts';
import {
  entryConfigPath,
  entryDir,
  findPairing,
  isMachinePrimary,
  loadIndex,
  type PairingEntry,
  removePairing,
  saveIndex,
} from './pairings.ts';
import { resolveDataDir, runnerPaths } from './paths.ts';
import { defaultAuthority } from './policy/authority.ts';
import { ceoTurn, defaultCliDeps, registerPolicyCommands } from './policy/cli.ts';
import {
  applyDockerEnv,
  dockerChoiceNotice,
  missingDockerSocket,
  readDockerChoice,
  writeDockerChoice,
} from './policy/docker-env.ts';
import { HeldStore } from './policy/held.ts';
import { cliHint } from './policy/local-command.ts';
import { PasskeyStore } from './policy/passkey-store.ts';
import { decideStartup, probeHost, STARTUP_REFUSED_EXIT } from './policy/startup.ts';
import { NarrowingStore, PolicyStore, policyDir } from './policy/store.ts';
import { type RunnerFixDeps, renderFixJson, runRunnerFixes } from './preflight/fixes.ts';
import { addRelayIntegration, removeRelayIntegration } from './relay/config.ts';
import { WhatsAppSecretStore } from './relay/whatsapp/store.ts';
// Types only: a value import from the benchmark would bundle benchmarks/ into the release (see load.ts).
import type {
  CompareArgs as CompareBenchmarkArgs,
  RunArgs as RunBenchmarkArgs,
} from './review/benchmark/cli.ts';
import { DEFAULT_SET as DEFAULT_BENCHMARK_SET } from './review/benchmark/default-set.ts';
import { loadReviewBenchmark } from './review/benchmark/load.ts';
import { reviewerTokenStatusLines, setReviewerToken } from './review/reviewer-token-cli.ts';
import { FileReviewerTokenStore } from './review/reviewer-tokens.ts';
import { fileKeyOf, RunnerKeys } from './secrets/keys.ts';
import { legacyDockerNote, removeLegacySudoVault } from './secrets/legacy-sudo.ts';
import { registerSecret } from './secrets/redact.ts';
import {
  ADMIN_DIR,
  adminDirOf,
  currentUser,
  instanceOfUser,
  instanceStartupPaths,
} from './setup/admin-command.ts';
import { installE2eBrowserNow, registerSetupCommand } from './setup/command.ts';
import {
  aiSignInMethod,
  type ConnectTarget,
  runTerminalLogin,
  terminalOwnsSignIn,
} from './setup/connect-terminal.ts';
import { githubAfterSignIn } from './setup/github-choice.ts';
import { involvementService } from './setup/involvement-service.ts';
import { writeOffers } from './setup/offers.ts';
import { devopsOfferService, type SafetyServiceDeps, safetyService } from './setup/safety-service.ts';
import { pairingDirsOf } from './setup/setup.ts';
import { chromiumPdfRenderer, pdfRepairable, pdfStatusText } from './storage/pdf.ts';
import { detectStacks, viewOf } from './toolchain/detect.ts';
import { holdForRestart } from './toolchain/ensure-lock.ts';
import { realExecutor } from './toolchain/exec.ts';
import { EXTRAS, installExtra, isExtraId, keepingToolPin } from './toolchain/extras.ts';
import { preparePairing } from './up.ts';
import { detectServiceMode, scheduleRestart } from './update/apply.ts';
import { readInstalledBuild } from './update/build.ts';
import { detectLayout, ensureGuildwiseAlias } from './update/layout.ts';
import { currentReleaseProof } from './update/proof.ts';
import { Updater } from './update/updater.ts';
import { RUNNER_VERSION } from './version.ts';
import { localWindowOffers } from './window/api.ts';
import { audit } from './window/audit.ts';
import {
  passkeyRegistrationState,
  registerApprovalsCommands,
  startPasskeyRegistration,
} from './window/cli.ts';
import { type OfficeWindowDeps, startApprovalsWindow } from './window/server.ts';

const dataDirOpt = [
  '--data-dir <path>',
  'data folder of the Guildwise app (default: $AOM_RUNNER_HOME or ~/.aom-runner)',
] as const;
const mockEnabled = (flag?: boolean) => flag === true || process.env.AOM_RUNNER_MOCK === '1';

const pairingOpt = [
  '--pairing <id|name>',
  `which pairing of this machine (see \`${cliHint('pairings')}\`); default: the first, or all for \`repos add\``,
] as const;

/** The pairings a command works on: the one named by --pairing, else all of them. */
function selectPairings(opts: { dataDir?: string; pairing?: string }): {
  root: string;
  entries: PairingEntry[];
} {
  const root = resolveDataDir(opts.dataDir);
  const index = loadIndex(root);
  if (index.pairings.length === 0)
    throw new Error(
      `No config of the Guildwise app at ${runnerPaths(root).config}. Run \`${cliHint('pair')}\` first.`,
    );
  return { root, entries: opts.pairing ? [findPairing(index, opts.pairing)] : index.pairings };
}

/** The data directory of the one pairing a command works on (--pairing, else the first). */
function pairingPaths(opts: { dataDir?: string; pairing?: string }) {
  const { root, entries } = selectPairings(opts);
  const first = entries[0] as PairingEntry;
  return runnerPaths(entryDir(root, first));
}

async function pair(opts: {
  server: string;
  code?: string;
  linkTokenStdin?: boolean;
  name?: string;
  dataDir?: string;
  mock?: boolean;
  newWorkstation?: boolean;
  office?: boolean;
  officeReason?: string;
  previousFile?: string;
}): Promise<void> {
  const root = resolveDataDir(opts.dataDir);
  const name = opts.name ?? hostname();
  const office = parseOfficeFlags(opts);
  if (office && platform() !== 'win32')
    throw new Error('Office work only is for Windows PCs that cannot run the Linux feature.');
  const credential = await pairCredential(opts, async () => {
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) {
      rl.close();
      return line;
    }
    return '';
  });
  const body = RunnerPairRequestSchema.parse({
    ...credential,
    name,
    platform: platform(),
    hostname: hostname(),
    runnerVersion: RUNNER_VERSION,
    // R18-U, R27: the signed-release proof the installer kept (required where "Only signed runners" is on)
    ...(() => {
      const release = currentReleaseProof(RUNNER_VERSION);
      return release ? { release } : {};
    })(),
  });
  let out: Awaited<ReturnType<typeof pairWithServer>>;
  try {
    out = await pairWithServer({
      root,
      server: opts.server,
      ...('code' in credential ? { code: credential.code } : {}),
      name,
      body,
      mock: mockEnabled(opts.mock),
      ...(opts.newWorkstation ? { newWorkstation: true } : {}),
      ...(office ? { office } : {}),
      ...(opts.previousFile ? { previousFile: opts.previousFile } : {}),
    });
  } catch (err) {
    if (err instanceof RelinkRefusedError) {
      // UAT 1.10.0 finding 5: nothing changed here and the code is not spent; the installer asks, the CLI says how
      console.error(`relink_refused (${err.reason}): ${err.message}`);
      console.error(NEW_WORKSTATION_CONSEQUENCES);
      console.error(
        'Nothing was changed. To keep this computer as it is in Guildwise, use a link made while signed in to the same account. To add it as a new computer anyway, run the same command again with --new-workstation.',
      );
      process.exitCode = 4;
      return;
    }
    throw err;
  }
  const { paired, added: r } = out;
  // easy-runner-setup: the names `guildwise-runner setup` shows (organisations, DevOps helpers, repositories)
  if (paired.setupOffers)
    try {
      writeOffers(entryDir(root, r.entry), paired.setupOffers);
    } catch {
      // the next welcome brings them again
    }
  console.log(
    paired.relinked
      ? `Re-linked the same computer ${paired.workstationId}: its agents, DevOps engineer and switches stay. Config written to ${r.configPath} (mode 0600).`
      : `Paired as computer ${paired.workstationId}. Config written to ${r.configPath} (mode 0600).`,
  );
  if (r.count > 1 && !paired.relinked)
    console.log(
      `${r.replaced ? 'Replaced the earlier pairing for' : 'Added next to the existing pairings:'} ${r.entry.id} (${r.count} pairing${r.count === 1 ? '' : 's'} on this machine; the others are untouched). The Guildwise app, when running, starts it within a few seconds.`,
    );
  console.log(
    pairNextStep({ office: !!office, serviceRuns: serviceRunsHere(root, runnerAlive), cmd: cliHint }),
  );
}

/** Pair if needed (idempotent), then run. For servers and containers nobody sits at. */
async function up(opts: {
  server?: string;
  code?: string;
  name?: string;
  dataDir?: string;
  mock?: boolean;
}): Promise<void> {
  const r = await preparePairing(opts);
  console.log(
    r.paired === 'already'
      ? `Already paired (computer ${r.workstationId}); starting.`
      : `Paired as computer ${r.workstationId} (${r.paired}); starting.`,
  );
  if (r.authApplied)
    console.log(`Claude credential from the environment stored in this machine's config (${r.authApplied}).`);
  await start(opts);
}

/** Stores the customer's own Claude credential (read from stdin so it never lands in shell history). */
async function authSet(
  kind: 'api-key' | 'oauth-token',
  opts: { dataDir?: string; pairing?: string },
): Promise<void> {
  let value = '';
  for await (const chunk of process.stdin) value += String(chunk);
  value = value.trim();
  if (!value)
    throw new Error(`Pipe the ${kind} in: \`read -rs K; printf %s "$K" | ${cliHint(`auth ${kind}`)}\``);
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    // secrets/claude.json (mode 0600): a running runner reads it at the next session start, so no restart is needed
    const store = new ClaudeCredentialStore(claudeFile(runnerPaths(entryDir(root, e)).secrets));
    store.save(
      kind === 'api-key'
        ? { authMode: 'api_key', apiKey: value, via: 'cli', method: 'api_key' }
        : { authMode: 'oauth', oauthToken: value, via: 'cli', method: 'oauth_token' },
    );
    touchRecheck(runnerPaths(entryDir(root, e)).secrets);
  }
  console.log(
    'Saved on this computer only (mode 0600, secrets/claude.json). The Guildwise app uses it from the next session; no restart is needed.',
  );
}

/** Prints a devcontainer.json for a repository, from the toolchain detection. */
function devcontainer(path: string | undefined, opts: { server: string; name?: string }): void {
  const dir = resolve(path ?? '.');
  const stacks = detectStacks(viewOf(dir)).map((d) => ({ id: d.id, params: d.params }));
  process.stdout.write(
    devcontainerText({ name: opts.name ?? 'Guildwise computer', serverUrl: opts.server, stacks }),
  );
}

/** `merge-check serve`: the service process (its own system unit; exits 0 when `current` moves to another version). */
async function mergeCheckServe(opts: { dataDir?: string }): Promise<void> {
  const { root, entries } = selectPairings(opts);
  const paths = runnerPaths(root);
  const log = createLogger(join(paths.logs, 'merge-check.log'));
  const config = loadConfig(entryConfigPath(root, entries[0] as PairingEntry));
  const layout = detectLayout(process.argv[1]);
  const service = createMergeCheckService({
    dataDir: root,
    config,
    version: RUNNER_VERSION,
    packageDir: layout?.packageDir ?? resolve(dirname(process.argv[1] ?? '.'), '..'),
    ...(layout ? { currentLink: layout.current } : {}),
    log,
  });
  await service.recover();
  await service.listen();
  service.watchUpdates();
  log.info(`merge-check ${RUNNER_VERSION} serving (${service.healthView().unavailable ?? 'ready'})`);
  void service.runProbes();
  const stop = () => void service.stop().then(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function mergeCheckStatus(opts: { dataDir?: string }): Promise<void> {
  const root = resolveDataDir(opts.dataDir);
  try {
    const h = await new MergeCheckClient(mergeCheckSocket(root), 5_000).health();
    console.log(JSON.stringify(h, null, 2));
  } catch (err) {
    console.error(
      `the merge-check service does not answer: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }
}

async function mergeCheckRun(opts: { dataDir?: string; job: string }): Promise<void> {
  const root = resolveDataDir(opts.dataDir);
  const job = JSON.parse(readFileSync(resolve(opts.job), 'utf8'));
  const view = await new MergeCheckClient(mergeCheckSocket(root)).run(job);
  console.log(JSON.stringify(view, null, 2));
  process.exitCode = view.result && mergeCheckVerdict(view.result) === 'passed' ? 0 : 1;
}

async function start(opts: { dataDir?: string; mock?: boolean }): Promise<void> {
  const paths = runnerPaths(resolveDataDir(opts.dataDir));
  const log = createLogger(paths.runnerLog);
  const override = process.env.AOM_RUNNER_MAX_SHIFT_MS
    ? Number(process.env.AOM_RUNNER_MAX_SHIFT_MS)
    : undefined;
  const mock = mockEnabled(opts.mock);
  let updater: Updater | undefined;
  let finish: (code: number) => void = () => undefined;
  const layout = mock ? null : detectLayout(process.argv[1]);
  const serviceMode = layout ? detectServiceMode(layout) : null;
  // A hand run trusts the instance CA on its own connections to the server only; the service has NODE_EXTRA_CA_CERTS
  // ('env': nothing to add, everything as before).
  const instanceCa = mock ? null : loadInstanceCa();
  if (instanceCa?.kind === 'refused') log.warn(`Server certificate: ${caLine(instanceCa)?.detail}`);
  const serverCa = instanceCa ? caPem(instanceCa) : undefined;
  const updaterFetch = serverFetch(serverCa);
  if (layout && ensureGuildwiseAlias(layout))
    log.info('added the guildwise-runner command next to aom-runner');
  /** The safe-mode pin the server sent before the updater existed (welcome comes first). */
  let pendingPin: string | null = null;
  // R18-P, R21: the start-up check, before connecting. It refuses where policy.json says so or where a server of this
  // machine said "Only signed runners" is on (cached from its last welcome); otherwise it only warns.
  const policyStore = new PolicyStore();
  const narrowing = new NarrowingStore();
  // 1.10.0 (deps-without-sudo): the sealed sudo password is deleted unread, before anything else reads secrets/
  if (!mock) {
    const dataRoot = resolveDataDir(opts.dataDir);
    let dirs: string[] = [dataRoot];
    try {
      const listed = loadIndex(dataRoot).pairings.map((e) => entryDir(dataRoot, e));
      if (listed.length > 0) dirs = [...new Set([dataRoot, ...listed])];
    } catch {
      // no index: the data root is the only pairing
    }
    removeLegacySudoVault(dirs, log);
    const note = legacyDockerNote(policyStore.file);
    if (note) log.warn(note);
  }
  const startupPaths = [
    policyDir(),
    policyStore.file,
    ...(layout ? [layout.root, layout.packageDir] : []),
    ADMIN_DIR,
    // the root-owned rootless Docker binaries of this runner (deps-without-sudo §4)
    join(adminDirOf(instanceOfUser(currentUser())), 'docker'),
    // a named instance's root-owned CA copy and approvals (`/etc/guildwise-runner-<name>`): never another user's
    ...instanceStartupPaths(),
  ];
  // Order (deps-without-sudo §4): the first check sees the DOCKER_HOST the runner inherited; then applyDockerEnv points
  // DOCKER_HOST at the daemon policy.json names, and the later checks (after `welcome`) see that one.
  const dockerNotices: string[] = [];
  const startupCheck = async (serverRequiresSigned: boolean) => {
    const policy = policyStore.get();
    // the Docker choice: a socket the policy's mode needs but that is not there, and a mode that changed unnoticed
    dockerNotices.length = 0;
    if (!mock) {
      const missing = missingDockerSocket(policy, {
        uid: typeof process.getuid === 'function' ? process.getuid() : null,
        instance: instanceOfUser(currentUser()),
      });
      if (missing) dockerNotices.push(missing);
      const rec = readDockerChoice(policyStore.dir);
      if (!rec && policyStore.exists() && !policyStore.read().error)
        writeDockerChoice(policyStore.dir, policy, 'start');
      const changed = dockerChoiceNotice(rec, policy);
      if (changed) dockerNotices.push(changed);
    }
    return decideStartup({
      dockerNotices: [...dockerNotices],
      facts: await probeHost({
        paths: startupPaths,
        ...(policy.docker === 'shared' && policy.sharedDocker
          ? { sharedSocket: policy.sharedDocker.socket }
          : {}),
        // S2: the root-owned docker CLI only, never PATH
        dockerCli: [join(adminDirOf(instanceOfUser(currentUser())), 'docker', 'docker'), '/usr/bin/docker'],
      }),
      policy,
      serverRequiresSigned,
    });
  };
  const first = mock ? ({ action: 'ok' } as const) : await startupCheck(narrowing.requireSignedRunners());
  if (!mock)
    applyDockerEnv(
      policyStore.get(),
      typeof process.getuid === 'function' ? process.getuid() : null,
      adminDirOf(instanceOfUser(currentUser())),
    );
  if (first.action === 'warn')
    for (const r of first.reasons)
      if (dockerNotices.includes(r)) log.warn(`start-up check: ${r}`);
      else
        log.warn(
          `start-up check: ${r}. Run \`${cliHint('setup')}\` on this computer (it shows up in every approve prompt until then).`,
        );
  if (first.action === 'refuse')
    log.error(`start-up refused (exit ${STARTUP_REFUSED_EXIT} after telling the server): ${first.reason}`);
  const policyRead = policyStore.read();
  if (policyRead.error)
    log.error(`${policyStore.file} is invalid (${policyRead.error}): the safe defaults apply`);
  // easy-runner-setup: Approvals on this computer, started before the first hello so it can name the page (never in
  // mock mode, never after a start-up refusal). A taken port serves nothing; the commands keep working.
  let windowState: { port?: number; error?: string } | undefined;
  let hostRef: RunnerHost | undefined;
  const window =
    mock || first.action === 'refuse'
      ? undefined
      : await startApprovalsWindow({
          instance: instanceOfUser(userInfo().username),
          serverOrigins: (() => {
            try {
              return [...new Set(loadIndex(paths.root).pairings.map((e) => new URL(e.serverUrl).origin))];
            } catch {
              return [];
            }
          })(),
          version: RUNNER_VERSION,
          status: () => {
            const running = [...(hostRef?.running.values() ?? [])];
            return {
              connected: Object.fromEntries(
                running.map((r) => [new URL(r.serverUrl).origin, r.runner.client.isReady]),
              ),
              shifts: running.flatMap((r) =>
                r.runner
                  .runningShifts()
                  .map((s) => ({ title: `shift ${s.shiftId.slice(0, 8)}`, startedAt: s.startedAt })),
              ),
              runnerUser: userInfo().username,
            };
          },
          held: new HeldStore(policyDir()),
          policy: policyStore,
          passkeys: new PasskeyStore(policyDir()),
          offers: () => localWindowOffers(paths.root),
          safetyInputs: () => ({
            pairingDirs: pairingDirsOf(paths.root),
            home: homedir(),
            runnerRoot: paths.root,
            policyFile: policyStore.file,
            platform: platform(),
          }),
          blocked: () => [...(hostRef?.running.values() ?? [])].flatMap((r) => r.runner.blockedDevops()),
          log,
          decide: (id, state, extra, expectedVersion) =>
            new HeldStore(policyDir()).decide(id, state, 'local', extra, expectedVersion),
          ...(officePaired(paths.root)
            ? {
                office: {
                  enterKey: async (input) => {
                    const o = officeRunner(hostRef);
                    return o
                      ? o.enterKey(input)
                      : { state: 'failed' as const, message: 'This PC did not connect.' };
                  },
                  state: () =>
                    officeRunner(hostRef)?.state() ?? {
                      pc: hostname(),
                      connected: false,
                      keyStored: false,
                      officeReason: null,
                    },
                },
              }
            : {}),
        }).catch((err: unknown) => {
          log.warn(`approvals page not started: ${err instanceof Error ? err.message : String(err)}`);
          return undefined;
        });
  if (window)
    windowState = { port: window.port, ...(window.windowError ? { error: window.windowError } : {}) };
  // The desktop app's loopback API: only when `guildwise-admin app-link` made a link for this runner.
  const safetyDeps: SafetyServiceDeps = {
    root: paths.root,
    store: policyStore,
    inputs: () => ({
      pairingDirs: pairingDirsOf(paths.root),
      home: homedir(),
      runnerRoot: paths.root,
      policyFile: policyStore.file,
      platform: platform(),
    }),
    log: (l) => log.info(l),
  };
  if (!mock && first.action !== 'refuse')
    await startAppApiFromLink({
      root: paths.root,
      platform: fixPlatformOf(platform(), process.env, readOsRelease()),
      status: () => {
        const running = [...(hostRef?.running.values() ?? [])];
        let pairings: PairingEntry[] = [];
        try {
          pairings = loadIndex(paths.root).pairings;
        } catch {
          // not paired yet
        }
        return {
          version: RUNNER_VERSION,
          instance: instanceOfUser(userInfo().username),
          runnerUser: userInfo().username,
          paired: pairings.length > 0,
          computerName: hostname(),
          organizations: pairings.map((e) => ({
            name: new URL(e.serverUrl).host,
            connected: running.some((r) => r.serverUrl === e.serverUrl && r.runner.client.isReady),
            server: e.serverUrl,
            computerId: e.workstationId,
          })),
        };
      },
      report: async () => {
        const entries = (() => {
          try {
            return loadIndex(paths.root).pairings;
          } catch {
            return [];
          }
        })();
        const firstEntry = entries[0];
        const probes = realDoctorProbes({
          root: paths.root,
          paths: firstEntry ? runnerPaths(entryDir(paths.root, firstEntry)) : runnerPaths(paths.root),
          others: entries.slice(1),
        });
        return JSON.parse(renderJson(await evaluateDoctor(probes)));
      },
      fix: async (ids) =>
        (
          await runRunnerFixes(
            ids,
            realRunnerFixDeps((l) => log.info(l)),
          )
        ).results,
      pair: (req) => pairForApp(paths.root, req),
      pairLink: (req) => pairForApp(paths.root, req),
      passkeyStart: (name) => startPasskeyRegistration(policyDir(), name),
      passkeyState: (id) => passkeyRegistrationState(policyDir(), id),
      ...safetyService(safetyDeps),
      ...involvementService({
        devopsOffer: devopsOfferService(safetyDeps),
        pairingDirs: () => pairingDirsOf(paths.root),
        policyDir: () => policyDir(),
        nudge: () => {
          for (const r of hostRef?.running.values() ?? []) r.runner.sendInvolvementChoice();
        },
        log: (l) => log.info(l),
      }),
      log: (l) => log.info(l),
    });
  const host = new RunnerHost({
    root: paths.root,
    log,
    mock,
    maxShiftMsOverride: override,
    // `aom runner restart` (after the reply was acknowledged): only where something starts the runner again.
    requestRestart: () => {
      if (!layout || !serviceMode) {
        log.warn(
          'a restart was requested, but nothing here would start the runner again (no service): ignored',
        );
        return;
      }
      log.info('restarting as asked from a conversation');
      scheduleRestart(layout, serviceMode);
      finish(0);
    },
    onConnected: () => updater?.noteConnected(),
    onRunnerPin: (v) => {
      pendingPin = v;
      updater?.setPin(v);
    },
    onUpdateCheck: async () =>
      updater
        ? updater.checkNow()
        : { outcome: 'disabled', version: null, detail: 'self-update is off in this process' },
    runnerOptions: {
      windowState: () => windowState,
      authority: defaultAuthority(),
      releaseProof: () => currentReleaseProof(RUNNER_VERSION),
      installedBuild: () => {
        const layout = detectLayout(process.argv[1]);
        return layout ? readInstalledBuild(layout, RUNNER_VERSION) : null;
      },
      ...(mock ? {} : { startupCheck }),
      ...(first.action === 'refuse' ? { startupRefused: first.reason } : {}),
      ...(serverCa ? { serverCa } : {}),
    },
  });
  // Unhandled errors go to the server (sanitised) so the platform team can see them; see health/runner-error.ts.
  const removeErrorHandlers = installErrorHandlers({
    report: (e) => host.reportError(e),
    version: RUNNER_VERSION,
    log,
  });
  hostRef = host;
  await host.start();
  log.info(
    `aom-runner ${RUNNER_VERSION} started (${host.running.size} pairing(s): ${[...host.running.keys()].join(', ')})`,
  );

  const ended = new Promise<number>((done) => {
    finish = done;
  });
  // Self-update (docs/RUNNER.md "Updates"): never with the mock runtime (tests, demos) or with no pairing to ask.
  if (!mock && host.running.size > 0 && first.action !== 'refuse') {
    updater = new Updater({
      layout,
      version: RUNNER_VERSION,
      serverUrl: () => host.serverUrl(),
      isIdle: () => host.isIdle(),
      restart: () => {
        log.info('restarting to finish the update');
        finish(0);
      },
      report: (s) => host.setUpdateStatus(s),
      // tool-pin-lib S6: a running env.ensure ends before the restart (at most 30 minutes)
      quiesce: async () => {
        const h = await holdForRestart(30 * 60_000);
        if (!h.held)
          log.warn('an environment preparation is still running after 30 minutes: updating anyway');
        return h.release;
      },
      log,
      mode: serviceMode,
      disabled: process.env.AOM_RUNNER_AUTO_UPDATE === '0',
      policy: () => policyStore.get(),
      ...(serverCa ? { fetch: updaterFetch.fetch } : {}),
    });
    host.setUpdateStatus(updater.current);
    updater.start();
    if (pendingPin) updater.setPin(pendingPin);
  }
  process.once('SIGINT', () => {
    log.info('SIGINT received, shutting down');
    finish(0);
  });
  process.once('SIGTERM', () => {
    log.info('SIGTERM received, shutting down');
    finish(0);
  });
  void host.fatal.then(finish);
  const code = await ended;
  updater?.stop();
  removeErrorHandlers();
  await host.stop();
  await updaterFetch.close();
  await Promise.resolve(window?.close()).catch(() => undefined);
  if (host.unpaired) console.log(`aom-runner: ${UNPAIRED_MESSAGE}`);
  process.exit(code);
}

function printStatus(root: string, entry: PairingEntry, heading: boolean): void {
  const paths = runnerPaths(entryDir(root, entry));
  const config = loadConfig(entryConfigPath(root, entry));
  if (heading)
    console.log(
      `pairing:      ${entry.id} (${entry.label})${entry.disabled ? `, ${entry.disabled} by the server` : ''}`,
    );
  console.log(`data dir:     ${paths.root}`);
  console.log(`server:       ${config.serverUrl}`);
  console.log(`computer:     ${config.workstationId}`);
  console.log(
    `repo roots:   ${config.repoRoots.join(', ') || `(none; use \`${cliHint('repos add <path>')}\`)`}`,
  );
  console.log(`mock runtime: ${config.runtimes.mock?.enabled ? 'enabled' : 'disabled'}`);
  if (existsSync(paths.status)) {
    const s = JSON.parse(readFileSync(paths.status, 'utf8')) as {
      pid: number;
      connected: boolean;
      updatedAt: string;
      activeShifts: number;
      outboxPending: number;
    };
    let alive = false;
    try {
      process.kill(s.pid, 0);
      alive = true;
    } catch {
      // not running
    }
    console.log(
      alive
        ? `process:      running (pid ${s.pid}), ${s.connected ? 'connected' : 'not connected'}, ${s.activeShifts} active shifts, ${s.outboxPending} outbox entries`
        : 'process:      not running',
    );
  } else console.log('process:      not running');
}

function status(opts: { dataDir?: string; pairing?: string }): void {
  const { root, entries } = selectPairings(opts);
  entries.forEach((e, i) => {
    if (i > 0) console.log('');
    printStatus(root, e, entries.length > 1 || !!opts.pairing);
  });
}

/** One line per pairing: id, name, server, workstation, state. */
function pairingsList(opts: { dataDir?: string }): void {
  const root = resolveDataDir(opts.dataDir);
  const index = loadIndex(root);
  if (index.pairings.length === 0) {
    console.log(`Not paired. Pair with \`${cliHint('pair --server <url> --code <code>')}\`.`);
    return;
  }
  for (const e of index.pairings) {
    const paths = runnerPaths(entryDir(root, e));
    let state = e.disabled ? `${e.disabled} by the server` : 'not running';
    if (!e.disabled && existsSync(paths.status)) {
      try {
        const s = JSON.parse(readFileSync(paths.status, 'utf8')) as { pid: number; connected: boolean };
        process.kill(s.pid, 0);
        state = s.connected ? 'running, connected' : 'running, not connected';
      } catch {
        // stays "not running"
      }
    }
    console.log(`${e.id}\t${e.label}\t${e.serverUrl}\t${e.workstationId}\t${state}\t${entryDir(root, e)}`);
  }
}

function unpair(selector: string, opts: { dataDir?: string; purge?: boolean }): void {
  const root = resolveDataDir(opts.dataDir);
  const e = removePairing(root, selector, opts.purge === true);
  console.log(
    `Forgot pairing ${e.id} (${e.label}) on this computer. The Guildwise app, when running, stops it within a few seconds. ` +
      `The computer stays listed on ${e.serverUrl} until you unlink it in the web app.` +
      (opts.purge
        ? ' Its data was deleted.'
        : ` Its data stays in ${entryDir(root, e)} (use --purge to delete it).`),
  );
}

/** Whether the runner of this status file is alive and connected. */
export function runnerConnected(statusFile: string): boolean {
  try {
    const s = JSON.parse(readFileSync(statusFile, 'utf8')) as { pid?: number; connected?: boolean };
    if (typeof s.pid !== 'number') return false;
    process.kill(s.pid, 0);
    return s.connected === true;
  } catch {
    return false;
  }
}

/** A12.4 `guildwise-runner ready`: the projects' state as the runner recorded it (the installer's last step). */
async function ready(opts: {
  dataDir?: string;
  pairing?: string;
  wait?: string;
  quietFor?: string;
}): Promise<void> {
  const sel = selectPairings(opts);
  const paths = runnerPaths(entryDir(sel.root, sel.entries[0] as PairingEntry));
  const seconds = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 86_400) : d;
  };
  const code = await waitReady(
    {
      connected: () => runnerConnected(paths.status),
      read: () => readReadiness(paths.readiness),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      print: (l) => console.log(l),
      approvalsUrl: () => {
        try {
          const port = readFileSync(join(policyDir(), 'window', 'port'), 'utf8').trim();
          return /^\d{4,5}$/.test(port) ? `http://127.0.0.1:${port}/` : undefined;
        } catch {
          return undefined;
        }
      },
    },
    {
      waitMs: seconds(opts.wait, 0) * 1000,
      settle: { ...SETTLE_DEFAULTS, quietForMs: seconds(opts.quietFor, 30) * 1000 },
    },
  );
  process.exitCode = code;
}

async function doctor(opts: {
  dataDir?: string;
  pairing?: string;
  json?: boolean;
  lines?: boolean;
  only?: string;
  states?: string;
}): Promise<void> {
  const root = resolveDataDir(opts.dataDir);
  let paths = runnerPaths(root);
  let others: PairingEntry[] = [];
  try {
    const sel = selectPairings(opts);
    paths = runnerPaths(entryDir(sel.root, sel.entries[0] as PairingEntry));
    others = sel.entries.slice(1);
  } catch {
    // not paired: the config check below reports it
  }
  const probes = realDoctorProbes({ root, paths, others });
  const fixPlatform = fixPlatformOf(platform(), process.env, readOsRelease());
  if (!opts.json && !opts.lines) {
    const evals = await evaluateDoctor(probes);
    for (const l of renderText(evals, fixPlatform)) console.log(l);
    if (exitCodeOf(evals) === 1) process.exitCode = 1;
    return;
  }
  // --json: one JSON document on stdout; anything the checks print on the way goes to stderr
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const toStderr = (...a: unknown[]) => console.error(...a);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  let evals: Awaited<ReturnType<typeof evaluateDoctor>>;
  try {
    evals = await evaluateDoctor(probes);
  } finally {
    Object.assign(console, saved);
  }
  const states = statesOf(opts.states);
  process.stdout.write(
    opts.lines ? renderLines(buildReport(evals, states), fixPlatform, opts.only) : renderJson(evals, states),
  );
  if (exitCodeOf(evals) === 1) process.exitCode = 1;
}

function runnerAlive(statusFile: string): boolean {
  if (!existsSync(statusFile)) return false;
  try {
    process.kill((JSON.parse(readFileSync(statusFile, 'utf8')) as { pid: number }).pid, 0);
    return true;
  } catch {
    return false;
  }
}
/**
 * Reports the PDF renderer, or installs its browser through the checksum-verified installer into the shared cache
 * (the same one tester shifts use). Never runs `playwright install`.
 */
async function pdfRendererCmd(action: string, opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const r = chromiumPdfRenderer();
  try {
    if (action === 'status') {
      const st = await r.status();
      console.log(`PDF renderer: ${pdfStatusText(st)}`);
      if (!st.ready) process.exitCode = 1;
    } else if (action === 'install') {
      const st = await r.status();
      if (st.ready) {
        console.log('PDF renderer: already installed');
        return;
      }
      if (!pdfRepairable(st)) {
        // exit 2: cannot be repaired here (a Guildwise update is needed); 1 stays "the install failed"
        console.log(`PDF renderer: ${st.detail} Nothing was downloaded.`);
        process.exitCode = 2;
        return;
      }
      const sel = selectPairings(opts);
      if (sel.entries.some((e) => runnerAlive(runnerPaths(entryDir(sel.root, e)).status))) {
        console.log(
          'PDF renderer: the Guildwise app is running: it installs the verified browser itself (restart it, or use Check again)',
        );
        process.exitCode = 1;
        return;
      }
      const res = await keepingToolPin(
        policyDir(),
        () => installE2eBrowserNow((l) => console.log(l)),
        undefined,
        (l) => console.log(l),
      );
      if (res.libs) console.log(`${res.libs.detail}${res.libs.fix ? ` ${res.libs.fix}` : ''}`);
      console.log(res.ok ? `PDF renderer: installed (${res.detail})` : `PDF renderer: ${res.detail}`);
      if (!res.ok) process.exitCode = 1;
    } else {
      throw new Error('Use `pdf-renderer install` or `pdf-renderer status`.');
    }
  } finally {
    await r.close();
  }
}

/** Replaces the runner token. The runner must be stopped: a second connection would supersede the running one. */
async function rotateToken(opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const { root, entries } = selectPairings(opts);
  if (entries.length > 1)
    throw new Error('this machine has several pairings: name one with --pairing <id|name>');
  const entry = entries[0] as PairingEntry;
  const paths = runnerPaths(entryDir(root, entry));
  const config = loadConfig(paths.config);
  if (runnerAlive(paths.status))
    throw new Error(
      `the Guildwise app is running: stop it first (\`${cliHint('rotate-token')}\` replaces its credentials)`,
    );
  const token = await rotateTokenByHand({
    serverUrl: config.serverUrl,
    url: toWsUrl(config.serverUrl),
    token: config.runnerToken,
  });
  saveConfig(paths.config, { ...config, runnerToken: token });
  console.log(
    `Token of the Guildwise app rotated. The new token is stored in ${paths.config} (mode 0600); start the Guildwise app again.`,
  );
}

/** Code folders are machine-level: without --pairing a folder is added to every pairing. */
function reposAdd(path: string, opts: { dataDir?: string; pairing?: string }): void {
  const { root, entries } = selectPairings(opts);
  const abs = resolve(path);
  if (!existsSync(abs)) throw new Error(`${abs} does not exist`);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const config = loadConfig(file);
    if (!config.repoRoots.includes(abs)) config.repoRoots.push(abs);
    saveConfig(file, config);
  }
  console.log(`Added ${abs}. Restart is not needed: repos are re-scanned on connect and every 10 minutes.`);
}

/**
 * `aom-runner org-folder set <organization-id> <path>`: the architect of that organization may read every
 * repository under the folder (read-only, secret files blocked). The folder must sit inside one of the repo roots. The
 * rules are the ones the app's "Organisation source folder" control uses (`org-folder.ts`).
 */
function orgFolderSet(orgId: string, path: string, opts: { dataDir?: string; pairing?: string }): void {
  if (!ORG_ID_RE.test(orgId)) throw new Error(`'${orgId}' is not an organization id (a UUID)`);
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const changed = changeOrgFolder(loadConfig(file), orgId, path, root);
    if (!changed.ok) throw new Error(changed.error);
    saveConfig(file, changed.config);
    console.log(
      `Organization ${orgId}: ${changed.path} (read-only for its architect). Restart the Guildwise app to apply.`,
    );
  }
}

function orgFolderClear(orgId: string, opts: { dataDir?: string; pairing?: string }): void {
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const changed = changeOrgFolder(loadConfig(file), orgId, null, root);
    if (changed.ok) saveConfig(file, changed.config);
  }
  console.log(`Organization ${orgId}: source folder cleared. Restart the Guildwise app to apply.`);
}

function orgFolderList(opts: { dataDir?: string; pairing?: string }): void {
  const config = loadConfig(pairingPaths(opts).config);
  const list = Object.entries(config.orgSourceFolders);
  if (list.length === 0)
    console.log(
      `No organization source folder is set. Use \`${cliHint('org-folder set <organization-id> <path>')}\`.`,
    );
  for (const [org, folder] of list) console.log(`${org}\t${folder}`);
}

/** `relay add|remove|list`: the inbound relay integrations this workstation serves. */
function relayAdd(
  id: string,
  opts: { kind: string; label?: string; dataDir?: string; pairing?: string },
): void {
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const changed = addRelayIntegration(loadConfig(file), id, opts.kind, opts.label);
    if (!changed.ok) throw new Error(changed.error);
    saveConfig(file, changed.config);
  }
  console.log(`Serving ${id} (${opts.kind}). Restart the Guildwise app to apply.`);
}

function relayRemove(id: string, opts: { dataDir?: string; pairing?: string }): void {
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const changed = removeRelayIntegration(loadConfig(file), id);
    if (!changed.ok) throw new Error(changed.error);
    saveConfig(file, changed.config);
  }
  console.log(`No longer serving ${id}. Restart the Guildwise app to apply.`);
}

function relayList(opts: { dataDir?: string; pairing?: string }): void {
  const config = loadConfig(pairingPaths(opts).config);
  if (config.relay.integrations.length === 0)
    console.log(
      `No relay integration is served. Use \`${cliHint('relay add <integration-id> --kind <kind>')}\`.`,
    );
  for (const i of config.relay.integrations) console.log(`${i.id}\t${i.kind}\t${i.label ?? ''}`);
}

interface WhatsAppConnectOpts {
  dataDir?: string;
  pairing?: string;
  phoneNumberId?: string;
  status?: boolean;
  disconnect?: boolean;
}

/**
 * `guildwise-runner whatsapp-connect [integration-id]`: binds the Meta app secret and the verify token to a relay
 * integration. They are sealed with this runner's key in `secrets/relay-whatsapp.json` and never leave this machine.
 */
async function whatsappConnect(idArg: string | undefined, opts: WhatsAppConnectOpts): Promise<void> {
  const { entries } = selectPairings(opts);
  if (entries.length > 1 && !opts.pairing)
    throw new Error(
      `An integration belongs to one organization: pick a pairing with --pairing (${entries.map((e) => e.id).join(', ')})`,
    );
  const paths = pairingPaths(opts);
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new WhatsAppSecretStore({ file: join(paths.secrets, 'relay-whatsapp.json'), keys });
  if (opts.status) {
    const rows = store.list().filter((r) => !idArg || r.id === idArg.toLowerCase());
    if (rows.length === 0) console.log('No WhatsApp secrets are bound on this computer.');
    for (const r of rows)
      console.log(
        `${r.id}\t${r.readable ? 'bound' : 'unreadable: bind it again'}\t${r.phoneNumberId ?? ''}\t${r.setAt}`,
      );
    if (rows.length === 0 || rows.some((r) => !r.readable)) process.exitCode = 1;
    return;
  }
  if (!idArg) throw new Error(`give the integration id: ${cliHint('whatsapp-connect <integration-id>')}`);
  const id = WhatsAppSecretStore.normalizeId(idArg);
  if (opts.disconnect) {
    const had = store.remove(id);
    touchRecheck(paths.secrets);
    console.log(
      had
        ? 'Removed. The Guildwise app stops serving this integration within about 10 seconds; Meta will get 503 and keep the messages for up to 7 days.'
        : `No WhatsApp secrets are bound for ${id}.`,
    );
    return;
  }
  console.log('Nothing you type here leaves this machine.');
  const appSecret = await promptSecret('Meta app secret (hidden): ');
  if (appSecret) registerSecret(appSecret);
  let verifyToken = await promptSecret('Verify token (hidden, empty = generate one): ');
  const generated = verifyToken === '';
  if (generated) verifyToken = randomBytes(24).toString('base64url');
  registerSecret(verifyToken);
  const phoneNumberId =
    opts.phoneNumberId ?? ((await promptLine('Phone number id (optional): ')) || undefined);
  await store.set(id, { appSecret, verifyToken, phoneNumberId });
  touchRecheck(paths.secrets);
  console.log(
    `Saved for ${id}. The running Guildwise app picks it up within about 10 seconds; no restart is needed.`,
  );
  if (generated) console.log(`Verify token (shown once, enter it in Meta's dashboard): ${verifyToken}`);
  console.log(
    'In the Meta App Dashboard > WhatsApp > Configuration: set Callback URL to the relay URL of this integration, Verify token to the token above, verify and save, then subscribe the "messages" field.',
  );
}

async function reposList(opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const config = loadConfig(pairingPaths(opts).config);
  const scanned = await scanAllRepos(config.repoRoots);
  const repos = withRemote(scanned);
  const broken = scanned.filter((r) => r.broken);
  if (repos.length === 0 && broken.length === 0)
    console.log(`No repositories found. Add a folder with \`${cliHint('repos add <path>')}\`.`);
  for (const r of repos) console.log(`${r.localPath}\t${r.remoteUrl}\t${r.headBranch ?? '(detached)'}`);
  for (const r of broken) console.log(`${r.localPath}\tBROKEN\t${r.broken}`);
}

/** Reads one line from the terminal without echoing it (a token); from a pipe when stdin is not a terminal. */
async function promptSecret(question: string): Promise<string> {
  const { createInterface } = await import('node:readline');
  const out = process.stdout;
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) return line.trim();
    return '';
  }
  out.write(question);
  return new Promise((done) => {
    let buf = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          out.write('\n');
          done(buf.trim());
          return;
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function promptLine(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

interface JiraConnectOpts {
  dataDir?: string;
  pairing?: string;
  baseUrl?: string;
  email?: string;
  status?: boolean;
  disconnect?: boolean;
}

/**
 * `aom-runner jira-connect`: saves this workstation's Jira credentials for downloading ticket attachments and posting
 * approved updates. Asks for the base URL, your e-mail and an API token (hidden; or piped on stdin), checks them against
 * Jira and stores them in `secrets/jira.json`, encrypted with this runner's key (mode 0600), never in config.json. The token is never shown to an agent
 * and never sent to the server (it only learns "connected / not connected / refused").
 */
async function jiraConnect(opts: JiraConnectOpts): Promise<void> {
  const { root, entries } = selectPairings(opts);
  // The same adapter the Integrations page uses: one path, one set of checks, one place the credentials are stored.
  const targets = entries.map((e) => {
    const paths = runnerPaths(entryDir(root, e));
    return {
      paths,
      store: new JiraCredentialStore(jiraFile(paths.secrets), fileKeyOf(paths.secrets)),
      config: loadConfig(entryConfigPath(root, e)),
      jira: new JiraIntegration(headlessEnv(paths)),
    };
  });
  const first = targets[0] as (typeof targets)[number];
  const done = () => {
    for (const t of targets) touchRecheck(t.paths.secrets);
    console.log('The running Guildwise app reports the new status to the server within a minute.');
  };
  const current = first.store.load() ?? first.config.jira;
  if (opts.disconnect) {
    for (const t of targets) t.store.remove();
    console.log(
      'Saved Jira credentials removed. (A "jira" block in config.json, if you still have one, is not touched.)',
    );
    return done();
  }
  if (opts.status) {
    const s = await first.jira.status();
    if (s.state === 'not_connected' && !current) {
      console.log(`Jira: not connected. Run \`${cliHint('jira-connect')}\`.`);
      process.exitCode = 1;
      return;
    }
    console.log(
      s.state === 'connected'
        ? `Jira: connected to ${s.site}${s.account ? ` as ${s.account}` : ''}.`
        : `Jira: ${s.state === 'refused' ? 'refused' : 'not connected'}${s.detail ? ` (${s.detail})` : ''}.`,
    );
    process.exitCode = s.state === 'connected' ? 0 : 1;
    return;
  }
  console.log(
    'Connecting this computer to Jira. Nothing leaves this computer except the calls to your Jira site.\n' +
      'Jira Cloud: create an API token at https://id.atlassian.com/manage-profile/security/api-tokens and use your Atlassian e-mail.\n' +
      'Jira Data Center: leave the e-mail empty and use a personal access token.\n',
  );
  const askedUrl =
    opts.baseUrl ??
    (await promptLine(
      `Jira base URL${current ? ` [${current.baseUrl}]` : ' (https://yourcompany.atlassian.net)'}: `,
    ));
  const baseUrl = askedUrl || current?.baseUrl || '';
  const askedMail =
    opts.email ??
    (await promptLine(
      `E-mail address${current?.email ? ` [${current.email}]` : ' (empty for a Data Center token)'}: `,
    ));
  const mail = (askedMail || (opts.email === undefined ? current?.email : '') || '').trim();
  const token = await promptSecret('API token (hidden): ');
  if (!token) throw new Error('an API token is required');
  let result: Awaited<ReturnType<JiraIntegration['connect']>> | undefined;
  for (const t of targets) {
    result = await t.jira.connect('', 'token', { baseUrl, email: mail, token });
    if (isFailure(result)) break;
  }
  if (!result || isFailure(result)) {
    console.error(result?.error ?? 'Jira did not accept these credentials. Nothing was saved.');
    process.exitCode = 1;
    return;
  }
  console.log(
    `Connected to ${result.site}${result.account ? ` as ${result.account}` : ''}. Saved on this computer only, sealed with the key of the Guildwise app.`,
  );
  done();
}

/**
 * `guildwise-runner reviewer-token set|remove|status <remote url>`: the comment-only token reviewers post with. It is read
 * from a hidden prompt (never an argument), checked against the repository and saved encrypted on this machine only.
 */
async function reviewerTokenCommand(
  action: string,
  remoteUrl: string | undefined,
  opts: { dataDir?: string; pairing?: string },
): Promise<void> {
  if (!['set', 'remove', 'status'].includes(action))
    throw new Error(
      'use `reviewer-token set <remote url>`, `remove <remote url>` or `status [<remote url>]`',
    );
  if (action !== 'status' && !remoteUrl)
    throw new Error(`reviewer-token ${action} needs the repository's remote url`);
  const { root, entries } = selectPairings(opts);
  const stores = entries.map((e) => {
    const paths = runnerPaths(entryDir(root, e));
    return {
      paths,
      store: new FileReviewerTokenStore(`${paths.secrets}/reviewer-tokens.json`, fileKeyOf(paths.secrets)),
    };
  });
  if (action === 'status') {
    for (const l of reviewerTokenStatusLines((stores[0] as (typeof stores)[number]).store, remoteUrl))
      console.log(l);
    return;
  }
  const url = remoteUrl as string;
  if (action === 'remove') {
    for (const s of stores) s.store.remove(url);
    for (const s of stores) touchRecheck(s.paths.secrets);
    console.log('Reviewer token removed from this machine.');
    return;
  }
  const token = await promptSecret('Paste the reviewer token (it is not shown): ');
  for (const s of stores) {
    const r = await setReviewerToken({ store: s.store, remoteUrl: url, token, fetch });
    if (!r.ok) {
      console.error(`The token was not saved: ${r.error}.`);
      process.exitCode = 1;
      return;
    }
  }
  for (const s of stores) touchRecheck(s.paths.secrets);
  console.log(
    'Saved on this computer only (encrypted, mode 0600). The Guildwise app reports "present" within a minute.',
  );
}

/**
 * `guildwise-runner status-token github [--host <h>] [--status] [--remove]`: the token the hard size check posts its
 * commit status with (Commit statuses: write only). Read without echo, kept encrypted on this machine, never sent to the
 * server. Not the git host login and not the reviewer token.
 */
async function statusTokenCommand(
  provider: string,
  opts: { dataDir?: string; pairing?: string; host?: string; status?: boolean; remove?: boolean },
): Promise<void> {
  if (provider !== 'github')
    throw new Error('the size check status is supported for GitHub only: `status-token github`');
  const host = (opts.host ?? 'github.com').toLowerCase();
  const { root, entries } = selectPairings(opts);
  const stores = entries.map((e) => {
    const paths = runnerPaths(entryDir(root, e));
    return {
      paths,
      store: new FileStatusTokenStore(`${paths.secrets}/status-tokens.json`, fileKeyOf(paths.secrets)),
    };
  });
  if (opts.status) {
    for (const l of statusTokenStatusLines((stores[0] as (typeof stores)[number]).store)) console.log(l);
    return;
  }
  if (opts.remove) {
    for (const s of stores) s.store.remove('github', host);
    for (const s of stores) touchRecheck(s.paths.secrets);
    console.log(`Status token for ${host} removed from this machine.`);
    return;
  }
  for (const l of STATUS_TOKEN_SETTINGS_LINES) console.log(l);
  const token = await promptSecret('Paste the status token (it is not shown): ');
  for (const s of stores) {
    const r = saveStatusToken({ store: s.store, host, token });
    if (!r.ok) {
      console.error(`The token was not saved: ${r.error}.`);
      process.exitCode = 1;
      return;
    }
  }
  for (const s of stores) touchRecheck(s.paths.secrets);
  console.log(
    'Saved on this computer only (encrypted, mode 0600). The Guildwise app reports it within a minute.',
  );
}

interface GitConnectOpts {
  dataDir?: string;
  pairing?: string;
  host?: string;
  user?: string;
  organization?: string;
  sshKey?: boolean;
  ssh?: boolean;
  keyFile?: string;
  agent?: boolean;
  default?: string;
  check?: string | boolean;
  status?: boolean;
  disconnect?: boolean;
}

/**
 * `aom-runner git-connect <provider>`: sets up (or checks) this workstation's login to a git host. Credentials stay on
 * this machine: `gh`/`glab` hold their own logins, tokens go to secrets/git-tokens.json, encrypted with this runner's key (mode 0600). The server only
 * ever learns "connected / not connected" (`git.report`).
 */
async function gitConnect(providerArg: string, opts: GitConnectOpts): Promise<void> {
  if (!(CONNECTABLE_FORGES as readonly string[]).includes(providerArg))
    throw new Error(`unknown provider "${providerArg}": use one of ${CONNECTABLE_FORGES.join(', ')}`);
  const provider = providerArg as ConnectableForge;
  const host = opts.host ?? defaultHost(provider);
  const { root, entries } = selectPairings(opts);
  const stores = entries.map((e) => {
    const paths = runnerPaths(entryDir(root, e));
    return { paths, store: new FileTokenStore(`${paths.secrets}/git-tokens.json`, fileKeyOf(paths.secrets)) };
  });
  const first = stores[0] as (typeof stores)[number];
  const env = { exec: realExecutor, fetch, tokens: first.store };
  const show = async () => {
    for (const c of (await gitConnections(env, { [provider]: [host] })).filter(
      (c) => c.provider === provider,
    ))
      console.log(describeConnection(c));
  };
  const done = () => {
    for (const s of stores) touchRecheck(s.paths.secrets);
    console.log('The running Guildwise app reports the new status to the server within a minute.');
  };
  if (opts.disconnect) {
    for (const s of stores) s.store.remove(provider, host);
    console.log(
      'Saved token removed. (Logins held by gh or glab are removed with `gh auth logout` / `glab auth logout`.)',
    );
    return done();
  }
  if (opts.status) return show();

  if (opts.ssh || opts.sshKey || opts.check !== undefined || opts.keyFile || opts.agent || opts.default) {
    process.exitCode = await gitConnectSsh(provider, host, opts, stores, done);
    return;
  }

  console.log(`Connecting this computer to ${provider} (${host}). Nothing leaves this machine.\n`);
  for (const l of connectSteps(provider, host)) console.log(l);
  console.log('');
  if (provider === 'github') {
    const r = await realExecutor.run('gh', ['--version']);
    if (r.exitCode === 127) throw new Error('the GitHub CLI (gh) is not installed: https://cli.github.com');
    const { execa: ex } = await import('execa');
    await ex('gh', ['auth', 'login', '--web', '--hostname', host, '--git-protocol', 'https'], {
      stdio: 'inherit',
      reject: false,
    });
    await ex('gh', ['auth', 'setup-git', '--hostname', host], { stdio: 'inherit', reject: false });
    await show();
    return done();
  }
  if (provider === 'gitlab') {
    const g = await realExecutor.run('glab', ['--version']);
    if (g.exitCode === 0) {
      const { execa: ex } = await import('execa');
      await ex('glab', ['auth', 'login', '--hostname', host], { stdio: 'inherit', reject: false });
      await show();
      return done();
    }
  }
  if (provider === 'azure-devops' && !opts.organization) {
    const sp = await new AzureDevOpsForge({ ...env, processEnv: process.env }, host).status();
    if (sp.state === 'connected' && sp.method === 'service-principal') {
      console.log(
        'A Microsoft Entra service principal is set in the environment (AZURE_TENANT_ID, AZURE_CLIENT_ID, ...); using it.',
      );
      console.log(describeConnection(sp));
      return done();
    }
    const az = await realExecutor.run('az', ['account', 'show', '--query', 'user.name', '-o', 'tsv']);
    if (az.exitCode === 0) {
      console.log(`Signed in to the Azure CLI as ${az.stdout.trim()}; using that sign-in.`);
      await show();
      return done();
    }
  }
  let user = opts.user;
  if (provider === 'bitbucket-cloud' && !user) user = await promptLine('Atlassian e-mail address: ');
  let organization = opts.organization;
  if (provider === 'azure-devops' && !organization)
    organization = await promptLine('Azure DevOps organization: ');
  const token = await promptSecret('Paste the token (it is not shown): ');
  if (!token) throw new Error('no token entered');
  // The adapters the Integrations page uses: one path, one set of checks.
  const instance =
    provider === 'azure-devops' ? (organization ?? '') : provider === 'bitbucket-cloud' ? '' : host;
  let outcome: Outcome | undefined;
  for (const s of stores) {
    const { adapters } = headlessAdapters(s.paths);
    const adapter = adapters.get(provider);
    if (!adapter?.connect) throw new Error(`${provider} cannot be connected with a token here`);
    outcome = await adapter.connect(instance, 'token', {
      token,
      ...(user ? { email: user } : {}),
    });
    if (isFailure(outcome)) break;
  }
  if (!outcome || isFailure(outcome)) {
    const why = outcome && isFailure(outcome) ? outcome.error : '';
    console.error(`The token was not accepted${why ? `: ${why}` : ''}. Nothing was saved.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `${FORGE_LABELS[provider]} (${host}): connected${outcome.account ? ` as ${outcome.account}` : ''}`,
  );
  done();
}

/**
 * `aom-runner git-connect <provider> --ssh [--key-file <path> | --agent] [--default https|ssh] [--check [repo-url]]`:
 * SSH instead of an API token. Creates (or reuses) the key `~/.ssh/aom_<provider>` and prints the PUBLIC key with where
 * to add it, or records a key of your own / the ssh-agent; records ssh as this workstation's default for the host
 * (`--default https` keeps tokens as the default); `--check` verifies that ssh works and says why when it does not.
 * Returns the exit code.
 */
async function gitConnectSsh(
  provider: ConnectableForge,
  host: string,
  opts: GitConnectOpts,
  stores: Array<{ paths: ReturnType<typeof runnerPaths> }>,
  done: () => void,
): Promise<number> {
  const envs = stores.map((s) => ({
    settings: new SshSettingsStore(`${s.paths.secrets}/git-ssh.json`),
    knownHosts: `${s.paths.secrets}/known_hosts`,
  }));
  const first = envs[0] as (typeof envs)[number];
  const checking = opts.check !== undefined && !opts.ssh && !opts.sshKey && !opts.keyFile && !opts.agent;
  let code = 0;
  if (!checking) {
    const defaultMethod =
      opts.default === 'https'
        ? 'https'
        : opts.default === 'ssh' || opts.ssh || opts.sshKey
          ? 'ssh'
          : undefined;
    if (opts.default && opts.default !== 'https' && opts.default !== 'ssh')
      throw new Error('--default is https or ssh');
    const key = opts.agent ? 'agent' : opts.keyFile ? 'path' : 'generated';
    for (const e of envs) {
      const r = await runSshAction(realExecutor, e, {
        provider,
        host,
        action: key === 'generated' ? 'prepare' : 'save',
        key,
        ...(opts.keyFile ? { keyPath: opts.keyFile } : {}),
        ...(defaultMethod ? { defaultMethod } : {}),
      });
      if (e !== first) continue;
      if (key === 'generated')
        console.log(
          `${r.detail}. Add this public key to your ${FORGE_LABELS[provider]} account:\n\n${r.publicKey}\n\n${sshUploadHelp(provider, host)}`,
        );
      else
        console.log(
          key === 'agent'
            ? 'Using your ssh-agent (SSH_AUTH_SOCK) for this host.'
            : `Using the key ${opts.keyFile}.`,
        );
    }
    if (defaultMethod)
      console.log(
        `\nNew repositories on ${host} are cloned over ${defaultMethod === 'ssh' ? 'SSH' : 'https'} on this computer. A repository can override this in its project settings.`,
      );
    console.log(
      `SSH covers git (clone, fetch, push). Pull requests, branch rules and the repository list still need the API token or CLI login (${cliHint(`git-connect ${provider}`)}).`,
    );
  }
  if (opts.check !== undefined || opts.ssh || opts.sshKey) {
    if (!checking) console.log('\nChecking ssh ...');
    for (const e of envs) {
      const r = await runSshAction(realExecutor, e, {
        provider,
        host,
        action: 'check',
        ...(typeof opts.check === 'string' ? { repoUrl: opts.check } : {}),
      });
      if (e === first) console.log(`${r.state === 'ok' ? 'OK' : `Not working (${r.state})`}: ${r.detail}`);
      if (r.state !== 'ok' && e === first) code = opts.check !== undefined ? 1 : 0;
    }
  }
  done();
  return code;
}

/** `connect <ai|github> --terminal`: the sign-in for a computer with no screen (the installer's last two steps). */
async function connectCommand(
  target: string,
  opts: {
    dataDir?: string;
    pairing?: string;
    terminal?: boolean;
    host?: string;
    timeout?: string;
    codeTimeout?: string;
  },
): Promise<void> {
  if (target !== 'ai' && target !== 'github')
    throw new Error('Connect what? Use: connect ai --terminal or connect github --terminal.');
  if (!opts.terminal)
    throw new Error('Add --terminal: the sign-in shows a link and a code in this terminal.');
  const paths = pairingPaths(opts);
  const { env, adapters } = headlessAdapters(paths);
  // GitHub: "already signed in" and the repository list ask the runner's own gh, where the sign-in lives
  if (target === 'github') bindRepoLimit(fileAccessStore(paths.root), hostname(), privateGhPaths(paths.root));
  const kind = target === 'ai' ? 'claude-code' : 'github';
  const adapter = adapters.get(kind);
  if (!adapter?.begin) throw new Error('The Guildwise app cannot sign in to that from the terminal.');
  const begin = adapter.begin.bind(adapter);
  const instance = target === 'ai' ? '' : (opts.host ?? 'github.com');
  const { spawnLoginProcess } = await import('./integrations/pty.ts');
  const seconds = Number(opts.timeout ?? '');
  const codeSeconds = Number(opts.codeTimeout ?? '');
  const { terminalPrompter } = await import('./setup/prompt.ts');
  // macOS with a person at the terminal: Claude runs on that terminal itself (`pty.ts`, the script-tty plan)
  const ownsTerminal =
    target === 'ai' && terminalOwnsSignIn(process.platform, !!process.stdin.isTTY, !!process.stdout.isTTY);
  const { terminalSkipWatch } = await import('./setup/skip-key.ts');
  process.exitCode = await runTerminalLogin({
    target: target as ConnectTarget,
    status: () => adapter.status(instance),
    // one method, chosen once: the one that can work for this mode and platform (no silent second attempt)
    begin: async () =>
      target === 'github'
        ? begin(instance, 'device', {})
        : begin('', aiSignInMethod(env.runnerUserMode?.() ?? 'current', process.platform), {}),
    spawn: ownsTerminal ? (s) => spawnLoginProcess({ ...s, terminal: true }) : spawnLoginProcess,
    terminalOwnsInput: ownsTerminal,
    out: (l) => console.log(l),
    interactive: Boolean(process.stdin.isTTY),
    confirm: (q, d) => terminalPrompter.confirm(q, d),
    secret: (q, signal) => terminalPrompter.secret(q, signal),
    // no key watch while Claude reads this terminal itself: two readers would fight over its keys
    ...(process.stdin.isTTY && !ownsTerminal ? { watchSkip: () => terminalSkipWatch() } : {}),
    ...(Number.isFinite(seconds) && seconds > 0 ? { limitMs: seconds * 1000 } : {}),
    ...(Number.isFinite(codeSeconds) && codeSeconds > 0 ? { codeLimitMs: codeSeconds * 1000 } : {}),
    instance,
    ...(target === 'github'
      ? {
          afterSignIn: (fresh: boolean) =>
            githubAfterSignIn(
              {
                dataDir: paths.root,
                secretsDir: paths.secrets,
                host: instance,
                prompter: terminalPrompter,
                out: (l) => console.log(l),
                interactive: Boolean(process.stdin.isTTY),
                listRepos: async () =>
                  (await new GitHubForge(env.forge, instance).listRepos({})).map((r) => r.fullName),
              },
              fresh,
            ),
        }
      : {}),
  });
}

/** `aom-runner integrations`: every integration of this workstation, as the Integrations page shows them. */
async function integrationsList(opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const { root, entries } = selectPairings(opts);
  const index = loadIndex(root);
  for (const e of entries) {
    const paths = runnerPaths(entryDir(root, e));
    const config = loadConfig(entryConfigPath(root, e));
    console.log(
      `${entries.length > 1 ? `${e.id}: ` : ''}web connect ${config.integrations.allowWeb ? 'on' : 'OFF'}; machine-wide logins from the web: ${
        config.integrations.machineScopeFromWeb === 'never'
          ? 'never'
          : isMachinePrimary(index, e)
            ? 'allowed (primary pairing)'
            : 'not allowed (not the primary pairing)'
      }`,
    );
    const { adapters } = headlessAdapters(paths);
    for (const a of adapters.values()) {
      for (const i of await a.instances()) {
        const st = await a.status(i);
        console.log(
          `  ${a.kind}${i ? ` ${i}` : ''}: ${INTEGRATION_STATE_LABELS[st.state]}${st.account ? ` as ${st.account}` : ''}${st.method ? ` (${st.method})` : ''}${st.detail ? `. ${st.detail}` : ''}`,
        );
      }
    }
  }
}

/** The automated app adapters of one pairing (CLI). */
function appAdapters(opts: { dataDir?: string; pairing?: string }): AutomatedAppIntegration[] {
  const { adapters } = headlessAdapters(pairingPaths(opts));
  return [...adapters.values()].filter(
    (a): a is AutomatedAppIntegration => a instanceof AutomatedAppIntegration,
  );
}

function appAdapter(opts: { dataDir?: string; pairing?: string }, provider: string): AutomatedAppIntegration {
  const a = appAdapters(opts).find((x) => x.kind === provider);
  if (!a) throw new Error(`The Guildwise app does not support ${provider}.`);
  return a;
}

async function appsListCmd(opts: { dataDir?: string; pairing?: string }): Promise<void> {
  for (const l of await appsList(appAdapters(opts))) console.log(l);
}

async function appsConnectCmd(
  provider: string,
  opts: AppsConnectOptions & { dataDir?: string; pairing?: string },
): Promise<void> {
  const adapter = appAdapter(opts, appProviderOf(provider));
  const key = await readAppKey(opts, {
    isTTY: !!process.stdin.isTTY,
    stdin: async () => {
      let v = '';
      for await (const chunk of process.stdin) v += String(chunk);
      return v;
    },
    prompt: () => readHiddenPem(process.stdin, process.stdout),
  });
  const r = await appsConnect(adapter, opts, key);
  for (const l of r.lines) console.log(l);
  if (!r.ok) process.exitCode = 1;
}

async function appsTestCmd(instance: string, opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const r = await appAdapter(opts, 'github-app').verifyStored(instance);
  console.log(
    r.ok
      ? `${instance}: connected as ${r.identity?.botLogin} ("${r.identity?.commitName} <${r.identity?.commitEmail}>").`
      : `${instance}: ${r.message ?? APP_ERROR_TEXT[r.code ?? 'unexpected']}`,
  );
  if (!r.ok) process.exitCode = 1;
}

async function appsRemoveCmd(instance: string, opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const a = appAdapter(opts, 'github-app');
  const had = a.broker().store.get(instance);
  await a.remove(instance);
  console.log(
    had
      ? `Removed ${instance}: the sealed key is deleted on this computer.`
      : `${instance} is not on this computer.`,
  );
}

/** `aom-runner accounts list`: the Claude accounts of this machine, as the runner reports them. */
function accountsList(opts: { dataDir?: string; pairing?: string }): void {
  const { env } = headlessAdapters(pairingPaths(opts));
  for (const a of env.claudeAccounts?.list() ?? []) {
    const i = a.info();
    console.log(
      `${i.key}${i.main ? ' (main)' : ''}: login ${i.login}, usage ${i.usage}${i.limitedLabel ? ` until ${i.limitedLabel}` : ''}, source ${i.source}${i.configDir ? `, ${i.configDir}` : ''}${i.email ? `, ${i.email}` : ''}${i.plan ? ` (${i.plan})` : ''}`,
    );
  }
}

/** `aom-runner accounts add <key>`: provisions the account (folder, config entry, alias), or saves a token for it. */
async function accountsAdd(
  key: string,
  opts: { dataDir?: string; pairing?: string; configDir?: string; oauthToken?: boolean; apiKey?: boolean },
): Promise<void> {
  const parsed = ClaudeAccountKeySchema.safeParse(key);
  if (!parsed.success)
    throw new Error(
      'The account key is lowercase letters, digits and dashes, starts with a letter, and is not "main".',
    );
  const paths = pairingPaths(opts);
  const home = homedir();
  if (opts.oauthToken || opts.apiKey) {
    let value = '';
    for await (const chunk of process.stdin) value += String(chunk);
    value = value.trim();
    if (!value) throw new Error('Pipe the token or key in on stdin.');
    new ClaudeCredentialStore(claudeAccountFile(paths.secrets, key)).save(
      opts.apiKey
        ? { authMode: 'api_key', apiKey: value, via: 'cli', method: 'api_key' }
        : { authMode: 'oauth', oauthToken: value, via: 'cli', method: 'oauth_token' },
    );
    rememberConfigFolders(paths);
    if (!registerAccount(paths.config, { key, source: 'token' }))
      setAccountSource(paths.config, key, 'token');
    console.log(`Saved the credential of account ${key} on this machine only (mode 0600).`);
    return;
  }
  if (opts.configDir) {
    // a folder the owner names on purpose is used as it is (it may be an existing sign-in)
    const dir = expandHome(opts.configDir, home);
    const bad = checkAccountDir(dir, home, paths.root);
    if (bad) throw new Error(`Folder refused: ${bad}.`);
    const shown = displayDir(dir, home);
    if (!safeAccountDir(shown))
      throw new Error(
        'Folder refused: use only letters, digits, space and . _ - + @ % : , = ~ / in the folder name (it goes into a shell alias).',
      );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    rememberConfigFolders(paths);
    if (!registerAccount(paths.config, { key, configDir: shown, source: 'config_dir' })) {
      // the key exists: the folder named on purpose wins, and the owner is told what changed
      const old = setAccountDir(paths.config, key, shown);
      if (old)
        console.log(
          `Account ${key} now uses ${shown} (was ${old.source === 'token' ? 'a saved token' : (old.configDir ?? `~/.claude-gw-${key}`)}).`,
        );
    }
  }
  const { env } = headlessAdapters(paths);
  const r = await ensureClaudeAccount(
    { key },
    {
      home,
      root: paths.root,
      configPath: paths.config,
      machineScopeAllowed: true,
      registry: env.claudeAccounts as NonNullable<typeof env.claudeAccounts>,
      probeLogin: (k) => env.claude.probeLogin(k),
    },
  );
  rememberConfigFolders(paths);
  console.log(
    `${key}: ${r.state}${r.configDir ? ` (${r.configDir})` : ''}${r.aliasAdded ? '; alias added to your shell rc file' : ''}${r.detail ? `. ${r.detail}` : ''}`,
  );
  touchRecheck(paths.secrets);
  if (r.state === 'failed') process.exitCode = 1;
}

/** `aom-runner accounts login <key>`: `claude auth login` in this terminal, in the account's own folder. */
async function accountsLogin(key: string, opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const paths = pairingPaths(opts);
  const { env } = headlessAdapters(paths);
  const account = env.claudeAccounts?.get(key);
  if (!account?.configDir)
    throw new Error(`No config-dir account "${key}" here. Run \`${cliHint(`accounts add ${key}`)}\` first.`);
  const clean: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: account.configDir };
  delete clean.CLAUDE_CODE_OAUTH_TOKEN;
  delete clean.ANTHROPIC_API_KEY;
  const r = await execa(env.claude.bin(), ['auth', 'login', '--claudeai'], {
    stdio: 'inherit',
    reject: false,
    env: clean,
    extendEnv: false,
  });
  touchRecheck(paths.secrets);
  process.exitCode = r.exitCode ?? 1;
}

/** `aom-runner accounts remove <key>`: unregisters it; the folder, the alias and any sign-in stay. */
async function accountsRemove(key: string, opts: { dataDir?: string; pairing?: string }): Promise<void> {
  const paths = pairingPaths(opts);
  // the account's lock (the one prepare and harvest take), read before the name stops leading to its folder
  const cfg = loadConfig(paths.config).runtimes['claude-code'].accounts.find((a) => a.key === key);
  const lock = cfg?.configDir
    ? join(expandHome(cfg.configDir, homedir()), '.aom-credentials.lock')
    : undefined;
  let had = false;
  let copies = 0;
  const run = async () => {
    // the folder stays hidden from every shift after the account goes (it may still hold a sign-in)
    rememberConfigFolders(paths);
    had = unregisterAccount(paths.config, key);
    // the agents' copies of the account go in the same step (a running runner's harvest sees the account is gone)
    if (had) copies = removeAccountCopiesLocked('claude', paths.agents, key);
  };
  await (lock ? withLock(lock, run, { createDir: false }) : run());
  console.log(
    had
      ? `Account ${key} unregistered and ${copies} agent ${copies === 1 ? 'copy' : 'copies'} of its sign-in removed (its folder and alias were not touched).`
      : `No account ${key}.`,
  );
}

/** `aom-runner integrations allow-web on|off`: the local switch for credentials and sign-ins submitted from the web. */
function integrationsAllowWeb(value: string, opts: { dataDir?: string; pairing?: string }): void {
  if (value !== 'on' && value !== 'off') throw new Error(`use: ${cliHint('integrations allow-web on|off')}`);
  const { root, entries } = selectPairings(opts);
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const config = loadConfig(file);
    saveConfig(file, { ...config, integrations: { ...config.integrations, allowWeb: value === 'on' } });
    touchRecheck(runnerPaths(entryDir(root, e)).secrets);
  }
  console.log(
    value === 'on'
      ? 'Credentials and sign-ins submitted from the web are accepted on this computer.'
      : 'Credentials and sign-ins submitted from the web are now refused on this computer. Use the terminal commands instead.',
  );
}

/** `aom-runner ceo full-power on|off|status`: the local switch for the CEO's full-power turns (the Owner's own Claude Code). */
function ceoFullPower(
  value: string,
  opts: { dataDir?: string; pairing?: string; strict?: boolean; bypass?: boolean },
): void {
  if (value !== 'on' && value !== 'off' && value !== 'status')
    throw new Error(`use: ${cliHint('ceo full-power on|off|status')}`);
  if (opts.strict && opts.bypass) throw new Error('use --strict or --bypass, not both');
  const { root, entries } = selectPairings(opts);
  // R18-S: the opt-in lives in the local policy; config.json keeps the permission style
  if (value !== 'status')
    new PolicyStore().update((p) => {
      p.ceo.fullPower = value === 'on';
      return p;
    });
  for (const e of entries) {
    const file = entryConfigPath(root, e);
    const config = loadConfig(file);
    if (value !== 'status')
      saveConfig(file, {
        ...config,
        ceo: {
          ...config.ceo,
          fullPower: value === 'on',
          // `on` keeps the permission style (default `auto`: classifier + desk questions); `--bypass` is the explicit opt-in to
          // no prompts, `--strict` sets `auto` back
          ...(value === 'on' && (opts.bypass || opts.strict)
            ? { ownerPermissions: opts.bypass ? ('bypass' as const) : ('auto' as const) }
            : {}),
        },
      });
    const after = value === 'status' ? config : loadConfig(file);
    const now = after.ceo.fullPower;
    console.log(
      `${entries.length > 1 ? `${e.id}: ` : ''}CEO full power is ${now ? 'ON' : 'off'}${
        now
          ? `: the CEO chat with the Owner runs as your own Claude Code (your ~/.claude, your home directory, no private space), ${
              after.ceo.ownerPermissions === 'bypass'
                ? 'with no permission prompts, because you chose --bypass (the safety floor, the audit and the masking of secrets still apply; `on --strict` goes back to the classifier and the desk questions)'
                : 'in Claude Code auto mode with desk questions for what it lacks (`on --bypass` runs it without prompts, like your terminal)'
            }.`
          : '.'
      }`,
    );
  }
  if (value !== 'status')
    console.log(
      `Restart the Guildwise app (\`${cliHint('start')}\`, or restart its service) so the server learns the change; until then the old state is announced.`,
    );
}

/** `aom-runner integrations machine-admin <pairing>`: which pairing may change machine-wide logins from the web. */
function integrationsMachineAdmin(selector: string, opts: { dataDir?: string }): void {
  const root = resolveDataDir(opts.dataDir);
  const index = loadIndex(root);
  const entry = findPairing(index, selector);
  saveIndex(root, { ...index, machineAdmin: entry.id });
  console.log(`${entry.id} may now change machine-wide logins (~/.claude, gh, MCP sign-ins) from the web.`);
}

/** `guildwise-runner extras install <name>`: as the runner user only, into its toolchains folder. */
async function extrasInstall(name: string): Promise<void> {
  if (!isExtraId(name)) throw new Error(`unknown extra ${name} (known: ${EXTRAS.join(', ')})`);
  if (typeof process.getuid === 'function' && process.getuid() === 0)
    throw new Error('refused: run this as the app user, not as root');
  const r = await keepingToolPin(
    policyDir(),
    () => installExtra(name, { log: (l) => console.log(l) }),
    undefined,
    (l) => console.log(l),
  );
  if (!r.ok) throw new Error(r.detail);
  console.log(r.detail);
}

/** The real installers behind the runner fixes (the same code as `pdf-renderer install` and `extras install`). */
export function realRunnerFixDeps(log: (l: string) => void): RunnerFixDeps {
  return {
    async installPdfRenderer() {
      const r = chromiumPdfRenderer();
      try {
        const st = await r.status();
        if (st.ready) return { ok: true, detail: 'The PDF renderer is already installed.' };
        if (!pdfRepairable(st)) return { ok: false, detail: `${st.detail} Nothing was downloaded.` };
        const res = await keepingToolPin(policyDir(), () => installE2eBrowserNow(log), undefined, log);
        return { ok: res.ok, detail: res.ok ? `The PDF renderer is installed (${res.detail}).` : res.detail };
      } finally {
        await r.close();
      }
    },
    async installYtDlp() {
      if (typeof process.getuid === 'function' && process.getuid() === 0)
        return { ok: false, detail: 'Run this as the app user, not as root.' };
      return keepingToolPin(policyDir(), () => installExtra('yt-dlp', { log }), undefined, log);
    },
  };
}

/** `guildwise-runner fix <id...>`: the runner-user fixes from the shared fix registry, in order. */
async function fixCmd(ids: string[], opts: { json?: boolean }): Promise<void> {
  const log = opts.json ? (l: string) => console.error(l) : (l: string) => console.log(l);
  const { refused, results } = await runRunnerFixes(ids, realRunnerFixDeps(log));
  if (refused.length) {
    process.exitCode = 64;
    throw new Error(`not a fix this account runs: ${refused.join(', ')}`);
  }
  if (opts.json) process.stdout.write(renderFixJson(results));
  else for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.id}: ${r.detail}`);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

export function buildProgram(): Command {
  const program = new Command('aom-runner').description('The Guildwise app').version(RUNNER_VERSION);
  program
    .command('pair')
    .description(
      'pair this computer with a server using a code from the Computers page; an already paired computer gets an additional pairing',
    )
    .requiredOption('--server <url>', 'server URL, e.g. https://aom.example.com')
    .option('--code <code>', 'pairing code XXXX-XXXX')
    .option(
      '--link-token-stdin',
      "read a download link's token (gwpl_...) from stdin instead of --code; it is never shown",
    )
    .option('--name <name>', 'computer name (default: hostname)')
    .option('--mock', 'enable the mock runtime (CI and development)')
    .option(
      '--new-workstation',
      'pair as a NEW computer even when the link cannot re-link the one this computer is paired as (another account, or it was unlinked)',
    )
    .option(
      '--office',
      'office work only (Windows without the Linux feature): business agents on an AI API key, no files, no shell, no code work',
    )
    .option(
      '--office-reason <reason>',
      'why the Linux feature cannot run: no_admin, virtualization_off or linux_feature_failed',
    )
    .option(
      '--previous-file <path>',
      'a pairing proof written by `pairing-proof` on this computer (the upgrade from office work only): re-links that computer; the file is deleted once read',
    )
    .option(...dataDirOpt)
    .action(pair);
  program
    .command('pairing-proof')
    .description(
      "write this computer's pairing with a server to a file only you can read, for another app user on this computer to re-link the same computer (`pair --previous-file`)",
    )
    .requiredOption('--server <url>', 'server URL')
    .requiredOption('--out <path>', 'the file to write')
    .option('--name <name>', 'computer name (default: hostname)')
    .option(...dataDirOpt)
    .action((o: { server: string; out: string; name?: string; dataDir?: string }) => {
      const ok = exportPairingProof(resolveDataDir(o.dataDir), o.server, o.name ?? hostname(), o.out);
      if (!ok) {
        console.error(`This computer has no pairing with ${o.server} to hand over.`);
        process.exitCode = 3;
      }
    });
  program
    .command('up')
    .description(
      'pair if this machine is not paired yet (GUILDWISE_PAIR_CODE, or a Codespace), then connect and run; safe to run at every boot',
    )
    .option('--server <url>', 'server URL (or GUILDWISE_SERVER)')
    .option('--code <code>', 'pairing code (or GUILDWISE_PAIR_CODE); ignored when already paired')
    .option('--name <name>', 'computer name (or GUILDWISE_NAME; default: hostname)')
    .option('--mock', 'enable the mock runtime (CI and development)')
    .option(...dataDirOpt)
    .action(up);
  const auth = program
    .command('auth')
    .description('store your own Claude credential on this machine (the server never sees it)');
  for (const [name, text] of [
    ['api-key', 'your Anthropic API key (recommended for cloud computers), read from stdin'],
    ['oauth-token', 'a subscription token from `claude setup-token` (individual use only), read from stdin'],
  ] as const)
    auth
      .command(name)
      .description(text)
      .option(...pairingOpt)
      .option(...dataDirOpt)
      .action((opts) => authSet(name, opts));
  program
    .command('devcontainer [path]')
    .description(
      'print a devcontainer.json for the repository at path (default .) from its detected toolchain',
    )
    .requiredOption('--server <url>', 'server URL, e.g. https://aom.example.com')
    .option('--name <name>', 'name for the dev container')
    .action(devcontainer);
  program
    .command('start')
    .description('connect to the server and run shifts (foreground)')
    .option('--mock', 'enable the mock runtime for this process (also AOM_RUNNER_MOCK=1)')
    .option(...dataDirOpt)
    .action(start);
  const mergeCheck = program
    .command('merge-check')
    .description('the merge-check service: test suites in a sealed private space before a merge');
  mergeCheck
    .command('serve', { hidden: true })
    .description('run the merge-check service (started by its own system unit)')
    .option(...dataDirOpt)
    .action(mergeCheckServe);
  mergeCheck
    .command('status')
    .description('show whether the merge-check service runs, its limits and its queue')
    .option(...dataDirOpt)
    .action(mergeCheckStatus);
  mergeCheck
    .command('run', { hidden: true })
    .description('submit a job (JSON file) to the local service and print the result')
    .requiredOption('--job <file.json>', 'the job')
    .option(...dataDirOpt)
    .action(mergeCheckRun);
  program
    .command('status')
    .description('show configuration and process state (of every pairing)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(status);
  program
    .command('git-credential <operation>', { hidden: true })
    .description(
      "git's credential helper for GitHub signed in with the Guildwise app's own gh (checks the repository limit)",
    )
    .requiredOption('--data-dir <path>', 'the data dir of the pairing')
    .action(async (operation: string, o: { dataDir: string }) => {
      process.exitCode = await gitCredential(operation, o, {
        input: async () => {
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          return Buffer.concat(chunks).toString('utf8');
        },
        write: (s) => process.stdout.write(s),
        error: (s) => process.stderr.write(s),
      });
    });
  program
    .command('doctor')
    .description('check git, node, claude, docker and server connectivity')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .option('--json', 'print the checks as one JSON document (version 1)')
    .option(
      '--lines',
      'print one tab-separated line per check: state, id, fix id, who runs the fix here, title, detail',
    )
    .option('--only <id>', 'with --lines: only the records of this check id')
    .option(
      '--states <n>',
      'with --json or --lines: 2 prints the optional and warning states too (default 1: as ok and needs_you)',
      '1',
    )
    .action(doctor);
  program
    .command('fix <ids...>')
    .description(
      'run the fixes the doctor names that this account may run (e.g. install-pdf-renderer, install-yt-dlp)',
    )
    .option('--json', 'print the results as one JSON document (version 1)')
    .action(fixCmd);
  program
    .command('ready')
    .description(
      'say whether the projects of this computer are ready: clones and development environments since the Guildwise app connected (exit 0 ready, 1 missing, 4 still preparing)',
    )
    .option('--wait <seconds>', 'wait up to this long for the projects to settle', '0')
    .option('--quiet-for <seconds>', 'settled once nothing new happened for this long', '30')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(ready);
  program
    .command('pdf-renderer <action>')
    .description(
      'install or check the checksum-verified browser that makes PDF copies of form answers, shared with E2E tests (action: install | status)',
    )
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(pdfRendererCmd);
  program
    .command('rotate-token')
    .description('replace the token of the Guildwise app with a freshly issued one (stop the app first)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(rotateToken);
  program
    .command('pairings')
    .description('list the computers this machine is paired as (one per account or organization)')
    .option(...dataDirOpt)
    .action(pairingsList);
  program
    .command('unpair <pairing>')
    .description('forget one pairing on this machine (id, name or computer id); the others keep running')
    .option('--purge', "also delete that pairing's data directory (worktrees, clones, logs)")
    .option(...dataDirOpt)
    .action(unpair);
  program
    .command('leave <pairing>')
    .description(
      'tell the server this computer leaves (unlinks it there: cards released, token refused); the pairing stays here until `unpair`',
    )
    .option('--json', 'print the result as one JSON line')
    .option(
      '--timeout <seconds>',
      `give up after this many seconds (default 15, at most ${MAX_LEAVE_TIMEOUT_SEC})`,
    )
    .option(...dataDirOpt)
    .action(async (selector: string, opts: { dataDir?: string; json?: boolean; timeout?: string }) => {
      process.exitCode = await leaveCommand(selector, opts);
    });
  program
    .command('git-connect <provider>')
    .description(
      `set up this computer's login to a git host (${CONNECTABLE_FORGES.join(', ')}); the credential stays on this machine`,
    )
    .option('--host <host>', 'a self-managed host (GitHub Enterprise, GitLab)')
    .option('--user <email>', 'Bitbucket Cloud: your Atlassian e-mail address')
    .option('--organization <name>', 'Azure DevOps organization')
    .option(
      '--ssh',
      'use SSH instead of a token: create (or reuse) a key, print the public key to add, make SSH the default',
    )
    .option('--ssh-key', 'alias of --ssh')
    .option('--key-file <path>', 'with --ssh: use this private key file instead of generating one')
    .option('--agent', 'with --ssh: use your ssh-agent / ~/.ssh/config instead of a key file')
    .option('--default <method>', 'the default for new clones on this host: https or ssh')
    .option(
      '--check [repo-url]',
      'check that ssh works (git ls-remote on the repository when given, else ssh -T)',
    )
    .option('--status', 'only show whether it is connected')
    .option('--disconnect', 'remove the token saved by this command')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(gitConnect);
  program
    .command('connect <target>')
    .description(
      'sign in to your AI (ai) or connect your code (github) from this terminal: a link and a code to approve in any browser; the sign-in stays on this machine',
    )
    .option('--terminal', 'show the link and the code here (for a computer with no screen)')
    .option('--host <host>', 'github: the host (default github.com)')
    .option(
      '--code-timeout <seconds>',
      'how long to wait for the sign-in link or code (default 30 for github, 60 for ai); S skips any wait',
    )
    .option(
      '--timeout <seconds>',
      'how long to wait for your approval once the link is shown (default 300 for github, 600 for ai)',
    )
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(connectCommand);
  const benchmark = program
    .command('review-benchmark', { hidden: true })
    .description(
      'run the seeded-defect review benchmark through the PR-review path or the card Review stage, or compare two runs',
    );
  benchmark
    .command('run')
    .description(
      'review every case of the set with the named models; prints the number of review calls first',
    )
    .option('--target <name>', 'pr-review (default) or card-review')
    .option('--set <dir>', `the set folder holding manifest.json (default ${DEFAULT_BENCHMARK_SET})`)
    .option('--model <id>', 'a reviewer model (repeatable; required)', (v: string, all: string[] = []) => [
      ...all,
      v,
    ])
    .option('--runtime <id>', 'the runtime (default claude-code)')
    .option('--samples <n>', 'samples per case (default 3)')
    .option('--cases <ids>', 'only these case ids, comma separated (the report marks the run partial)')
    .option('--out <dir>', 'the output folder (default <set>/results/<UTC stamp>)')
    .option('--dry-run', 'print the plan and stop')
    .option(
      '--prompt <which>',
      'current (default) or baseline: the pinned reviewer prompt from before intent review',
    )
    .option('--yes', 'start without asking')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(async (opts: RunBenchmarkArgs & { dataDir?: string; pairing?: string }) => {
      const b = await loadReviewBenchmark();
      await b.reviewBenchmarkRun(opts, {
        env: process.env,
        isTTY: !!process.stdin.isTTY,
        print: (l) => console.log(l),
        confirm: b.askYes,
        runtime: async () => b.realBenchmarkRuntime(pairingPaths(opts)),
      });
    });
  benchmark
    .command('compare <a> <b>')
    .description('compare two result.json files of the same set version and prompt')
    .option(
      '--threshold <pp>',
      'flag a model whose catch or false-alarm rate moved more than this (default 15)',
    )
    .option('--force', 'compare runs of different set versions or prompts (marked NOT COMPARABLE)')
    .option('--prompts', 'compare two prompts on the same set (difference intervals per category)')
    .option('--out <dir>', 'also write compare.json and compare.md here')
    .action(async (a: string, b: string, opts: CompareBenchmarkArgs) => {
      const m = await loadReviewBenchmark();
      process.exitCode = m.reviewBenchmarkCompare(a, b, opts, (l) => console.log(l));
    });
  program
    .command('reviewer-token <action> [remote-url]')
    .description(
      'set, remove or show the comment-only token reviewers post with (action: set | remove | status); it stays encrypted on this machine',
    )
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(reviewerTokenCommand);
  program
    .command('status-token <provider>')
    .description(
      'set, show or remove the token the hard size check posts its commit status with (provider: github); it stays encrypted on this machine',
    )
    .option('--host <host>', 'the git host (default github.com; set it for GitHub Enterprise Server)')
    .option('--status', 'only show which hosts have a token')
    .option('--remove', 'remove the token for the host')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(statusTokenCommand);
  program
    .command('whatsapp-connect [integration-id]')
    .description(
      'bind the Meta app secret and verify token of a WhatsApp relay integration; they stay encrypted on this machine',
    )
    .option('--phone-number-id <id>', 'only deliver events for this business phone number')
    .option('--status', 'show what is bound (never the secrets)')
    .option('--disconnect', 'remove the secrets and stop serving the integration')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(whatsappConnect);
  program
    .command('jira-connect')
    .description(
      "set up this computer's Jira login (to download ticket attachments for agents and post approved updates); the API token stays on this computer",
    )
    .option('--base-url <url>', 'your Jira site, e.g. https://yourcompany.atlassian.net')
    .option('--email <address>', 'your Atlassian e-mail address (empty for a Data Center token)')
    .option('--status', 'only show whether it is connected')
    .option('--disconnect', 'remove the saved credentials')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(jiraConnect);
  const integrations = program
    .command('integrations')
    .description('the integrations of this computer (what the Integrations page shows) and the local policy');
  integrations
    .command('list', { isDefault: true })
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(integrationsList);
  integrations
    .command('allow-web <on|off>')
    .description('accept (on) or refuse (off) credentials and sign-ins submitted from the web app')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(integrationsAllowWeb);
  integrations
    .command('machine-admin <pairing>')
    .description('the pairing that may change machine-wide logins (~/.claude, gh, MCP) from the web')
    .option(...dataDirOpt)
    .action(integrationsMachineAdmin);
  const apps = program
    .command('apps')
    .description(
      'automated apps (a GitHub App) this computer can act as; the key is sealed here, tokens stay in memory',
    );
  apps
    .command('list', { isDefault: true })
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(appsListCmd);
  apps
    .command('connect <provider>')
    .description('connect an app installation from this terminal (provider: github)')
    .requiredOption('--app-id <id>', 'the App ID or client ID')
    .option(
      '--installation <id>',
      'the installation ID (empty: the only installation, or a list to pick from)',
    )
    .option('--host <host>', 'GitHub Enterprise Server host', 'github.com')
    .option('--key-file <path>', 'read the private key (.pem) from this file')
    .option('--key-stdin', 'read the private key from stdin')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(appsConnectCmd);
  apps
    .command('test <instance>')
    .description('check an app with its provider (signs a JWT, reads the installation, mints a token)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(appsTestCmd);
  apps
    .command('remove <instance>')
    .description('delete the sealed key of an app on this computer')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(appsRemoveCmd);
  const accounts = program
    .command('accounts')
    .description(
      'the Claude accounts of this machine (a project can name one; the main account is the default)',
    );
  accounts
    .command('list', { isDefault: true })
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(accountsList);
  accounts
    .command('add <key>')
    .description(
      'set up an account: its own folder (~/.claude-gw-<key>) and shell alias, or --config-dir <dir> to use a folder you name',
    )
    .option('--config-dir <dir>', 'use this Claude Code config folder as it is')
    .option('--oauth-token', 'save a token (read from stdin) instead of a config folder')
    .option('--api-key', 'save an API key (read from stdin) instead of a config folder')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(accountsAdd);
  accounts
    .command('login <key>')
    .description('sign in to the account in this terminal (claude auth login)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(accountsLogin);
  accounts
    .command('remove <key>')
    .description('unregister an account (its folder and alias are kept)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(accountsRemove);
  const ceo = program.command('ceo').description('the CEO on this computer');
  ceo
    .command('full-power <on|off|status>')
    .description(
      "let the CEO's chat with the Owner run as your own Claude Code on this machine (on), refuse it (off), or show the state",
    )
    .option(
      '--bypass',
      'with `on`: run the Owner chat without permission prompts, like your own terminal (explicit opt-in)',
    )
    .option('--strict', 'with `on`: use Claude Code auto mode and desk questions (the default)')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(ceoFullPower);
  ceo
    .command('turn')
    .description(
      'open ONE CEO owner turn with full power from this machine (server-started turns never get it, R18-S)',
    )
    .option('--minutes <n>', 'how long the opening stays valid (default 10)', '10')
    .action((o: { minutes: string }) => {
      try {
        ceoTurn(defaultCliDeps(), Number(o.minutes) || 10);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
  program
    .command('key')
    .description("print this computer's key fingerprint: check it here, never in the web (R18-S)")
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action((o: { dataDir?: string; pairing?: string }) => {
      const { root, entries } = selectPairings(o);
      for (const e of entries) {
        const k = new RunnerKeys(join(runnerPaths(entryDir(root, e)).secrets, 'runner-key.pem')).publicKey;
        console.log(`${e.id}: key ${k.keyId}`);
      }
    });
  registerPolicyCommands(program, () => ({
    ...defaultCliDeps(),
    audit: (e) => audit(policyDir(), null, { ...e, device: 'cli' }),
  }));
  registerApprovalsCommands(program);
  program
    .command('graph-check <repo>')
    .description(
      'index a clone into a scratch folder and print the counts (checks the bundled parser and grammars; writes nothing to a vault)',
    )
    .option('--out <dir>', 'write the graph here instead of a temporary folder')
    .action(async (repo: string, opts: { out?: string }) => {
      const { mkdtempSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { graphRepoKey } = await import('@aom/shared');
      const { indexRepository } = await import('./graph/indexer.ts');
      const out = opts.out ? resolve(opts.out) : mkdtempSync(join(tmpdir(), 'aom-graph-check-'));
      const r = await indexRepository({
        repoPath: resolve(repo),
        repoKey: graphRepoKey(resolve(repo)),
        repoName: 'check',
        graphDir: join(out, 'graph'),
        cacheDir: join(out, 'cache'),
        indexerVersion: RUNNER_VERSION,
      });
      console.log(
        `indexed ${r.files} files into ${r.nodes} nodes and ${r.edges} edges (${r.modules} modules) in ${r.durationMs} ms at ${r.commit.slice(0, 12)}; output in ${out}`,
      );
      if (r.parseFailures > 0) {
        console.error(`the parser failed on ${r.parseFailures} files: ${r.firstParseFailure}`);
        process.exitCode = 1;
      }
    });
  const repos = program.command('repos').description('manage the folders scanned for git repositories');
  repos
    .command('add <path>')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(reposAdd);
  repos
    .command('list')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(reposList);
  const relay = program
    .command('relay')
    .description('the inbound webhook integrations this computer serves (Business mode)');
  relay
    .command('add <integration-id>')
    .requiredOption('--kind <kind>', 'form_webhook, webhook_in, calendar_push or generic')
    .option('--label <text>', 'a name for the list')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(relayAdd);
  relay
    .command('remove <integration-id>')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(relayRemove);
  relay
    .command('list')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(relayList);
  const orgFolder = program
    .command('org-folder')
    .description("the folder whose git repositories an organization's architect may read (read-only)");
  orgFolder
    .command('set <organization-id> <path>')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(orgFolderSet);
  orgFolder
    .command('clear <organization-id>')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(orgFolderClear);
  orgFolder
    .command('list')
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(orgFolderList);
  const extras = program
    .command('extras')
    .description('optional tools the Guildwise app installs for itself, in its own home (never system-wide)');
  extras
    .command('install <name>')
    .description(
      `install or update an extra as the Guildwise app's own user (name: ${EXTRAS.join(' | ')}); never as root`,
    )
    .action(extrasInstall);
  const backend = program
    .command('backend')
    .description('Claude Code backends of this computer (a gateway or a local model server)');
  backend
    .command('set <backend>')
    .description(
      'register an Anthropic-compatible gateway or local model server (backend: gateway); the key is read from stdin only',
    )
    .requiredOption('--base-url <url>', 'the gateway URL, without /v1 (for example http://localhost:8080)')
    .option('--auth-style <style>', 'send the key as bearer (default) or x-api-key')
    .option('--token-stdin', 'read the key from stdin (leave out for a server that needs none)')
    .option('--model <id>', 'the model the agents run on')
    .option('--list-models', 'print the models the gateway lists, one per line, and store nothing')
    .option(
      '--request-override',
      'ask the server to run every agent of this computer on this gateway and model',
    )
    .option(...pairingOpt)
    .option(...dataDirOpt)
    .action(backendSet);
  registerSetupCommand(program);
  return program;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

async function backendSet(
  id: string,
  o: {
    baseUrl: string;
    authStyle?: string;
    tokenStdin?: boolean;
    model?: string;
    listModels?: boolean;
    requestOverride?: boolean;
    dataDir?: string;
    pairing?: string;
  },
): Promise<void> {
  if (id !== 'gateway')
    throw new Error('Only "gateway" can be set here; set Bedrock or Vertex AI in the web app.');
  const token = o.tokenStdin ? await readStdin() : '';
  if (o.listModels) {
    for (const m of await listGatewayModels({ baseUrl: o.baseUrl, token, authStyle: o.authStyle }))
      console.log(m);
    return;
  }
  if (o.requestOverride && !o.model?.trim()) throw new Error('--request-override needs --model');
  const paths = pairingPaths(o);
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  const r = await setGatewayBackend(
    { store, publicKey: keys.publicKey },
    {
      baseUrl: o.baseUrl,
      token,
      ...(o.authStyle ? { authStyle: o.authStyle } : {}),
      ...(o.model ? { model: o.model } : {}),
    },
  );
  if (!r.ok) throw new Error(`The gateway was not stored: ${r.error}`);
  if (r.note) console.log(`${r.note} Using ${r.url}`);
  console.log(`Gateway stored: ${r.url}`);
  if (o.requestOverride && o.model) {
    writeOverrideRequest(paths.root, { backend: 'gateway', model: o.model.trim() });
    console.log(
      `Every agent of this computer will run on ${o.model.trim()} once the Guildwise app reports to the server.`,
    );
  }
}

// `pnpm run dev -- --data-dir x` forwards the literal `--`; drop it so the options still parse.
const argv = [...process.argv];
const dashdash = argv.indexOf('--');
if (dashdash > 1) argv.splice(dashdash, 1);

buildProgram()
  .parseAsync(argv)
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });

/** Is a pairing of this computer in office-work-only mode (setup --office)? Then the local AI key page is served. */
function officePaired(root: string): boolean {
  try {
    return loadIndex(root).pairings.some((e) => {
      try {
        return loadConfig(entryConfigPath(root, e)).mode === 'office';
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function officeRunner(host: RunnerHost | undefined): OfficeWindowDeps | null {
  for (const r of host?.running.values() ?? []) {
    const o = r.runner.officeWindow();
    if (o) return o;
  }
  return null;
}
