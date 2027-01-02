import { readFileSync } from 'node:fs';
import type { EnvironmentReport, RepoCloneResult } from '@aom/shared';
import { cliHint } from '../policy/local-command.ts';
import { writeFileAtomic } from '../policy/store.ts';

/**
 * What this computer did to prepare the projects since the runner connected: the clones and the environment checks
 * (`env.ensure`) with their outcome, including a local hold. The runner service writes it to `<pairing>/readiness.json`;
 * `guildwise-runner ready` reads it, so the installer can end with "Ready" only when the projects really are.
 */

export const MAX_CLONES = 200;
export const MAX_PROJECTS = 100;

export type CloneState = 'cloning' | 'cloned' | 'failed';
export type ProjectState = 'preparing' | 'ready' | 'failed' | 'needs_access' | 'held';

export interface CloneEntry {
  name: string;
  state: CloneState;
  detail?: string;
  at: string;
}

export interface ProjectEntry {
  repos: string[];
  state: ProjectState;
  summary?: string;
  fix?: string;
  heldId?: string;
  beyond?: string[];
  at: string;
}

export interface Readiness {
  connectedAt?: string;
  lastEventAt?: string;
  clones: Record<string, CloneEntry>;
  projects: Record<string, ProjectEntry>;
}

const empty = (): Readiness => ({ clones: {}, projects: {} });
const cut = (s: string | undefined, n = 500): string | undefined => (s ? s.slice(0, n) : undefined);

/** Keeps only the newest `max` entries (by `at`). */
function capped<T extends { at: string }>(rec: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(rec);
  if (keys.length <= max) return rec;
  const keep = keys.sort((a, b) => (rec[b]?.at ?? '').localeCompare(rec[a]?.at ?? '')).slice(0, max);
  return Object.fromEntries(keep.map((k) => [k, rec[k] as T]));
}

/** Reads the log; a missing or unreadable file is an empty one. */
export function readReadiness(file: string): Readiness {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Partial<Readiness>;
    return {
      ...(typeof r.connectedAt === 'string' ? { connectedAt: r.connectedAt } : {}),
      ...(typeof r.lastEventAt === 'string' ? { lastEventAt: r.lastEventAt } : {}),
      clones: r.clones && typeof r.clones === 'object' ? r.clones : {},
      projects: r.projects && typeof r.projects === 'object' ? r.projects : {},
    };
  } catch {
    return empty();
  }
}

/** Written by the runner service (mode 600, atomic). Every write failure is ignored: readiness is advisory. */
export class ReadinessLog {
  private state: Readiness = empty();

  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** A new connection starts a new log: what was prepared before is reported again by the server's commands. */
  connected(): void {
    const at = this.now().toISOString();
    this.state = { connectedAt: at, lastEventAt: at, clones: {}, projects: {} };
    this.save();
  }

  cloneStart(remote: string, name: string): void {
    this.setClone(remote, { name, state: 'cloning' });
  }

  cloneEnd(
    remote: string,
    name: string,
    r: Pick<RepoCloneResult, 'ok' | 'state' | 'detail' | 'error'>,
  ): void {
    const ok = r.ok && (r.state === 'cloned' || r.state === 'created');
    this.setClone(remote, {
      name,
      state: ok ? 'cloned' : 'failed',
      ...(ok ? (r.detail ? { detail: cut(r.detail) } : {}) : { detail: cut(r.error ?? r.detail ?? r.state) }),
    });
  }

  ensureStart(projectId: string, repos: string[]): void {
    this.setProject(projectId, { repos, state: 'preparing' });
  }

  ensureEnd(
    projectId: string,
    repos: string[],
    report: Pick<EnvironmentReport, 'state' | 'summary' | 'tools'>,
  ): void {
    const fix = report.tools?.find((t) => t.fix)?.fix;
    this.setProject(projectId, {
      repos,
      state: report.state,
      summary: cut(report.summary),
      ...(fix ? { fix: cut(fix) } : {}),
    });
  }

  ensureFailed(projectId: string, repos: string[], error: string): void {
    this.setProject(projectId, { repos, state: 'failed', summary: cut(error) });
  }

  ensureHeld(
    projectId: string,
    repos: string[],
    summary: string,
    beyond: string[] = [],
    heldId?: string,
  ): void {
    this.setProject(projectId, {
      repos,
      state: 'held',
      summary: cut(summary),
      ...(beyond.length ? { beyond: beyond.slice(0, 10).map((b) => b.slice(0, 300)) } : {}),
      ...(heldId ? { heldId } : {}),
    });
  }

  snapshot(): Readiness {
    return structuredClone(this.state);
  }

  private setClone(remote: string, e: Omit<CloneEntry, 'at'>): void {
    const at = this.now().toISOString();
    this.state.clones = capped({ ...this.state.clones, [remote]: { ...e, at } }, MAX_CLONES);
    this.state.lastEventAt = at;
    this.save();
  }

  private setProject(projectId: string, e: Omit<ProjectEntry, 'at'>): void {
    const at = this.now().toISOString();
    const repos = e.repos.slice(0, 20).map((r) => r.slice(0, 200));
    this.state.projects = capped({ ...this.state.projects, [projectId]: { ...e, repos, at } }, MAX_PROJECTS);
    this.state.lastEventAt = at;
    this.save();
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, `${JSON.stringify(this.state)}\n`, 0o600);
    } catch {
      // advisory
    }
  }
}

// ------------------------------------------------------------------------------------------------ settle and print

