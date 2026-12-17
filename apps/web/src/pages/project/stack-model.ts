import { FORGE_LABELS, type ForgeKind, parseRemote } from '@aom/shared';
import type { ChipTone } from './where-model.ts';
import { W } from './words.ts';

type StackToolReport = {
  tool: string;
  status: string;
  version?: string | undefined;
  detail?: string | undefined;
};

export interface StackEnv {
  workstationId: string;
  workstationName: string;
  state: 'preparing' | 'ready' | 'failed' | 'needs_access';
  summary: string | null;
  report: {
    stacks: Array<{ id: string; name: string; repo?: string | undefined }>;
    tools: StackToolReport[];
    summary: string;
  } | null;
}

export type BuiltWithVm =
  | { state: 'found'; title: string; chips: string[] }
  | { state: 'checking' }
  | { state: 'failed'; text: string }
  | { state: 'unknown' }
  | { state: 'no-code' };

export interface ToolRowVm {
  tool: string;
  version: string | null;
  chip: { label: string; tone: ChipTone };
  detail: string | null;
  /** "Decide": the Desk item that asks about this tool, when one waits. */
  decide: string | null;
}
export interface ToolsCardVm {
  id: string;
  title: string;
  rows: ToolRowVm[];
}

/** "Built with" (w-14): what DevOps found in the repositories, or the waiting, failed and unknown states. */
export function builtWithOf(i: { usesRepos: boolean; envs: StackEnv[] }): BuiltWithVm {
  if (!i.usesRepos) return { state: 'no-code' };
  const stacks = new Map<string, { name: string; repos: Set<string> }>();
  for (const e of i.envs)
    for (const s of e.report?.stacks ?? []) {
      const cur = stacks.get(s.id) ?? { name: s.name, repos: new Set<string>() };
      if (s.repo) cur.repos.add(s.repo);
      stacks.set(s.id, cur);
    }
  if (stacks.size > 0) {
    const all = [...stacks.values()];
    return {
      state: 'found',
      title: all.map((s) => s.name).join(' · '),
      chips: [...new Set(all.flatMap((s) => [...s.repos]))],
    };
  }
  if (i.envs.some((e) => e.state === 'preparing')) return { state: 'checking' };
  const bad = i.envs.find((e) => e.state === 'failed' || e.state === 'needs_access');
  if (bad) return { state: 'failed', text: bad.report?.summary ?? bad.summary ?? W.toolFailed };
  return { state: 'unknown' };
}

/** A tool request waiting on the Desk (B2's `useTools().waiting`). */
export interface WaitingTool {
  deskItemId: string;
  label: string;
}

/** "Node.js", "nodejs" and " NodeJS " match. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** The Desk item that asks about this tool, matched by label; null when none waits. */
function waitingFor(tool: string, waiting: WaitingTool[]): WaitingTool | null {
  const t = norm(tool);
  return waiting.find((w) => norm(w.label) === t) ?? null;
}

function toolRow(t: StackToolReport, waiting: WaitingTool[]): ToolRowVm {
  const base = { tool: t.tool, version: t.version ?? null, detail: null, decide: null };
  if (t.status === 'ok' || t.status === 'installed')
    return { ...base, chip: { label: 'Installed', tone: 'green' } };
  if (t.status === 'failed')
    return { ...base, chip: { label: W.toolFailed, tone: 'red' }, detail: t.detail ?? null };
  const w = waitingFor(t.tool, waiting);
  if (w)
    return { ...base, chip: { label: 'Waiting for you', tone: 'amber' }, decide: `/desk/${w.deskItemId}` };
  return { ...base, chip: { label: W.toolMissing, tone: 'amber' } };
}

/** "Tools on {computer}" (w-14): one card per computer that holds the project. */
export function toolCardsOf(envs: StackEnv[], waiting: WaitingTool[] = []): ToolsCardVm[] {
  return envs.map((e) => ({
    id: e.workstationId,
    title: `Tools on ${e.workstationName}`,
    rows: (e.report?.tools ?? []).filter((t) => t.status !== 'skipped').map((t) => toolRow(t, waiting)),
  }));
}

export interface CodeRepo {
  id: string;
  name: string;
  /** Set for a folder on one computer with no remote. */
  local?: { workstationName: string } | null | undefined;
  remoteUrl?: string | null | undefined;
  remoteUrlNormalized?: string | null | undefined;
  forge?: ForgeKind | null | undefined;
  accessMethod?: 'https' | 'ssh' | null | undefined;
  workingBranch?: string | null | undefined;
}

export interface CodeRowsVm {
  id: string;
  repository: string;
  access: string | null;
  commitsAs: string;
  mainBranch: string;
}

/**
 * "Code" (w-14), one block per repository, in the drawn order: Repository, Access, Commits as, Main branch. The
 * computer is the first clone of the repository the runner reported, else the first computer that holds the project.
 */
export function codeRowsOf(i: {
  repos: CodeRepo[];
  projectBranch: string | null | undefined;
  commitAs: string | null | undefined;
  clones: Array<{ repoId: string; workstationName: string }>;
  envs: Array<{ workstationName: string }>;
}): CodeRowsVm[] {
  return i.repos.map((r) => {
    const computer =
      i.clones.find((c) => c.repoId === r.id)?.workstationName ?? i.envs[0]?.workstationName ?? null;
    let access: string | null = null;
    if (!r.local) {
      if (r.accessMethod === 'ssh') access = W.accessSsh(computer);
      else {
        const parsed = r.remoteUrl ? parseRemote(r.remoteUrl, r.forge ?? null) : null;
        const host = parsed ? (parsed.kind === 'git' ? parsed.host : FORGE_LABELS[parsed.kind]) : null;
        if (host) access = W.access(host, computer);
      }
    }
    return {
      id: r.id,
      repository: r.local ? r.name : r.remoteUrlNormalized || r.name,
      access,
      commitsAs: i.commitAs?.trim() ? i.commitAs : W.notSet,
      mainBranch: r.workingBranch ?? i.projectBranch ?? W.notSet,
    };
  });
}
