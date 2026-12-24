import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MergeCheckJob, MergeCheckResult } from '@aom/shared';
import { normalizeRemoteUrl } from '@aom/shared';
import { scanCloneEntries } from '../adapters/read-only-dirs.ts';
import { probeBwrap } from '../box/bwrap.ts';
import { underRoot } from '../box/folder-check.ts';
import { type CloneGit, removeLeftCheckout } from '../checks/left-checkouts.ts';
import { OFFLINE_ENV } from '../checks/offline-env.ts';
import { prepareAdapter } from '../checks/prepare-adapter.ts';
import type { RunnerConfig } from '../config.ts';
import { detachedCheckout } from '../delivery/checkout.ts';
import { scanAllRepos, withRemote } from '../git/repo-scan.ts';
import type { Logger } from '../log.ts';
import { runnerPaths } from '../paths.ts';
import { sealMarkerFor } from '../policy/integrity.ts';
import { PolicyStore, policyDir } from '../policy/store.ts';
import { cacheEnv, ensureSharedCaches, sharedCacheRoot } from '../sandbox/sandbox.ts';
import { allowedServices, decidePostMergeServices } from '../sandbox/test-services.ts';
import { ToolchainRegistry } from '../toolchain/registry.ts';
import {
  type BoxForbidden,
  type BoxSpec,
  boxEnv,
  boxLaunch,
  boxPrograms,
  boxToolchains,
  prepareBoxDir,
} from './box.ts';
import { runJob } from './job.ts';
import { CgroupTree, defaultTotals, jobMinutesFor, resolveLimits } from './limits.ts';
import { type GitRun, unpinTested } from './merge.ts';
import {
  type BwrapHealth,
  boxChecks,
  initialProbes,
  type ProbeRun,
  programHealth,
  runStartupProbes,
} from './probe.ts';
import { type ApprovedProgram, approvedPrograms } from './programs.ts';
import { MergeCheckService, mergeCheckDir } from './service.ts';

/** Only these host variables reach the box; everything else (tokens, sockets, the runner's own) stays outside. */
const HOST_ENV_KEEP = ['LANG', 'LC_ALL', 'TZ'] as const;

/** Why the merge check cannot run on this computer (not Linux, no delegated cgroup); null when it can. */
export function mergeCheckUnavailable(o: { platform: NodeJS.Platform; tree: () => CgroupTree | null }): {
  reason: string | null;
  tree: CgroupTree | null;
} {
  if (o.platform !== 'linux')
    return { reason: 'the merge check runs on Linux with systemd only', tree: null };
  let tree: CgroupTree | null = null;
  try {
    tree = o.tree();
    if (!tree) return { reason: 'no cgroup v2 path for this process', tree: null };
    tree.setup();
  } catch (err) {
    return {
      reason: `no delegated cgroup for the job limits (is the merge-check unit installed? guildwise-admin fix merge-check-unit): ${err instanceof Error ? err.message : String(err)}`,
      tree: null,
    };
  }
  return { reason: null, tree };
}

/**
 * The toolchains the box gets: the same registry the runner gives the agents (config `toolchainPaths` and `dotnetRoot`,
 * the detected toolchains, the DevOps-registered ones), with the same gates: a DevOps entry reaches the box only once the
 * owner pinned it in policy.json, and the box-writable DevOps tool prefix never does.
 */
export function mergeCheckToolchains(o: {
  dataDir: string;
  config: Pick<RunnerConfig, 'runtimes' | 'dotnetRoot'>;
  home: string;
  policy?: () => { toolchainPins: string[] };
  platform?: NodeJS.Platform;
}): ToolchainRegistry {
  const paths = runnerPaths(o.dataDir);
  const reg = new ToolchainRegistry(
    paths.toolchains,
    paths.root,
    () => ({
      toolchainPaths: o.config.runtimes['claude-code'].toolchainPaths,
      ...(o.config.dotnetRoot ? { dotnetRoot: o.config.dotnetRoot } : {}),
    }),
    o.home,
    o.platform ?? process.platform,
  );
  const policy =
    o.policy ?? (() => new PolicyStore(policyDir(), { sealMarker: sealMarkerFor(paths.root) }).get());
  reg.pinned = (h) => {
    try {
      return policy().toolchainPins.includes(h);
    } catch {
      return false;
    }
  };
  reg.treeOk = (d) => !underRoot(resolve(d), join(paths.root, 'devops-tools'));
  return reg;
}

