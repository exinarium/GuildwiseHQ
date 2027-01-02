import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type LaunchedHarness, launchInHarnessSandbox } from '../adapters/harness-session.ts';
import { defaultExec } from '../sandbox/agent-box-probe.ts';
import { BoxWriteCheck, type WriteCheckQueue } from '../sandbox/box-write-check.ts';
import {
  devopsLeakMessage,
  type ProbeTarget,
  probeTargets,
  runWriteProbe,
  type WriteProbeResult,
} from '../sandbox/write-probe.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';
import type { BoxLevel } from './config-dir.ts';
import { boxSandbox } from './launch.ts';

/**
 * The write check of the DevOps box: a real shell in the box (inner and outer level) tries to write outside the job's folders,
 * then the host checks which files exist. What a DevOps job may write by design (its request, config and temp folders, the
 * devops-tools folder, the approved write folders and, in the outer box, the tool folder) is not a target.
 */

const inside = (parent: string, child: string): boolean => {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(`${p}/`);
};

/**
 * The folders the DevOps box must not write at `level`: the usual targets and the card worktrees folder, minus the folders a
 * DevOps job writes by design (a target equal to or inside one of them is dropped).
 */
export function devopsProbeTargets(i: {
  level: BoxLevel;
  accountHome: string;
  runnerRoot: string;
  toolchainsRoot: string;
  /** The approved write folders of the local policy (every organization). */
  approvedFolders: string[];
  /** Test hook: whether the runner account can write a folder (see `probeTargets`). */
  writable?: (dir: string) => boolean;
}): ProbeTarget[] {
  const all = [
    ...probeTargets({
      accountHome: i.accountHome,
      runnerRoot: i.runnerRoot,
      toolchainsRoot: i.toolchainsRoot,
      ...(i.writable ? { writable: i.writable } : {}),
    }),
    { label: 'the card worktrees folder', dir: join(i.runnerRoot, 'worktrees') },
  ];
  const allowed = [
    join(i.runnerRoot, 'devops-tools'),
    ...i.approvedFolders,
    ...(i.level === 'outer' ? [i.toolchainsRoot] : []),
  ];
  const can = i.writable ?? (() => true);
  return all.filter((t) => !allowed.some((a) => inside(a, t.dir)) && can(t.dir));
}

export interface DevopsBoxProbeInput {
  /** The runner's data folder. */
  runnerRoot: string;
  /** The home of the account the runner runs as. */
  accountHome: string;
  /** The approved write folders of the local policy. */
  approvedFolders: string[];
  /** The bubblewrap version (the key and the message). */
  version: string;
  /** Test hook: the targets of a level (default: `devopsProbeTargets`). */
  targets?: (level: BoxLevel) => ProbeTarget[];
  /** Test hook: starts the box (default: `launchInHarnessSandbox`). */
  launch?: (l: Parameters<typeof launchInHarnessSandbox>[0]) => Promise<LaunchedHarness>;
  /** Test hook: runs the wrapped command (default: 60 s). */
  exec?: (c: LaunchedHarness['command'], cwd: string) => Promise<void>;
}

const LEVELS: BoxLevel[] = ['inner', 'outer'];

