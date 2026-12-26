import {
  type IdentifyRule,
  type InspectedStack,
  type InspectedTool,
  type RepoInspectResult,
  STARTERS,
  type Starter,
} from '@aom/shared';
import { detectStacks, identifyStarters } from './detect.ts';
import { checkTools, type EnsureDeps } from './ensure.ts';
import { STACKS } from './stacks.ts';
import type { RepoView } from './types.ts';

/** What `inspectRepository` finds: a `RepoInspectResult` without the repository name (the caller knows it). */
export type Inspection = Omit<RepoInspectResult, 'repoName'>;

const describeRule = (r: IdentifyRule): string =>
  r.kind === 'file'
    ? r.pattern
    : r.kind === 'contains'
      ? r.pattern
      : r.kind === 'dependency'
        ? r.manifest
        : '';

/** The catalogue starter a repository was made from, or null. Its runtime stack must also have been detected. */
function matchStarter(view: RepoView, detectedIds: ReadonlySet<string>): Starter | null {
  const matched = new Set<string>(identifyStarters(view));
  const hits = STARTERS.filter(
    (s) => matched.has(s.id) && s.identify.runtime !== null && detectedIds.has(s.identify.runtime),
  );
  // the most specific (most rules met) first; catalogue order breaks a tie
  return hits.reduce<Starter | null>(
    (best, s) => (!best || s.identify.allOf.length > best.identify.allOf.length ? s : best),
    null,
  );
}

/**
 * Reads a repository folder and says what it is built with, which tools that needs and whether each is on this
 * computer. Read-only: detection reads files, the tool check runs only the tools' own version checks. Nothing is
 * installed, written or pushed. Stack identification is the toolchain catalogue (`detectStacks`) and the stack catalogue
 * (`STARTERS`); this file holds no rule of its own.
 */
export async function inspectRepository(view: RepoView, deps: EnsureDeps): Promise<Inspection> {
  const detections = detectStacks(view);
  const stacks: InspectedStack[] = detections.map((d) => ({
    id: d.id,
    name: d.name,
    evidence: d.evidence.slice(0, 300),
    role: STACKS.find((s) => s.id === d.id)?.role ?? 'runtime',
  }));
  const recognised = stacks.some((s) => s.role === 'runtime');
  const starter = recognised ? matchStarter(view, new Set(detections.map((d) => d.id))) : null;
  const checked = await checkTools(detections, deps);
  const tools: InspectedTool[] = checked.map((t) => ({ ...t }));
  return {
    ok: true,
    stacks,
    starter: starter
      ? {
          id: starter.id,
          name: starter.name,
          evidence: starter.identify.allOf
            .map(describeRule)
            .filter(Boolean)
            .slice(0, 2)
            .join(', ')
            .slice(0, 300),
        }
      : null,
    recognised,
    tools,
  };
}
