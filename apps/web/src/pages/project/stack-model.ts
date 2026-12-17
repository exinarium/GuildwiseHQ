import type { ChipTone } from './where-model.ts';
import { W } from './words.ts';

export interface StackEnv {
  workstationId: string;
  workstationName: string;
  state: 'preparing' | 'ready' | 'failed' | 'needs_access';
  summary: string | null;
  report: {
    stacks: Array<{ id: string; name: string; repo?: string | undefined }>;
    tools: Array<{ tool: string; status: string; version?: string | undefined; detail?: string | undefined }>;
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

const toolChip = (status: string): ToolRowVm['chip'] =>
  status === 'ok' || status === 'installed'
    ? { label: 'Installed', tone: 'green' }
    : status === 'failed'
      ? { label: W.toolFailed, tone: 'red' }
      : { label: W.toolMissing, tone: 'amber' };

/** "Tools on {computer}" (w-14): one card per computer that holds the project. */
export function toolCardsOf(envs: StackEnv[]): ToolsCardVm[] {
  return envs.map((e) => ({
    id: e.workstationId,
    title: `Tools on ${e.workstationName}`,
    rows: (e.report?.tools ?? [])
      .filter((t) => t.status !== 'skipped')
      .map((t) => ({
        tool: t.tool,
        version: t.version ?? null,
        chip: toolChip(t.status),
        detail: t.status === 'failed' ? (t.detail ?? null) : null,
      })),
  }));
}