/**
 * What a job cut by a stop or crash left behind, removed before it runs again: its cgroup, the throw-away checkout with
 * its worktree entry in the clone (else `git worktree add` refuses the same path on the re-run) and the box folder.
 */
export function mergeCheckCleanupLeft(o: {
  dataDir: string;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  removeJobCgroup(jobId: string): void;
  log: Logger;
  git?: CloneGit;
}): (jobId: string, job: MergeCheckJob) => Promise<void> {
  return async (jobId, job) => {
    const jobs = join(mergeCheckDir(o.dataDir), 'jobs');
    o.removeJobCgroup(jobId);
    await removeLeftCheckout(jobs, jobId, job.repo.remoteUrlNormalized, {
      findRepo: o.findRepo,
      log: o.log,
      label: 'merge-check',
      ...(o.git ? { git: o.git } : {}),
    });
    rmSync(join(jobs, jobId, 'box'), { recursive: true, force: true });
  };
}

/** Drops the tested-commit pins (`refs/merge-check/<jobId>`) of pruned jobs from their clones. */
export function mergeCheckDropPins(o: {
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  git: GitRun;
}): (jobs: MergeCheckJob[]) => Promise<void> {
  return async (jobs) => {
    for (const j of jobs) {
      const repo = await o.findRepo(j.repo.remoteUrlNormalized).catch(() => undefined);
      if (repo) await unpinTested(o.git, repo.localPath, j.jobId);
    }
  };
}

/**
 * A start-up version probe on the host, outside the box: a fixed env with no host variable, a throw-away HOME (removed
 * afterwards) as HOME and cwd, so a CLI's `--version` cannot read a sign-in; 10 s and 64 KB at most. Never throws.
 */
export const probeRun: ProbeRun = (bin, args) =>
  new Promise((resolveP) => {
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), 'aom-mc-probe-'));
    } catch (err) {
      resolveP({ code: null, out: err instanceof Error ? err.message : String(err) });
      return;
    }
    execFile(
      bin,
      args,
      {
        cwd: dir,
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        env: { PATH: '/usr/bin:/bin', HOME: dir, LANG: 'C' },
      },
      (err, stdout, stderr) => {
        rmSync(dir, { recursive: true, force: true });
        const code = err
          ? typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : null
          : 0;
        resolveP({ code, out: `${String(stdout)}${String(stderr)}` });
      },
    );
  });

