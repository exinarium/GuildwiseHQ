import {
  asDevopsRequestKind,
  type DevOpsRequestKind,
  type DevOpsRuntimeRefusal,
  type DevopsWork,
} from '@aom/shared';
import type { Row } from '../db/sql.ts';

/**
 * The runner refused a DevOps shift because its DevOps runtime cannot do that work (GWP-562). Only these prefixes count,
 * never a substring: any other rejection keeps its own handling (requeue, park).
 */
const RUNTIME_REFUSAL_PREFIX = /^(?:Shift could not start:\s*)?(?:runtime|codex)_role_refused:\s*/i;

/** The runner's reason for a runtime refusal of a DevOps shift (`shift.rejected`), or null for any other rejection. */
export function runtimeRefusalOf(msg: {
  reason: string;
  detail?: string;
  refusedLocally?: boolean;
}): string | null {
  if (msg.refusedLocally || msg.reason !== 'internal') return null;
  const detail = (msg.detail ?? '').trim();
  if (!RUNTIME_REFUSAL_PREFIX.test(detail)) return null;
  return (
    detail.replace(RUNTIME_REFUSAL_PREFIX, '').trim().slice(0, 2000) ||
    'the DevOps runtime cannot do this work'
  );
}

/** What each kind of request asks for, in plain words, for the refusal text. */
const WORK_OF: Record<DevOpsRequestKind, string> = {
  run: 'setting up a run',
  recipe: 'a run recipe',
  run_scan: 'a read-only scan',
  deploy_scan: 'a read-only scan',
  bootstrap: 'looking at a failed Start the project step',
};

/** The work each kind of request asks for, as the runtime rule names it (a bootstrap request may repair the computer). */
const WORK_KIND: Record<DevOpsRequestKind, DevopsWork> = {
  run: 'box',
  recipe: 'box',
  run_scan: 'scan',
  deploy_scan: 'scan',
  bootstrap: 'box',
};

const kindOf = (req: Row): DevOpsRequestKind | undefined =>
  asDevopsRequestKind(((req.context ?? {}) as { requestKind?: unknown }).requestKind);

/** What the request asks for, in plain words, for the refusal text. */
export function refusedWorkOf(req: Row): string {
  if (req.hygiene) return 'a repository hygiene run';
  const kind = kindOf(req);
  if (kind) return WORK_OF[kind];
  if (req.origin === 'conflict') return 'a merge conflict resolution';
  return 'this DevOps request';
}

/** The one text every audience gets: the request thread, the card thread, the result summary and the CEO's wake. */
export function runtimeRefusalText(r: DevOpsRuntimeRefusal): string {
  const why = r.why.replace(/[.\s]+$/, '');
  return (
    `DevOps on ${r.runtime} cannot do ${r.what}: ${why}. The request is closed and will not be offered again. ` +
    `Switch the computer's DevOps runtime, install a version of it the Guildwise app allows, or update the Guildwise app to a release that allows it, then press Retry on the request.`
  );
}

/** The work a refused request asks for, as the runtime rule names it: a read-only scan, else work in the safety box. */
export function refusedWorkKind(req: Row): DevopsWork {
  const kind = kindOf(req);
  return kind ? WORK_KIND[kind] : 'box';
}

/** The one line the request thread and the card thread get when a runtime change reopens a refused request. */
export function runtimeReopenText(from: string, to: string, what: string, attempt: number): string {
  return `Reopened: the DevOps engineer now runs on ${to} instead of ${from}, which can do ${what}. Attempt ${attempt}.`;
}