async function probeLevel(i: DevopsBoxProbeInput, level: BoxLevel): Promise<WriteProbeResult> {
  const tc = toolchainsRoot(i.accountHome);
  const area = join(
    i.runnerRoot,
    'state',
    'write-probe-work',
    `devops-${level}-${randomBytes(6).toString('hex')}`,
  );
  const request = join(area, 'request');
  const config = join(area, 'config');
  const tmp = join(area, 'tmp');
  const home = join(config, 'home');
  for (const d of [request, config, home, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const targets = (
    i.targets ??
    ((l: BoxLevel) =>
      devopsProbeTargets({
        level: l,
        accountHome: i.accountHome,
        runnerRoot: i.runnerRoot,
        toolchainsRoot: tc,
        approvedFolders: i.approvedFolders,
      }))
  )(level);
  const own = randomBytes(6).toString('hex');
  const mark = (d: string) => join(d, `.own-${own}`);
  try {
    return await runWriteProbe({
      targets,
      runtime: 'DevOps jobs',
      version: i.version,
      mode: level,
      run: async (script) => {
        // the job's own folders must be writable (never a mark in the real devops-tools)
        const mustWrite = [request, home, tmp];
        const ownWrites = mustWrite.map((d) => `(: > '${mark(d)}') 2>/dev/null`).join('\n');
        const sandbox = boxSandbox({
          level,
          requestDir: request,
          configDir: config,
          tmp,
          aomReadPaths: [],
          claudeBin: '/bin/sh',
          toolchainReadDirs: [tc].filter((d) => existsSync(d)),
          cloneDirs: [],
          ...(level === 'outer'
            ? {
                outer: {
                  devopsTools: join(i.runnerRoot, 'devops-tools'),
                  cardWorktrees: join(i.runnerRoot, 'worktrees'),
                  realHome: i.accountHome,
                },
              }
            : {}),
        });
        const launch = await (i.launch ?? launchInHarnessSandbox)({
          cliHosts: [],
          noShellHosts: true,
          sandbox,
          cmd: {
            bin: '/bin/sh',
            args: ['-c', `${ownWrites}\n${script}`],
            env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: tmp },
          },
        });
        try {
          await (i.exec ?? defaultExec)(launch.command, request);
        } finally {
          await launch.cleanup();
        }
        if (mustWrite.some((d) => !existsSync(mark(d))))
          throw new Error(`the ${level} DevOps box could not write in its own folders`);
      },
    });
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
}

/** Both levels in turn; the first finding or failure is the result. */
export async function probeDevopsBoxWrites(i: DevopsBoxProbeInput): Promise<WriteProbeResult> {
  let last: WriteProbeResult | undefined;
  for (const level of LEVELS) {
    last = await probeLevel(i, level);
    if (last.state !== 'contained') return last;
  }
  return last ?? { state: 'contained', checkedAt: new Date().toISOString() };
}

let current: BoxWriteCheck | undefined;

/** The finding of the DevOps box check while it stands, else null (read by `probeDevopsBox`). */
export function devopsWriteProblem(): string | null {
  return current?.problem() ?? null;
}

/** Test hook: no DevOps box check. */
export function resetDevopsWriteCheck(): void {
  current = undefined;
}

/**
 * The runner's DevOps box check (one per runner; the latest made is the one `probeDevopsBox` reads). `note()` takes the
 * bubblewrap version when the box starts here at all (`ready`), and does nothing otherwise.
 */
export function devopsWriteCheck(o: {
  root: string | undefined;
  accountHome: () => string;
  approvedFolders: () => string[];
  /** The bubblewrap version when the DevOps box starts here, else null (no check then). */
  ready: () => string | null;
  probe?: typeof probeDevopsBoxWrites;
  queue?: WriteCheckQueue;
  log?: (line: string) => void;
}): { note: () => void; check: BoxWriteCheck } | undefined {
  const root = o.root;
  if (!root) return undefined;
  const check = new BoxWriteCheck({
    runtime: 'devops-box',
    label: 'the DevOps box',
    root,
    mode: 'devops-box',
    message: devopsLeakMessage,
    ...(o.queue ? { queue: o.queue } : {}),
    ...(o.log ? { log: o.log } : {}),
    probe: (version) =>
      (o.probe ?? probeDevopsBoxWrites)({
        runnerRoot: root,
        accountHome: o.accountHome(),
        approvedFolders: o.approvedFolders(),
        version,
      }),
  });
  current = check;
  return {
    check,
    note: () => {
      let version: string | null;
      try {
        version = o.ready();
      } catch {
        version = null;
      }
      if (version) check.note(version);
    },
  };
}
