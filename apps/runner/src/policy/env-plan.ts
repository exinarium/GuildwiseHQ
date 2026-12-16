import type { EnvEnsurePayload } from '@aom/shared';
import type { GateDecision } from './gate.ts';
import { actionHash, type HeldAction, type HeldRecord } from './held.ts';
import { groupSummary } from './held-groups.ts';

/** What the planning pass of an environment preparation found (`toolchain/ensure.ts planEnvironment`). */
export interface EnvPlanLike {
  actions: HeldAction[];
  ranWithout: string[];
  problems: string[];
}

export interface EnvPlanHold {
  decision: Extract<GateDecision, { action: 'hold' }>;
  /** Exactly what a yes approves (the beyond-profile steps only). */
  actions: HeldAction[];
  /** What runs (or ran) without a yes: clones, ready tools, downloads inside the profile. */
  ranWithout: string[];
}

const STANDARD_DEPS = 'a dependency install: not part of the Standard profile';
const STANDARD_DEPS_ACCEPTED = 'inside the Standard profile: this repository was accepted at setup';
const STANDARD_NO_CHECKSUM = 'not part of the Standard profile';

/**
 * Grouped approvals: the hold of an `env.ensure` built from its plan. `base` is the gate's hold (its kind, note and
 * commandHash stay; the commandHash never depends on the plan, the profile or the group). Only steps beyond what may run
 * without a yes are held actions:
 * - checksum-verified tool downloads are left out when `toolDownloadsOk` (the Standard profile or the download tick; they
 *   run, or ran, first) and listed under `ranWithout`;
 * - dependency installs are held, except under Standard for the repositories accepted at setup (`depsAllowed`);
 * - a path is held when `paths` names it (under Standard: only the ones outside the code folder; under Strict: all).
 */
export function envPlanHold(
  base: Extract<GateDecision, { action: 'hold' }>,
  payload: EnvEnsurePayload,
  plan: EnvPlanLike | null,
  opts: {
    standard: boolean;
    toolDownloadsOk: boolean;
    /** The paths to hold, with the label each is shown with. */
    paths: Array<{ path: string; line: string }>;
    /**
     * Under Standard: the repositories whose dependency installs were accepted at setup (A12.4, `depsAllowedFor`); their
     * steps run without a yes and are listed under `ranWithout`. Ignored under Strict.
     */
    depsAllowed?: (remoteUrlNormalized: string) => boolean;
    /** The checksum-verified downloads already ran (the tools-only part of the split). */
    ranFirst?: boolean;
    /** Why there is no plan (planning failed): the hold then carries no actions, and a yes installs nothing more. */
    planError?: string;
    /**
     * The tool manager decides every tool install (organization policy: one Desk item per tool where it asks): tool
     * installs are left out of this hold. Dependency installs and paths are held exactly as without it.
     */
    toolsByManager?: boolean;
  },
): EnvPlanHold {
  const actions: HeldAction[] = [];
  const ranWithout = [...(plan?.ranWithout ?? [])];
  const why = opts.standard ? 'inside the Standard profile' : 'allowed by the download tick';
  for (const a of plan?.actions ?? []) {
    if (a.kind === 'tool.install' && opts.toolsByManager) {
      ranWithout.push(`${a.label} (the tool manager installs it or asks on the Desk)`);
      continue;
    }
    if (a.kind === 'tool.install' && a.fields.checksum && opts.toolDownloadsOk) {
      ranWithout.push(`${a.label}${opts.ranFirst ? ', already ran' : ''} (${why})`);
      continue;
    }
    if (!opts.standard) actions.push(a);
    else if (a.kind === 'deps.install' && a.fields.repo && opts.depsAllowed?.(a.fields.repo) === true) {
      ranWithout.push(`${a.label} (${STANDARD_DEPS_ACCEPTED})`);
    } else if (a.kind === 'deps.install')
      actions.push({ ...a, label: `${a.label}, ${STANDARD_DEPS}`.slice(0, 300) });
    else if (a.kind === 'tool.install' && !a.fields.checksum)
      actions.push({ ...a, label: `${a.label}: ${STANDARD_NO_CHECKSUM}`.slice(0, 300) });
    else actions.push(a);
  }
  for (const p of opts.paths) {
    const fields = { path: p.path };
    actions.push({
      kind: 'path.write',
      label: (opts.standard ? p.line : `write to ${p.path}`).slice(0, 300),
      fields,
      hash: actionHash('path.write', fields),
    });
  }
  const pseudo = {
    id: '',
    kind: 'env.ensure',
    summary: 'check the environment (nothing to install)',
    replay: { type: 'command', body: { payload } },
    actions,
    ranWithout,
  } as unknown as HeldRecord;
  const summary = groupSummary([pseudo]);
  const lines = [summary, '', 'Waiting for your yes (exactly these; anything else or changed asks again):'];
  if (!actions.length) lines.push('  (nothing to install: a yes runs the check only)');
  actions.forEach((a, i) => {
    lines.push(`  ${i + 1}. ${a.label}`);
    for (const [k, v] of Object.entries(a.fields)) lines.push(`       ${k.padEnd(9)} ${v}`);
  });
  if (ranWithout.length) {
    lines.push('Runs without your yes:');
    for (const l of ranWithout) lines.push(`  - ${l}`);
  }
  if (plan?.problems.length) {
    lines.push('Not something a yes can fix:');
    for (const l of plan.problems) lines.push(`  - ${l}`);
  }
  if (opts.planError)
    lines.push(
      '',
      `WARNING: the plan could not be made (${opts.planError}); nothing is installed without a new yes`.slice(
        0,
        600,
      ),
    );
  lines.push('', base.detail);
  return {
    decision: { ...base, summary, detail: lines.join('\n').slice(0, 8000) },
    actions: actions.slice(0, 50),
    ranWithout: ranWithout.slice(0, 20),
  };
}
