import type { RecipeFilesStatusDto } from '@aom/shared';
import type { EnvStatusDto } from '../../api/queries/environments.ts';

/**
 * The card of an environment of a recipe written by hand (no setup.json): what it shows and which of Dry run, Approve this
 * version and Deploy are on, with the reason in plain words when one is off. Pure: no React. The server stays the authority;
 * these rules only keep the buttons honest.
 */

export interface RecipeCardViewer {
  /** The organization Owner (approves). */
  canApprove: boolean;
  /** The project owner (with canApprove: may dry run a script written by hand). */
  canEdit: boolean;
  /** An Owner or Admin (may deploy). */
  canRelease: boolean;
}

export interface RecipeCardInput {
  env: { name: string; targets: string[]; triggers: string[] };
  status: EnvStatusDto | undefined;
  /** What the server observes in the vault now. */
  observedHash: string | null;
  approvedHash: string | null;
  /** Approval-blocking problems of the recipe (lint errors). */
  lintErrors: number;
  /** Environments the server still wants a successful dry run of (its rule; usually empty for a hand-written recipe). */
  dryRunMissing: string[];
  releasesOn: boolean;
  /** The production role of the environment's place ("live" opens the release sheet). */
  live: boolean;
  files: Pick<RecipeFilesStatusDto, 'status' | 'current' | 'result'> | null;
  filesLoading: boolean;
  viewer: RecipeCardViewer;
}

export type ApprovalState = 'not_approved' | 'approved' | 'approved_other';
export type TriedState = 'not_tried' | 'running' | 'succeeded' | 'failed' | 'refused' | 'older_version';

export interface ActionInfo {
  show: boolean;
  enabled: boolean;
  /** Why it is off (null when it is on). */
  reason: string | null;
}

export interface RecipeCardInfo {
  /** The hash an approval binds to: the files read when they are the observed version, else the observed hash. */
  versionHash: string | null;
  /** The files read are the version the server observes (Approve may bind to them). */
  filesCurrent: boolean;
  approval: { state: ApprovalState; text: string };
  tried: { state: TriedState; text: string; required: boolean };
  dryRun: ActionInfo;
  approve: ActionInfo;
  deploy: ActionInfo & { mode: 'direct' | 'release_sheet' };
}

export const short = (h: string | null | undefined): string => (h ? h.slice(0, 7) : '');

const RUNNING = ['requested', 'queued', 'running'];

function triedOf(i: RecipeCardInput): RecipeCardInfo['tried'] {
  const required = !!i.status?.dryRunRequired || i.dryRunMissing.includes(i.env.name);
  const runs = i.status?.dryRuns ?? [];
  const cur = runs.filter((r) => r.current);
  const newest = cur[0];
  const opt = required ? '' : ' (optional)';
  if (!newest) {
    if (runs.length)
      return { state: 'older_version', text: `Tried an older version only. Not tried yet${opt}.`, required };
    return { state: 'not_tried', text: `Not tried yet${opt}.`, required };
  }
  if (RUNNING.includes(newest.status)) return { state: 'running', text: 'Dry run is running…', required };
  if (cur.every((r) => r.status === 'succeeded'))
    return { state: 'succeeded', text: 'Dry run of this version succeeded.', required };
  if (cur.some((r) => r.status === 'refused'))
    return {
      state: 'refused',
      text: `Dry run was refused${newest.summary ? `: ${newest.summary}` : '.'}`,
      required,
    };
  return { state: 'failed', text: `Dry run failed${newest.summary ? `: ${newest.summary}` : '.'}`, required };
}

function approvalOf(i: RecipeCardInput): RecipeCardInfo['approval'] {
  const st = i.status?.approvalState;
  if (st === 'approved' || (i.approvedHash && i.approvedHash === i.observedHash))
    return {
      state: 'approved',
      text: `Approved: this version (${short(i.approvedHash ?? i.observedHash)}).`,
    };
  if (i.approvedHash && i.approvedHash !== i.observedHash)
    return {
      state: 'approved_other',
      text: `Approved version ${short(i.approvedHash)} differs from this version ${short(i.observedHash)}: needs your approval.`,
    };
  return { state: 'not_approved', text: 'Not approved yet.' };
}

export function recipeCardInfo(i: RecipeCardInput): RecipeCardInfo {
  const filesOk = i.files?.status === 'done' && i.files.result?.ok === true ? i.files.result : null;
  const filesCurrent = !!filesOk && !!i.files?.current && filesOk.hash === i.observedHash;
  const versionHash = filesCurrent && filesOk ? filesOk.hash : i.observedHash;
  const approval = approvalOf(i);
  const tried = triedOf(i);
  const updating = i.status?.health === 'updating';
  const v = i.viewer;

  const approveReason = !v.canApprove
    ? 'Only the Owner can approve this version.'
    : !i.observedHash
      ? 'There is no recipe to approve.'
      : approval.state === 'approved'
        ? 'This version is approved.'
        : i.lintErrors > 0
          ? 'Fix the problems listed above first.'
          : i.dryRunMissing.length > 0
            ? `Dry run ${i.dryRunMissing.join(', ')} first (this project used the setup screen before).`
            : i.filesLoading
              ? 'Loading the files: approval binds to what you read.'
              : !filesOk
                ? 'Load the files first: approval binds to what you read.'
                : !filesCurrent
                  ? 'A newer version is in the vault: review it first.'
                  : null;

  const dryRunReason = !(v.canApprove && v.canEdit)
    ? 'Only the Owner can dry run a script written by hand.'
    : !i.observedHash
      ? 'There is no recipe to try.'
      : tried.state === 'running' || updating
        ? 'A run is going on now.'
        : null;

  const deployReason =
    approval.state !== 'approved'
      ? 'Approve this version first.'
      : !i.releasesOn
        ? 'Releases are paused: turn them on at the top of the page.'
        : updating
          ? 'An update is running.'
          : null;

  return {
    versionHash,
    filesCurrent,
    approval,
    tried,
    dryRun: { show: true, enabled: dryRunReason === null, reason: dryRunReason },
    approve: {
      show: approval.state !== 'approved',
      enabled: approveReason === null,
      reason: approveReason,
    },
    deploy: {
      show: v.canRelease,
      enabled: deployReason === null,
      reason: deployReason,
      mode: i.live ? 'release_sheet' : 'direct',
    },
  };
}

/** Why a file is not shown, in plain words. */
export const omittedText = (o: 'secret' | 'binary' | 'too_big' | 'total_limit'): string =>
  o === 'secret'
    ? 'Not shown: it looks like it holds a secret.'
    : o === 'binary'
      ? 'Not shown: a binary file.'
      : o === 'too_big'
        ? 'Not shown: too big to show here.'
        : 'Not shown: the other files already fill the page.';
