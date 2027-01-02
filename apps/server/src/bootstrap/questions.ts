import {
  BOOTSTRAP_WORDS,
  type BootstrapSpec,
  type DeskItemDto,
  type SetupNeedLine,
  STARTERS,
  toolName,
} from '@aom/shared';
import type { Queryable, Row } from '../db/sql.ts';
import { rows } from '../db/sql.ts';
import { getDeskDto } from '../queries/desk.ts';
import type { RunnerRegistry } from '../runner-gateway/registry.ts';
import type { StepRow } from './engine.ts';
import { SETUP_QUESTION_SQL } from './question-sql.ts';

export {
  SETUP_PAGE_OPEN_TTL_MS,
  SETUP_QUESTION_SQL,
  setupJobOfItems,
  setupPageOpenSql,
} from './question-sql.ts';

/**
 * The open Desk items the setup job waits on, as `viewerId` sees them on the Desk (the same item, the same `canAnswer`,
 * the same hold). Items the viewer may not see are left out; the step then keeps its "Open Desk" line.
 */
export async function setupQuestionsOf(
  db: Queryable,
  jobId: string,
  viewerId: string,
  runners?: RunnerRegistry,
): Promise<DeskItemDto[]> {
  const ids = await rows<{ id: string }>(
    db,
    `SELECT d.id FROM desk_items d JOIN bootstrap_jobs j ON j.id = $1
      WHERE ${SETUP_QUESTION_SQL('j')} ORDER BY d.created_at, d.id LIMIT 20`,
    [jobId],
  );
  const out: DeskItemDto[] = [];
  for (const r of ids) {
    const dto = await getDeskDto(db, viewerId, r.id, runners);
    if (dto) out.push({ ...dto, setupJobId: jobId });
  }
  return out;
}

/** Tool questions of the job's project on its computer since the job started, newest first (open and answered). */
export async function jobToolItems(db: Queryable, job: Row): Promise<Row[]> {
  return rows(
    db,
    `SELECT id, status, answer_option, answered_at, data FROM desk_items
      WHERE kind='tool' AND project_id=$1 AND data->>'workstationId' = $2 AND created_at >= $3
      ORDER BY created_at DESC`,
    [job.project_id, job.workstation_id, job.created_at],
  );
}

/** Whether the computer held a step of the job's project since the job started (the environment was asked). */
async function environmentAsked(db: Queryable, job: Row): Promise<boolean> {
  const r = await rows(
    db,
    `SELECT 1 FROM workstation_holds WHERE workstation_id=$1 AND project_id=$2 AND held_at >= $3 LIMIT 1`,
    [job.workstation_id, job.project_id, job.created_at],
  );
  return r.length > 0;
}

const starterName = (spec: BootstrapSpec): string =>
  STARTERS.find((s) => s.id === spec.starter.id)?.name ?? spec.builtWith.name;

/**
 * "Before we start": one line per tool of the plan and one for preparing the environment, each with its state and, once
 * it exists, the Desk item that asks it. Nothing is asked here: the lines follow the questions the setup raises anyway.
 */
export async function upFrontLines(
  db: Queryable,
  job: Row,
  spec: BootstrapSpec,
  steps: readonly StepRow[],
  questions: readonly DeskItemDto[],
  computer: string,
  projectName: string,
  toolRequired: boolean,
): Promise<SetupNeedLine[]> {
  const tools = steps.find((s) => s.key === 'tools');
  const copy = steps.find((s) => s.key === 'testcopy');
  const lines: SetupNeedLine[] = [];
  const toolsApply = !!tools && !tools.facts.notApplicable;
  if (toolsApply && spec.tools.length) {
    const items = await jobToolItems(db, job);
    for (const t of spec.tools) {
      const label = toolName(spec, t.id);
      const item = items.find((i) => (i.data as { toolId?: unknown } | null)?.toolId === t.id);
      const open = item?.status === 'open';
      const toolsSettled = tools.state === 'done' || tools.state === 'skipped';
      const state: SetupNeedLine['state'] = item
        ? open
          ? 'question'
          : item.answer_option === 'approved'
            ? 'approved'
            : 'refused'
        : toolsSettled
          ? 'not_needed'
          : 'asking';
      const version = (item?.data as { toolVersion?: unknown } | null)?.toolVersion;
      lines.push({
        key: `tool:${t.id}`,
        family: 'tool',
        label: `${label}${typeof version === 'string' && version ? ` ${version}` : ''}`,
        why: BOOTSTRAP_WORDS.whyTool(starterName(spec), label),
        computer,
        state,
        ...(open && item ? { deskItemId: item.id as string } : {}),
        ...(state === 'refused'
          ? {
              refusedText: toolRequired
                ? BOOTSTRAP_WORDS.refusedToolRequired(label, starterName(spec))
                : BOOTSTRAP_WORDS.refusedToolOptional(label),
            }
          : {}),
      });
    }
  }
  if (copy && !copy.facts.notApplicable) {
    const hold =
      copy.state === 'running' ? questions.find((q) => q.subkind === 'workstation_hold') : undefined;
    const declined = copy.state === 'skipped' && copy.facts.declined === true;
    const envRefused = declined && !(copy.facts.declinedToolIds ?? []).length;
    const state: SetupNeedLine['state'] = hold
      ? 'question'
      : envRefused
        ? 'refused'
        : copy.state === 'skipped'
          ? 'not_needed'
          : copy.envId || copy.state === 'done'
            ? (await environmentAsked(db, job))
              ? 'approved'
              : 'not_needed'
            : copy.state === 'running' && copy.envCheckId
              ? 'asking'
              : 'later';
    lines.push({
      key: 'environment',
      family: 'environment',
      label: BOOTSTRAP_WORDS.questionEnvironment(projectName, computer).replace(/\?$/, ''),
      why: BOOTSTRAP_WORDS.whyEnvironment,
      computer,
      state,
      ...(hold ? { deskItemId: hold.id } : {}),
      ...(state === 'later' ? { laterText: BOOTSTRAP_WORDS.laterEnvironment } : {}),
      ...(state === 'refused' ? { refusedText: BOOTSTRAP_WORDS.refusedEnvironment(computer) } : {}),
    });
  }
  return lines;
}
