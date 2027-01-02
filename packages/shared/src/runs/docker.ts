import { z } from 'zod';
import { type RunnerCommandFor, runnerCommandText } from '../security/runner-command.ts';
import type { RunPlan } from './plan.ts';

/**
 * Docker for a run environment: the project switch AND the workstation side. One place for the reasons and the words, so
 * the runner (refusal, line) and the web app (panel line) say the same thing.
 */

export const RUN_DOCKER_OFF = ['project', 'ceiling', 'docker_none', 'setup'] as const;
export const RunDockerOffSchema = z.enum(RUN_DOCKER_OFF);
export type RunDockerOff = z.infer<typeof RunDockerOffSchema>;

/** At most this many reasons in one report (room for reasons a newer runner adds). */
const RUN_DOCKER_OFF_MAX = 16;

/** A reason as reported: a known one, or one a newer runner added (kept as sent and shown with a generic line). */
export const RunDockerOffReportedSchema = z.union([RunDockerOffSchema, z.string().max(100)]);

/** Whether this environment's docker/compose steps may run (outside the sandbox), and if not, every switch that is off. */
export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffReportedSchema).max(RUN_DOCKER_OFF_MAX).default([]),
});
export type RunDockerAccess = z.infer<typeof RunDockerAccessSchema>;

/** The default: the placeholder form, for where the workstation's command is not known (the web shows the help apart). */
const unknownRunnerCommand: RunnerCommandFor = (sub) => runnerCommandText(null, sub).text;

/** Where each switch is changed, with that workstation's own runner command. */
export function runDockerPlaces(cmd: RunnerCommandFor = unknownRunnerCommand): Record<RunDockerOff, string> {
  return {
    project: 'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
    ceiling: `Approvals on this computer > "The most DevOps may get" > "Docker", or \`${cmd('setup --ceiling-docker on')}\``,
    docker_none: `\`${cmd('setup --docker <mode>')}\` on the computer`,
    setup: `finish \`${cmd('setup')}\` on the computer`,
  };
}

const WHAT: Record<RunDockerOff, string> = {
  project: 'the project switch "Branch code may use Docker" is off',
  ceiling: "the computer's Docker limit is off",
  docker_none: 'the computer has no Docker (Docker mode "none")',
  setup: 'the computer has not finished setup',
};

const isKnownOff = (k: string): k is RunDockerOff => (RUN_DOCKER_OFF as readonly string[]).includes(k);

/** One reason's words; a reason this version does not know gets a plain line with the reason as sent. */
function offText(k: string, cmd: RunnerCommandFor): string {
  if (isKnownOff(k)) return `${WHAT[k]} (change it in: ${runDockerPlaces(cmd)[k]})`;
  const name = k.trim() || 'unnamed';
  return `Docker is switched off ("${name}", a reason this version does not know yet)`;
}

/** "the project switch … is off (change it in: …); the workstation's Docker limit is off (change it in: …)". */
export function runDockerOffText(
  off: readonly string[],
  cmd: RunnerCommandFor = unknownRunnerCommand,
): string {
  return off.map((k) => offText(k, cmd)).join('; ');
}

/** The environment's Docker line; null when the runner did not say (older runner). */
export function runDockerLine(
  d: RunDockerAccess | null | undefined,
  cmd: RunnerCommandFor = unknownRunnerCommand,
): string | null {
  if (!d) return null;
  if (d.allowed) return 'Docker: allowed (docker/compose steps run outside the private space)';
  return `Docker: not allowed: ${d.off.length ? runDockerOffText(d.off, cmd) : 'reason unknown'}`;
}

/** Decides it: the project switch AND every local condition. Pure, so the combinations are unit-testable. */
export function runDockerAccess(
  projectOn: boolean,
  localOff: readonly RunDockerOff[],
): { allowed: boolean; off: RunDockerOff[] } {
  const off: RunDockerOff[] = [
    ...(projectOn ? [] : (['project'] as const)),
    ...localOff.filter((k) => k !== 'project'),
  ];
  return { allowed: off.length === 0, off };
}

/** A step or service of a run's plan that uses Docker, by its plain name. */
export const RunDockerPartSchema = z.object({
  kind: z.enum(['step', 'service']),
  name: z.string().min(1).max(120),
});
export type RunDockerPart = z.infer<typeof RunDockerPartSchema>;

/** At most this many Docker parts are kept for one environment. */
export const RUN_DOCKER_PARTS_MAX = 40;

