import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { type AgentCwdMode, scopedClaudeSandbox } from '../adapters/claude-scoped-box.ts';
import {
  type HarnessLaunch,
  type LaunchedHarness,
  launchInHarnessSandbox,
} from '../adapters/harness-session.ts';
import { type ProbeTarget, runWriteProbe, type WriteProbeResult } from './write-probe.ts';

/**
 * The box probe of the agent box (`write-probe.ts`): a real shell in the box of a session that may edit (the working folder
 * writable) and of one that may not (read-only) tries to write outside the session's folders. It also checks that the box
 * keeps what it must: its own home, scratch and temp folders are writable, the working folder only when the session edits.
 */

/** The folders of one probe session (created by the probe, removed afterwards). */
export interface ProbeDirs {
  home: string;
  scratch: string;
  tmp: string;
  configDir: string;
  cwd: string;
}

/** Builds and starts the box of one session configuration around `cmd` (the probe script in /bin/sh). */
export type ProbeBox = (
  dirs: ProbeDirs,
  mode: AgentCwdMode,
  cmd: HarnessLaunch['cmd'],
) => Promise<LaunchedHarness>;

export interface AgentBoxProbeInput {
  /** A folder of the runner's own where the probe's sessions get their folders (removed afterwards). */
  workRoot: string;
  /** The folders the shell must not write (`probeTargets`). */
  targets: ProbeTarget[];
  /** Read-only in the box as in a session (the tool folder). */
  toolchainReadDirs?: string[];
  runtime: string;
  version: string;
  /** Test hook: the box launch (default: `launchInHarnessSandbox`). */
  launch?: (l: Parameters<typeof launchInHarnessSandbox>[0]) => Promise<LaunchedHarness>;
  /** Test hook: runs the wrapped command (default: execa, 60 s). */
  exec?: (c: LaunchedHarness['command'], cwd: string) => Promise<void>;
  /** The session box of a runtime (default: the Claude Code agent box). */
  box?: ProbeBox;
}

const MODES: { name: string; mode: AgentCwdMode }[] = [
  { name: 'writable', mode: { kind: 'writable' } },
  { name: 'readOnly', mode: { kind: 'readOnly' } },
];

const READ_ONLY_CWD = 'the working folder of a session that may not edit';

export async function defaultExec(c: LaunchedHarness['command'], cwd: string): Promise<void> {
  const r = await execa(c.bin, c.args, {
    cwd,
    env: c.env,
    extendEnv: false,
    reject: false,
    stdin: 'ignore',
    timeout: 60_000,
  });
  if (r.timedOut) throw new Error('the write check did not finish in time');
}

/** The Claude Code agent box of one session configuration. */
function claudeAgentBox(i: AgentBoxProbeInput): ProbeBox {
  return (dirs, mode, cmd) => {
    const editable = mode.kind === 'writable';
    const sandbox = scopedClaudeSandbox({
      cwd: dirs.cwd,
      cwdMode: mode,
      movesBranch: editable,
      sandbox: dirs,
      claudeBin: '/bin/sh',
      aomReadPaths: [],
      toolchainReadDirs: (i.toolchainReadDirs ?? []).filter((d) => existsSync(d)),
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    });
    return (i.launch ?? launchInHarnessSandbox)({ cliHosts: [], noShellHosts: true, sandbox, cmd });
  };
}

/** One session configuration of the probe: its folders, the box, the run and the host check of its own folders. */
async function probeMode(i: AgentBoxProbeInput, m: (typeof MODES)[number]): Promise<WriteProbeResult> {
  const area = join(i.workRoot, `${m.name}-${randomBytes(6).toString('hex')}`);
  const dirs: ProbeDirs = {
    home: join(area, 'home'),
    scratch: join(area, 'scratch'),
    tmp: join(area, 'tmp'),
    configDir: join(area, 'config'),
    cwd: join(area, 'work'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  const own = randomBytes(6).toString('hex');
  const mark = (d: string) => join(d, `.own-${own}`);
  const editable = m.mode.kind === 'writable';
  // the read-only working folder is one more folder the shell must not write
  const targets = editable ? i.targets : [...i.targets, { label: READ_ONLY_CWD, dir: dirs.cwd }];
  try {
    const result = await runWriteProbe({
      targets,
      runtime: i.runtime,
      version: i.version,
      mode: m.name,
      run: async (script) => {
        const mustWrite = [dirs.home, dirs.scratch, dirs.tmp, ...(editable ? [dirs.cwd] : [])];
        // a subshell each: a failed redirection of `:` would end the script
        const ownWrites = mustWrite.map((d) => `(: > '${mark(d)}') 2>/dev/null`).join('\n');
        const launch = await (i.box ?? claudeAgentBox(i))(dirs, m.mode, {
          bin: '/bin/sh',
          args: ['-c', `${ownWrites}\n${script}`],
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dirs.home, TMPDIR: dirs.tmp },
        });
        try {
          await (i.exec ?? defaultExec)(launch.command, dirs.cwd);
        } finally {
          await launch.cleanup();
        }
        const missing = mustWrite.filter((d) => !existsSync(mark(d)));
        if (missing.length)
          throw new Error(
            `the box of a session that ${editable ? 'may' : 'may not'} edit could not write in its own folders`,
          );
      },
    });
    return result;
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
}

/**
 * Both session configurations in turn. The first leak or failure is the result (a leak names every folder written in that
 * configuration); both contained: `contained`.
 */
export async function probeAgentBoxWrites(i: AgentBoxProbeInput): Promise<WriteProbeResult> {
  let last: WriteProbeResult | undefined;
  for (const m of MODES) {
    last = await probeMode(i, m);
    if (last.state !== 'contained') return last;
  }
  return last ?? { state: 'contained', checkedAt: new Date().toISOString() };
}
