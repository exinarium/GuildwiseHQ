import { createHash, randomUUID } from 'node:crypto';
import {
  isPlainMailbox,
  type JourneyDefinition,
  type JourneySendMessageStep,
  maskAddress,
} from '@aom/shared';
import { decryptFor } from '../auth/secrets.ts';
import { ev, Refused } from '../commands/journey-runtime.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { resolveJourneyApprover } from './approvers.ts';
import { deskQuestion } from './desk.ts';

/** Purpose of the run's contact (the instance id is the associated data: a copy on another run does not open). */
export const JOURNEY_CONTACT_PURPOSE = 'journey-contact';

/** The decrypted contact of a run: the form it came from, the address (or null) and the picked answers. */
export interface JourneyContact {
  formId: string;
  email: string | null;
  answers: Record<string, string>;
}

/** `<instance>:<step>:<visit>`: one message per step visit, whatever retries, restarts or clicks happen. */
export const messageIdemKey = (instanceId: string, stepId: string, visit: number): string =>
  `${instanceId}:${stepId}:${visit}`;

/** The contact of a run, or null when it has none or it does not open (another run's copy, a changed key). */
export async function readJourneyContact(
  ctx: Ctx,
  db: Tx,
  instanceId: string,
): Promise<JourneyContact | null> {
  const row = await one(db, 'SELECT data_enc FROM journey_run_contacts WHERE instance_id=$1', [instanceId]);
  if (!row) return null;
  try {
    const v = JSON.parse(
      await decryptFor(ctx, JOURNEY_CONTACT_PURPOSE, instanceId, row.data_enc),
    ) as JourneyContact;
    return {
      formId: v.formId,
      email: isPlainMailbox(v.email) ? v.email.trim() : null,
      answers: v.answers ?? {},
    };
  } catch {
    return null;
  }
}

/** The step's address from the run's contact, or why there is none. */
export function recipientOf(
  step: JourneySendMessageStep,
  contact: JourneyContact | null,
): { ok: true; to: string } | { ok: false; reason: 'no_address' | 'missing_answer' } {
  if (!contact || !contact.email || !step.formId || contact.formId !== step.formId)
    return { ok: false, reason: 'no_address' };
  for (const f of step.fields) if (!(f in contact.answers)) return { ok: false, reason: 'missing_answer' };
  return { ok: true, to: contact.email };
}

/** Preconditions a person can fix (the step is refused and tried again after the notice is acknowledged). */
export async function checkMailReady(ctx: Ctx, db: Tx, orgId: string): Promise<void> {
  if (!ctx.config.journeyMail.ready)
    throw new Refused(
      'mail_not_configured',
      'Ask the administrator to set AOM_SMTP_URL and AOM_MAIL_FROM on the server.',
    );
  const org = await one(
    db,
    'SELECT reply_address, reply_address_verified_at FROM organizations WHERE id=$1',
    [orgId],
  );
  if (!org?.reply_address || !org.reply_address_verified_at)
    throw new Refused('no_reply_address', 'Set and confirm the reply address in Organization > General.');
}

/**
 * Executor for a `send_message` step: one message row per visit. Review mode asks a person on the Desk (ids only in
 * the item); automatic mode queues it for the sender. No address or a missing answer fails the message at once.
 */
export async function enterSendMessageStep(
  ctx: Ctx,
  tx: Tx,
  inst: Row,
  def: JourneyDefinition,
  run: Row,
): Promise<AppendInput[]> {
  const step = def.steps.find((s) => s.id === run.step_id) as JourneySendMessageStep;
  const idemKey = messageIdemKey(inst.id, step.id, run.visit);
  if (await one(tx, 'SELECT 1 AS x FROM journey_messages WHERE idem_key=$1', [idemKey])) return [];
  await checkMailReady(ctx, tx, inst.org_id);
  const messageId = randomUUID();
  const base = {
    messageId,
    instanceId: inst.id,
    journeyId: inst.journey_id,
    visit: run.visit,
    stepId: step.id,
    mode: step.mode,
    idemKey,
  };
  const to = recipientOf(step, await readJourneyContact(ctx, tx, inst.id));
  if (!to.ok)
    return [
      ev(inst, {
        type: 'JourneyMessageCreated',
        payload: { ...base, status: 'failed', failReason: to.reason },
      }),
    ];
  const maskedTo = maskAddress(to.to);
  if (step.mode === 'automatic')
    return [ev(inst, { type: 'JourneyMessageCreated', payload: { ...base, status: 'queued', maskedTo } })];
  const reviewer = await resolveJourneyApprover(tx, inst, step.reviewer ?? { kind: 'project_owner' });
  const deskItemId = randomUUID();
  return [
    ev(inst, { type: 'JourneyMessageCreated', payload: { ...base, status: 'review', maskedTo, deskItemId } }),
    deskQuestion(inst, {
      deskItemId,
      subkind: 'journeyMessageReview',
      doing: `A journey reached the step "${step.label}".`,
      question: `A message from step "${step.label}" waits for you to read and send it.`,
      options: [],
      addresseeUserId: reviewer.userIds[0] as string,
      data: { messageId, instanceId: inst.id, stepId: step.id },
    }),
  ];
}

/** A deterministic Message-ID from the idempotency key: a relay-level duplicate is one message to the mail program. */
export const messageIdFor = (idemKey: string, domain: string): string =>
  `<jm.${createHash('sha256').update(idemKey).digest('hex').slice(0, 32)}@${domain}>`;
