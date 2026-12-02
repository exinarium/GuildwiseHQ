/**
 * What can be missing for DevOps work on a workstation, and where the owner fixes it. One list for the runner, the
 * server and the web, so the same thing is named the same way everywhere. A fix place is never an action that grants
 * anything by itself: only the owner's own step does.
 */
export const DEVOPS_MISSING = [
  'grant',
  'box',
  'allowInstall',
  'allowDocker',
  'allowedPaths',
  'ceiling_folder',
  'ceiling_docker',
] as const;
export type DevopsMissing = (typeof DEVOPS_MISSING)[number];

/** Where the owner fixes it. */
export type DevopsFixPlace = 'terminal' | 'workstations_page' | 'approvals_page';

export const DEVOPS_FIX_PLACE: Readonly<Record<DevopsMissing, DevopsFixPlace>> = {
  grant: 'terminal',
  box: 'terminal',
  allowInstall: 'workstations_page',
  allowDocker: 'workstations_page',
  allowedPaths: 'workstations_page',
  ceiling_folder: 'approvals_page',
  ceiling_docker: 'approvals_page',
};
