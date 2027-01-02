/**
 * The DevOps-facing words of the two maintenance actions run by the runner (the review benchmark with the main sign-in and
 * the tool-folder restore). The owner-facing words stay in `policy/maintenance.ts` (`MAINTENANCE_WORDS`).
 */
export const MAINTENANCE_DEVOPS_WORDS = {
  heading: 'Maintenance permission on this computer',
  intro: (org: string) =>
    `The owner lets you run the review benchmark with this computer's main sign-in and put back a tool folder a DevOps run changed, for ${org} only. Every action is written to the DevOps log.`,
  benchmark:
    '`aom maintenance benchmark --model <id> [--samples 1 --cases edge-01]`: the runner runs the benchmark on a commit of the working branch and tells you the output folder. Only merged code runs here: a fix on a card branch is merged first. You never see the sign-in. `aom maintenance benchmark-status <run id> [--wait <minutes>]` shows how it goes.',
  restore:
    '`aom maintenance restore-points` and `aom maintenance restore --folder <path>`: only folders with a state recorded before a DevOps run. Nothing is downloaded or installed.',
  notOnBranch:
    'This commit is not on the working branch. The benchmark runs only merged code under the maintenance permission; merge the fix first, or ask the owner to run it in their own session.',
  noPoint: 'This folder has no state the runner recorded before a DevOps change, so it cannot be put back.',
  overCap: (cap: string) =>
    `This folder was larger than the ${cap} the runner copies before a DevOps change, so no copy was kept and it cannot be put back.`,
  busy: (id: string) => `A review benchmark is already running: ${id}.`,
  stoppedOff: 'stopped: the maintenance permission was switched off',
  stoppedRestart: 'stopped: the runner restarted',
  startNote: (o: { repo: string; commit: string; out: string; plan: string }) =>
    `Review benchmark started under the maintenance permission: ${o.repo} at ${o.commit.slice(0, 12)}. ${o.plan} Output folder: ${o.out}. Only merged code of the working branch runs here.`,
  noWorkingBranch:
    'The working branch of this repository did not come with the request, so the runner cannot tell merged code from a card branch. Ask again from the card after the server is updated, or ask the owner to run it in their own session.',
  endNote: (o: { result: string; out: string; withheld: number; flagged: number; copiedTo: string | null }) =>
    `Review benchmark ended under the maintenance permission: ${o.result}. Output folder: ${o.out}.${
      o.copiedTo
        ? ` A copy of the output (report, result, run log, samples, staged files) is in your request folder: ${o.copiedTo}.`
        : ' The output stays in the runner data folder only; no copy was made in a request folder.'
    }${o.withheld ? ` ${o.withheld} files were withheld because they held a sign-in secret.` : ''}${
      o.flagged
        ? ` ${o.flagged} files hold text shaped like a secret but no sign-in; they were kept and are listed in secret-scan.txt.`
        : ''
    }`,
} as const;

/** The DevOps note section, only for a shift whose organization has the permission on. */
export function maintenanceNoteSection(org: string): string {
  const w = MAINTENANCE_DEVOPS_WORDS;
  return [`# ${w.heading}`, '', w.intro(org), '', `- ${w.benchmark}`, `- ${w.restore}`].join('\n');
}

/** `2147483648` -> `2 GiB`. */
export function bytesText(n: number): string {
  const gib = n / 1024 ** 3;
  if (gib >= 1 && Number.isInteger(Math.round(gib * 10) / 10)) return `${Math.round(gib * 10) / 10} GiB`;
  const mib = n / 1024 ** 2;
  return mib >= 1 ? `${Math.round(mib)} MiB` : `${n} bytes`;
}