const DOCKER_CMDS = new Set(['docker', 'docker-compose', 'podman', 'podman-compose']);
const commandBase = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Whether a command runs Docker (docker, docker compose, docker-compose, podman, podman-compose). */
export function isDockerCommand(cmd: readonly string[]): boolean {
  const b = commandBase(cmd[0] ?? '');
  return DOCKER_CMDS.has(b) || (b === 'docker' && cmd[1] === 'compose');
}

const partName = (label: string | undefined, name: string) => (label?.trim() || name).slice(0, 120);

/** The steps and services of a plan that use Docker, by their plain name (label, else name). */
export function planDockerParts(plan: Pick<RunPlan, 'setup' | 'services'>): RunDockerPart[] {
  const parts: RunDockerPart[] = [
    ...plan.setup
      .filter((st) => isDockerCommand(st.cmd))
      .map((st) => ({ kind: 'step' as const, name: partName(st.label, st.name) })),
    ...plan.services
      .filter((sv) => sv.docker || isDockerCommand(sv.cmd))
      .map((sv) => ({ kind: 'service' as const, name: partName(sv.label, sv.name) })),
  ];
  return parts.slice(0, RUN_DOCKER_PARTS_MAX);
}

/** The run panel's Docker line: plain words, at most one thing to do. */
export type RunDockerNotice = {
  tone: 'muted' | 'warning';
  /** Plain words; never a command and never a placeholder. */
  text: string;
  /** The one thing to do: change the project switch, or the computer's Docker setup. */
  action: { kind: 'project' | 'computer'; label: string } | null;
};

const NOTICE_ORDER: readonly RunDockerOff[] = ['project', 'ceiling', 'docker_none', 'setup'];

function noticeReason(
  k: RunDockerOff | null,
  computer: string,
): { why: string; action: NonNullable<RunDockerNotice['action']> } {
  switch (k) {
    case 'project':
      return {
        why: 'Docker is off for this project',
        action: { kind: 'project', label: 'Turn on "Branch code may use Docker" in the project settings' },
      };
    case 'ceiling':
      return {
        why: `Docker is not allowed on ${computer}`,
        action: { kind: 'computer', label: `Allow Docker on ${computer}` },
      };
    case 'docker_none':
      return {
        why: `${computer} was set up without Docker`,
        action: { kind: 'computer', label: `Set up Docker on ${computer}` },
      };
    case 'setup':
      return {
        why: `${computer} has not finished setup`,
        action: { kind: 'computer', label: `Finish setting up ${computer}` },
      };
    default:
      return {
        why: `Docker is switched off on ${computer}`,
        action: { kind: 'computer', label: `Open ${computer}` },
      };
  }
}

const sameDockerPart = (a: RunDockerPart, b: RunDockerPart) =>
  a.kind === b.kind && a.name.toLowerCase() === b.name.toLowerCase();

/**
 * The run panel's Docker line, or null when Docker does not matter for this run: nothing of its plan uses Docker and
 * the runner refused nothing. Names the part that needs Docker and one thing to do.
 */
export function runDockerNotice(i: {
  docker: RunDockerAccess | null | undefined;
  use: readonly RunDockerPart[];
  refused: RunDockerPart | null | undefined;
  computer: string;
}): RunDockerNotice | null {
  const use = i.use.filter((p, n) => i.use.findIndex((q) => sameDockerPart(p, q)) === n);
  if (use.length === 0 && !i.refused) return null;
  const part = i.refused ?? (use[0] as RunDockerPart);
  const others = use.filter((p) => !sameDockerPart(p, part)).length;
  const named = `the ${part.kind} "${part.name}"${others > 0 ? ` and ${others} more` : ''}`;
  const computer = i.computer.trim() || 'the computer';
  if (i.docker?.allowed && !i.refused)
    return {
      tone: 'muted',
      text: `Docker: ${named} ${others > 0 ? 'run' : 'runs'} with Docker, outside the private space.`,
      action: null,
    };
  // The runner has not said whether Docker may run (not started yet, refused before the start, an older runner): name
  // the part, but do not give Docker as the cause of anything.
  if (!i.docker && !i.refused)
    return {
      tone: 'muted',
      text: `Docker: ${named} ${others > 0 ? 'use' : 'uses'} Docker.`,
      action: null,
    };
  const off = i.docker?.off ?? [];
  const known = NOTICE_ORDER.find((k) => off.includes(k)) ?? null;
  const { why, action } = noticeReason(known, computer);
  const need = others > 0 ? 'need' : 'needs';
  const lead = named.charAt(0).toUpperCase() + named.slice(1);
  return { tone: 'warning', text: `${lead} ${need} Docker, but ${why}.`, action };
}
