import { RUNNER_COMMAND_HELP, RUNNER_COMMAND_PLACEHOLDER } from '../security/runner-command.ts';

/**
 * card 22: where each DevOps switch lives, named the same way in every handoff, Desk item and refusal (a new workstation
 * took five owner steps because the texts did not say where the missing one was).
 *
 * - `grant`: a one-time step at the workstation's terminal (`devops grant <organization>`), given as the full command.
 * - `paths`: the server switch on the Workstations page.
 * - `ceiling`: the limit on the workstation's own approvals page.
 */
export const SWITCH_PLACES = {
  paths:
    'Computers page > the computer > DevOps access > "Writable paths outside the private space of the agents"',
  ceiling:
    'Approvals on this computer > "The most DevOps may get" > "Extra folders a Desk click may give DevOps"',
} as const;

/**
 * The `grant` place: the one-time terminal step, with the exact command when the runner could build one, else the
 * placeholder form and how to find the command (never a bare program name that would not work).
 */
export function grantPlace(command: string | null | undefined, orgId: string): string {
  if (command) return `a one-time step in a terminal on the computer: \`${command}\``;
  return `a one-time step in a terminal on the computer: \`${RUNNER_COMMAND_PLACEHOLDER} devops grant ${orgId}\` (${RUNNER_COMMAND_HELP})`;
}

/** The sentence a write refusal (or an "already approved" answer) ends with: both places a folder write depends on. */
export const WRITE_PLACES_NOTE = `A folder outside the box needs two things: the folder in ${SWITCH_PLACES.paths} (the website), and room for it in ${SWITCH_PLACES.ceiling} (on the computer).`;