export interface SettleOptions {
  /** Nothing new for this long (default 30 s). */
  quietForMs: number;
  /** At least this long since the connection, for queued commands to arrive (default 60 s). */
  minSinceConnectMs: number;
}

export const SETTLE_DEFAULTS: SettleOptions = { quietForMs: 30_000, minSinceConnectMs: 60_000 };

/** True when the projects have settled: connected, nothing busy, quiet for a while, and not just after connecting. */
export function settle(
  connected: boolean,
  r: Readiness,
  nowMs: number,
  opts: SettleOptions = SETTLE_DEFAULTS,
): boolean {
  if (!connected || !r.connectedAt) return false;
  const since = Date.parse(r.connectedAt);
  if (!Number.isFinite(since) || nowMs - since < opts.minSinceConnectMs) return false;
  if (Object.values(r.clones).some((c) => c.state === 'cloning')) return false;
  if (Object.values(r.projects).some((p) => p.state === 'preparing')) return false;
  const last = Date.parse(r.lastEventAt ?? r.connectedAt);
  return !Number.isFinite(last) || nowMs - last >= opts.quietForMs;
}

export type ReadyTag = 'ok' | 'wait' | 'held' | 'FAIL';
export interface ReadyLine {
  tag: ReadyTag;
  text: string;
}

const names = (p: ProjectEntry): string => (p.repos.length ? p.repos.join(', ') : 'without repositories');

/** The doctor-style lines for the log as it is now. */
export function readinessLines(connected: boolean, r: Readiness, approvalsUrl?: string): ReadyLine[] {
  const out: ReadyLine[] = [];
  if (!connected)
    out.push({
      tag: 'FAIL',
      text: `Guildwise app: not connected to the server. Fix: check the network, then run ${cliHint('doctor')}`,
    });
  for (const c of Object.values(r.clones)) {
    if (c.state === 'failed')
      out.push({
        tag: 'FAIL',
        text: `repository ${c.name}: could not clone: ${c.detail ?? 'unknown error'}. Fix: see the Repositories tab of the project, then press Try again`,
      });
    else if (c.state === 'cloning') out.push({ tag: 'wait', text: `repository ${c.name}: still cloning` });
  }
  const where = approvalsUrl ? ` (${approvalsUrl})` : '';
  for (const p of Object.values(r.projects)) {
    const n = names(p);
    if (p.state === 'ready') out.push({ tag: 'ok', text: `project ${n}: ${p.summary ?? 'Ready'}` });
    else if (p.state === 'preparing')
      out.push({ tag: 'wait', text: `project ${n}: still preparing${p.summary ? ` (${p.summary})` : ''}` });
    else if (p.state === 'held')
      out.push({
        tag: 'held',
        text: `project ${n}: ${p.summary ?? 'a step'} waits for your yes on Approvals on this computer${where}${p.beyond?.length ? `: ${p.beyond.join('; ')}` : ''}`,
      });
    else
      out.push({
        tag: 'FAIL',
        text: `project ${n}: ${p.summary ?? p.state}${p.fix ? `. Fix: ${p.fix}` : ''}`,
      });
  }
  if (connected && Object.keys(r.projects).length === 0 && !out.some((l) => l.tag !== 'ok'))
    out.push({
      tag: 'ok',
      text: 'projects: none for this computer yet (add a repository to a project; this computer prepares it by itself)',
    });
  return out;
}

/** 0: ready or no projects; 1: something failed or waits for a yes; 4: still preparing when the wait ran out. */
export function readyExitCode(lines: ReadyLine[]): 0 | 1 | 4 {
  if (lines.some((l) => l.tag === 'FAIL' || l.tag === 'held')) return 1;
  if (lines.some((l) => l.tag === 'wait')) return 4;
  return 0;
}

export const formatLine = (l: ReadyLine): string => `${l.tag.padEnd(4)}  ${l.text}`;

export interface WaitDeps {
  /** Whether the runner process is alive and connected now. */
  connected: () => boolean;
  read: () => Readiness;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  print: (line: string) => void;
  approvalsUrl?: () => string | undefined;
}

/**
 * `guildwise-runner ready [--wait <s>]`: polls every 3 s until the projects settled or the wait ran out, then prints
 * the lines and returns the exit code. Without a wait it prints the state as it is now.
 */
export async function waitReady(
  deps: WaitDeps,
  opts: { waitMs: number; pollMs?: number; settle?: SettleOptions },
): Promise<0 | 1 | 4> {
  const end = deps.now() + opts.waitMs;
  const poll = opts.pollMs ?? 3_000;
  let connected = deps.connected();
  let r = deps.read();
  while (opts.waitMs > 0 && !settle(connected, r, deps.now(), opts.settle) && deps.now() < end) {
    await deps.sleep(poll);
    connected = deps.connected();
    r = deps.read();
  }
  const settled = settle(connected, r, deps.now(), opts.settle);
  let lines = readinessLines(connected, r, deps.approvalsUrl?.());
  // the wait ran out before the first minute or the quiet time: nothing failed yet, so it is still preparing
  if (!settled && opts.waitMs > 0 && connected && !lines.some((l) => l.tag !== 'ok'))
    lines = [
      ...lines.filter((l) => !l.text.startsWith('projects: none')),
      { tag: 'wait', text: 'projects: still arriving from the server' },
    ];
  for (const l of lines) deps.print(formatLine(l));
  return readyExitCode(lines);
}
