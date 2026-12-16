/**
 * Creating and starting a catalogue starter on this computer (docs/STACK-CATALOGUE.md). The steps run through an
 * `Executor` (in the deps box for the real test); nothing here goes through a shell and no step is given input.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { commandText, fillArgv, fillStep, fillText, type Starter, type StarterStart } from '@aom/shared';
import { detectStacks, viewOf } from './detect.ts';
import type { Executor } from './exec.ts';
import { STACKS } from './stacks.ts';

export const STEP_TIMEOUT_MS = 10 * 60_000;
const TAIL = 8 * 1024;

/** A step or check that failed: names the starter, the phase and the command, and carries the last output. */
export class StarterError extends Error {
  constructor(
    readonly starterId: string,
    readonly phase: string,
    readonly command: string,
    readonly output: string,
  ) {
    super(`${starterId}: ${phase} failed\n$ ${command}\n${output.slice(-TAIL)}`);
  }
}

/** Runs the create steps. The project folder is `parent/name`. */
export async function createStarter(
  starter: Starter,
  parent: string,
  name: string,
  exec: Executor,
): Promise<string> {
  const project = join(parent, name);
  const vals = { name };
  let n = 0;
  for (const raw of starter.create.steps) {
    n += 1;
    const step = fillStep(raw, vals);
    const phase = `create step ${n}`;
    if (step.kind === 'write') {
      const target = resolve(project, step.path);
      if (!target.startsWith(resolve(project) + sep))
        throw new StarterError(starter.id, phase, `write ${step.path}`, 'path leaves the project');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, step.text);
      continue;
    }
    if (step.cwd === 'project') mkdirSync(project, { recursive: true });
    const [cmd, ...args] = step.argv;
    const r = await exec.run(cmd!, args, {
      cwd: step.cwd === 'project' ? project : parent,
      timeoutMs: STEP_TIMEOUT_MS,
      needsDns: true,
      ...(step.env ? { env: step.env } : {}),
    });
    if (r.exitCode !== 0) {
      const why = r.timedOut ? 'timed out: it waited for input or hung\n' : '';
      throw new StarterError(starter.id, phase, commandText([step]), why + r.stdout + r.stderr);
    }
  }
  return project;
}

/** The dependency installs of the detected runtime (`StackSpec.deps`), the same ones the runner runs for any project. */
export async function installStarterDeps(starter: Starter, project: string, exec: Executor): Promise<void> {
  const runtime = starter.identify.runtime;
  if (!runtime) return;
  const view = viewOf(project);
  const detection = detectStacks(view).find((d) => d.id === runtime);
  if (!detection)
    throw new StarterError(
      starter.id,
      'deps',
      `detect ${runtime}`,
      `${runtime} was not detected in ${project}`,
    );
  const steps = STACKS.find((s) => s.id === runtime)?.deps?.(detection, view.platform) ?? [];
  for (const s of steps) {
    const r = await exec.run(s.cmd, s.args, { cwd: project, timeoutMs: STEP_TIMEOUT_MS, needsDns: true });
    if (r.exitCode !== 0)
      throw new StarterError(starter.id, 'deps', `${s.cmd} ${s.args.join(' ')}`, r.stdout + r.stderr);
  }
}

export interface RunningStarter {
  child: ChildProcess;
  output(): string;
}

/** Starts the test copy in its own process group; stop it with `stopStarter`. */
export function startStarter(
  start: Exclude<StarterStart, { kind: 'none' }>,
  project: string,
  port: number,
  env: NodeJS.ProcessEnv = {},
): RunningStarter {
  const [cmd, ...args] = fillArgv(start.argv, { name: '', port });
  const extra = Object.fromEntries(
    Object.entries(start.env ?? {}).map(([k, v]) => [k, fillText(v, { name: '', port })]),
  );
  let out = '';
  const child = spawn(cmd!, args, {
    cwd: project,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, ...extra },
  });
  const keep = (b: Buffer) => {
    out = (out + b.toString()).slice(-TAIL * 2);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.on('error', (e) => keep(Buffer.from(String(e))));
  return { child, output: () => out };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until the start step counts as started: an HTTP answer, or a process that is still up. */
export async function waitReady(
  start: Exclude<StarterStart, { kind: 'none' }>,
  run: RunningStarter,
  port: number,
): Promise<{ ok: boolean; detail: string }> {
  const exited = () => run.child.exitCode !== null || run.child.signalCode !== null;
  if (start.kind === 'process') {
    await sleep(start.aliveSec * 1000);
    return exited() ? { ok: false, detail: 'the process ended' } : { ok: true, detail: 'alive' };
  }
  const url = `http://127.0.0.1:${port}${start.path}`;
  const deadline = Date.now() + start.readyWithinSec * 1000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (exited())
      return { ok: false, detail: `the process ended (exit ${run.child.exitCode ?? run.child.signalCode})` };
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      last = `HTTP ${res.status}`;
      if (res.status === start.status) return { ok: true, detail: `${url} ${last}` };
    } catch (e) {
      last = (e as Error).message;
    }
    await sleep(1000);
  }
  return { ok: false, detail: `${url}: ${last} after ${start.readyWithinSec} s` };
}

/** Stops the whole process group (dev servers start children): SIGTERM, then SIGKILL after 5 s. */
export async function stopStarter(run: RunningStarter): Promise<void> {
  const pid = run.child.pid;
  if (!pid) return;
  const signal = (s: NodeJS.Signals) => {
    try {
      process.kill(-pid, s);
    } catch {
      /* already gone */
    }
  };
  signal('SIGTERM');
  const until = Date.now() + 5000;
  while (Date.now() < until && run.child.exitCode === null && run.child.signalCode === null) await sleep(100);
  signal('SIGKILL');
}