export const realGit: GitRun = (cwd, args, o) =>
  new Promise((resolveP) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: o?.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C', GIT_TERMINAL_PROMPT: '0', HOME: homedir() },
      },
      (err, stdout, stderr) => {
        const code = err
          ? typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1
          : 0;
        resolveP({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

/**
 * Builds the service with the real parts: detached checkout from the runner's clones, git merges outside the box, the
 * allow-list box per launch inside the job cgroup, the shared prepare adapter, the declared services. Used by
 * `aom-runner merge-check serve`.
 */
export function createMergeCheckService(o: {
  dataDir: string;
  config: RunnerConfig;
  version: string;
  packageDir: string;
  currentLink?: string;
  log: Logger;
  platform?: NodeJS.Platform;
  home?: string;
  /** Test hook: the approved programs (default `approvedPrograms` on the host PATH). */
  findPrograms?: () => ApprovedProgram[];
  /** Test hook: runs a start-up version probe (default `probeRun`: empty env, a throw-away HOME, 10 s). */
  probeRun?: ProbeRun;
  /** Test hook: the bubblewrap probe (default `probeBwrap('/usr/bin/bwrap')`). */
  bwrapProbe?: () => BwrapHealth;
}): MergeCheckService {
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  const paths = runnerPaths(o.dataDir);
  const cacheRoot = sharedCacheRoot(paths);
  const totals = defaultTotals();
  const limits = resolveLimits(o.config.mergeCheck, totals);
  const avail = mergeCheckUnavailable({ platform, tree: () => CgroupTree.detect() });
  const programs: ApprovedProgram[] = o.findPrograms
    ? o.findPrograms()
    : approvedPrograms({ pathVar: process.env.PATH ?? '', home });
  const toolchains = mergeCheckToolchains({ dataDir: o.dataDir, config: o.config, home, platform });
  const findRepo = async (n: string) => {
    const all = withRemote(await scanAllRepos(o.config.repoRoots));
    return all.find((r) => normalizeRemoteUrl(r.remoteUrl) === n);
  };
  const prepare = prepareAdapter({ trustLockfile: o.config.prepTrustLockfile !== false });
  const host: Record<string, string> = {};
  for (const k of HOST_ENV_KEEP) if (process.env[k]) host[k] = process.env[k] as string;
  const forbiddenBase = (): BoxForbidden => ({
    realHome: home,
    dataDir: o.dataDir,
    allowedInData: [cacheRoot],
    extra: [join(mergeCheckDir(o.dataDir), 'sock'), paths.agents, paths.vaults, paths.secrets],
  });
  const forbidden = (jobDir: string, clonePath: string): BoxForbidden => {
    const b = forbiddenBase();
    return { ...b, allowedInData: [...b.allowedInData, jobDir, join(clonePath, '.git')] };
  };
  let probes = initialProbes(programHealth(programs, forbiddenBase()), avail.reason);
  return new MergeCheckService({
    dataDir: o.dataDir,
    logsDir: paths.logs,
    version: o.version,
    packageDir: o.packageDir,
    ...(o.currentLink ? { currentLink: o.currentLink } : {}),
    log: o.log,
    unavailable: () => avail.reason,
    health: () => ({
      limits: { ...limits },
      capabilities: Object.fromEntries(probes.programs.map((p) => [p.id, p.state])),
      programs: probes.programs,
      probes,
    }),
    probe: async () => {
      probes = await runStartupProbes({
        programs,
        forbidden: forbiddenBase(),
        unavailable: avail.reason,
        run: o.probeRun ?? probeRun,
        bwrap: o.bwrapProbe ?? (() => probeBwrap('/usr/bin/bwrap')),
        boxChecks: platform === 'linux' ? boxChecks('/usr/bin/bwrap', process.execPath) : [],
      });
      return probes;
    },
    cleanupLeft: mergeCheckCleanupLeft({
      dataDir: o.dataDir,
      findRepo,
      removeJobCgroup: (jobId) => avail.tree?.removeJob(jobId),
      log: o.log,
    }),
    pruned: mergeCheckDropPins({ findRepo, git: realGit }),
    run: async (job: MergeCheckJob, r): Promise<MergeCheckResult> => {
      const jobDir = join(mergeCheckDir(o.dataDir), 'jobs', job.jobId);
      const boxDir = join(jobDir, 'box');
      await ensureSharedCaches(cacheRoot);
      const result = await runJob(job, {
        jobDir,
        logDir: join(paths.logs, 'merge-check', job.jobId),
        findRepo,
        checkout: detachedCheckout,
        git: realGit,
        cgroup: () => {
          if (!avail.tree) throw new Error(avail.reason ?? 'no job limits');
          return avail.tree.job(job.jobId, limits);
        },
        jobMinutes: jobMinutesFor(limits, job.jobMinutes),
        launch: async (l) => {
          const fb = forbidden(jobDir, l.clonePath);
          const bp = boxPrograms(programs, fb);
          if (bp.refused.length)
            o.log.warn(`merge check ${job.jobId}: programs left out of the box: ${bp.refused.join(', ')}`);
          if (!existsSync(join(boxDir, 'tmp'))) prepareBoxDir(boxDir, bp.programs);
          const tc = boxToolchains(toolchains.resolve(), fb);
          if (tc.refused.length)
            o.log.warn(
              `merge check ${job.jobId}: toolchain folders left out of the box: ${tc.refused.join(', ')}`,
            );
          const spec: BoxSpec = {
            boxDir,
            checkout: l.checkout,
            gitEntries: scanCloneEntries(join(l.clonePath, '.git')),
            toolchainDirs: tc.toolchainDirs,
            cacheRoot,
            mode: l.mode,
            programs: bp.programs,
            tmpfsMb: limits.tmpfsMb,
            cwd: l.cwd,
          };
          return boxLaunch({
            spec,
            forbidden: fb,
            env: boxEnv({
              pathDirs: tc.pathDirs,
              toolchainEnv: tc.env,
              cacheEnv: cacheEnv(cacheRoot),
              offline: { ...OFFLINE_ENV },
              host,
              ...(l.runId ? { runId: l.runId } : {}),
            }),
            argv: l.argv,
            services: l.services,
            wrap: (argv) => l.wrap(argv),
          });
        },
        prepare,
        services: (declared) => allowedServices(decidePostMergeServices(declared, platform, new Set())),
        attempts: r.attempts,
        signal: r.signal,
      });
      return result;
    },
  });
}
