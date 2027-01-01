import { createHash, randomUUID } from 'node:crypto';
import {
  cleanHeaderText,
  DESK_SUBKIND,
  isPlainMailbox,
  type JourneyDefinition,
  type JourneySendMessageStep,
  maskAddress,
  streamId,
} from '@aom/shared';
import { assertNotOperatorId } from '../auth/operator.ts';
import { orgRoleOf, type Who } from '../auth/org-context.ts';
import { decryptFor } from '../auth/secrets.ts';
import { projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { advanceIn, ev, loadDefinition, lockInstance, Refused } from '../commands/journey-runtime.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import {
  JourneyMessageRenderError,
  type RenderedJourneyMessage,
  renderJourneyMessage,
} from '../mail/journey-message.ts';
import type { MailMessage } from '../mail/mailer.ts';
import { senderOf } from '../mail/sender.ts';
import { mailDomain } from '../mail/threading.ts';
import { resolveJourneyApprover } from './approvers.ts';
import { deskQuestion, resolveDeskEvent } from './desk.ts';

/** Purpose of the run's contact (the instance id is the associated data: a copy on another run does not open). */
export const JOURNEY_CONTACT_PURPOSE = 'journey-contact';

/**
 * The decrypted contact of a run: the form it came from, the address of each e-mail field a step uses (by field id)
 * and the picked answers.
 */
export interface JourneyContact {
  formId: string;
  emails: Record<string, string>;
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
    ) as Partial<JourneyContact>;
    const emails: Record<string, string> = {};
    for (const [f, a] of Object.entries(v.emails ?? {})) if (isPlainMailbox(a)) emails[f] = a.trim();
    return { formId: String(v.formId), emails, answers: v.answers ?? {} };
  } catch {
    return null;
  }
}

/** The address of the step's own e-mail field from the run's contact, or why there is none. */
export function recipientOf(
  step: JourneySendMessageStep,
  contact: JourneyContact | null,
): { ok: true; to: string } | { ok: false; reason: 'no_address' | 'missing_answer' } {
  if (!contact || !step.formId || !step.emailField || contact.formId !== step.formId)
    return { ok: false, reason: 'no_address' };
  const to = Object.hasOwn(contact.emails, step.emailField) ? contact.emails[step.emailField] : undefined;
  if (!to) return { ok: false, reason: 'no_address' };
  for (const f of step.fields) if (!(f in contact.answers)) return { ok: false, reason: 'missing_answer' };
  return { ok: true, to };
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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A claim older than this was cut off by a restart: it may have gone out and is never sent again. */
export const STALE_SENDING_MS = 10 * 60_000;
/** Backoff of the tries a relay certainly did not take (connection, greeting, login, a 4xx to the envelope). */
export const MESSAGE_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
export const MESSAGE_MAX_TRIES = 4;

const windowStart = (now: Date, size: number): Date => new Date(Math.floor(now.getTime() / size) * size);

/** The message of a run with the things it is rendered from: the pinned step, the organization and the contact. */
export async function renderFor(
  ctx: Ctx,
  db: Tx,
  msg: Row,
): Promise<
  | { ok: true; r: RenderedJourneyMessage }
  | { ok: false; reason: 'no_address' | 'missing_answer' | 'no_reply_address' | 'mail_not_configured' }
> {
  const inst = (await one(db, 'SELECT * FROM journey_instances WHERE id=$1', [msg.instance_id])) as Row;
  const def = await loadDefinition(db, inst.journey_id, inst.journey_version);
  const step = def.steps.find((s) => s.id === msg.step_id) as JourneySendMessageStep | undefined;
  const org = await one(
    db,
    'SELECT name, reply_address, reply_address_verified_at FROM organizations WHERE id=$1',
    [inst.org_id],
  );
  const from = senderOf(ctx.config.mailFrom);
  if (!ctx.config.journeyMail.ready || !from) return { ok: false, reason: 'mail_not_configured' };
  if (!org?.reply_address || !org.reply_address_verified_at) return { ok: false, reason: 'no_reply_address' };
  if (!step) return { ok: false, reason: 'no_address' };
  const contact = await readJourneyContact(ctx, db, inst.id);
  const to = recipientOf(step, contact);
  if (!to.ok) return to;
  try {
    return {
      ok: true,
      r: renderJourneyMessage({
        step,
        orgName: org.name,
        orgId: inst.org_id,
        replyTo: org.reply_address,
        to: to.to,
        answers: contact?.answers ?? {},
        fromAddress: from.address,
        messageId: messageIdFor(msg.idem_key, mailDomain(ctx.config)),
      }),
    };
  } catch (err) {
    if (err instanceof JourneyMessageRenderError) return { ok: false, reason: err.reason };
    throw err;
  }
}

/** A notice on the Desk for the project of the run (limit reached, a send that may have gone out). */
function notice(
  inst: Row,
  subkind: 'journeyMessageLimit' | 'journeyMessageUnknown',
  title: string,
  body: string,
): AppendInput {
  const deskItemId = randomUUID();
  return {
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'DeskItemCreated',
      payload: {
        deskItemId,
        kind: 'alert',
        subkind: DESK_SUBKIND[subkind],
        title,
        body,
        options: [],
        blocking: false,
        pinned: false,
        projectId: inst.project_id,
        affectedCardIds: [],
        askedBy: { kind: 'system' },
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(inst.org_id, inst.project_id),
  };
}

type LimitName = 'run' | 'journey_hour' | 'org_day' | 'server_hour';
const LIMIT_TITLE: Record<LimitName, string> = {
  run: 'reached the message limit for one run',
  journey_hour: 'reached its hourly message limit',
  org_day: 'reached the daily message limit of the organization',
  server_hour: 'reached the hourly message limit of the server',
};

/** The first limit the message would go over, with its window; null when it may go now. Under the org lock. */
async function limitReached(
  ctx: Ctx,
  tx: Tx,
  msg: Row,
  now: Date,
): Promise<{ limit: LimitName; scope: string; from: Date; until: Date | null } | null> {
  const l = ctx.config.journeyMail;
  const count = async (sql: string, args: unknown[]): Promise<number> =>
    Number((await one(tx, sql, args))?.n ?? 0);
  if (
    (await count(
      'SELECT count(*) AS n FROM journey_messages WHERE instance_id=$1 AND claimed_at IS NOT NULL',
      [msg.instance_id],
    )) >= l.perRun
  )
    return { limit: 'run', scope: msg.instance_id, from: new Date(0), until: null };
  const hour = windowStart(now, HOUR);
  if (
    (await count('SELECT count(*) AS n FROM journey_messages WHERE journey_id=$1 AND claimed_at >= $2', [
      msg.journey_id,
      hour,
    ])) >= l.perJourneyHour
  )
    return {
      limit: 'journey_hour',
      scope: msg.journey_id,
      from: hour,
      until: new Date(hour.getTime() + HOUR),
    };
  const day = windowStart(now, DAY);
  if (
    (await count('SELECT count(*) AS n FROM journey_messages WHERE org_id=$1 AND claimed_at >= $2', [
      msg.org_id,
      day,
    ])) >= l.perOrgDay
  )
    return { limit: 'org_day', scope: msg.org_id, from: day, until: new Date(day.getTime() + DAY) };
  if (
    l.serverPerHour > 0 &&
    (await count('SELECT count(*) AS n FROM journey_messages WHERE claimed_at >= $1', [hour])) >=
      l.serverPerHour
  )
    return { limit: 'server_hour', scope: 'server', from: hour, until: new Date(hour.getTime() + HOUR) };
  return null;
}

/** Exactly one Desk notice per limit and window: the first hit claims the key, later hits raise nothing. */
async function limitNotice(
  tx: Tx,
  inst: Row,
  journeyName: string,
  hit: { limit: LimitName; scope: string; from: Date },
  now: Date,
): Promise<AppendInput[]> {
  const key = `journey-mail-limit:${hit.limit}:${hit.scope}:${hit.from.toISOString()}`;
  const claimed = await one(
    tx,
    `INSERT INTO journey_message_limit_hits (subject_key, org_id, created_at) VALUES ($1,$2,$3)
     ON CONFLICT DO NOTHING RETURNING 1 AS x`,
    [key, inst.org_id, now],
  );
  if (!claimed) return [];
  const body =
    hit.limit === 'run'
      ? 'A run of this journey reached the most messages one run may send. The message was not sent and the step moved on along its "failed" path.'
      : 'Messages of this journey wait and go out when the limit window ends. Nothing was sent twice and nothing was lost.';
  return [
    notice(
      inst,
      'journeyMessageLimit',
      `Messages paused: ${cleanHeaderText(journeyName, 80)} ${LIMIT_TITLE[hit.limit]}`,
      body,
    ),
  ];
}

const stepRun = (tx: Tx, instanceId: string, visit: number): Promise<Row | undefined> =>
  one(tx, 'SELECT * FROM journey_step_runs WHERE instance_id=$1 AND visit=$2', [instanceId, visit]);

const FAIL_TEXT: Record<string, string> = {
  no_address: 'The run has no e-mail address from the form of this step.',
  missing_answer: 'An answer the message uses is missing from the form that started the run.',
  mail_not_configured: 'Outbound mail is not set up on this server.',
  no_reply_address: 'The organization has no confirmed reply address.',
  run_limit: 'The run reached the most messages it may send.',
};

/** Fails a message that cannot go (no retry fixes it) and moves its step along `failed` when it still waits there. */
async function failMessage(
  ctx: Ctx,
  tx: Tx,
  inst: Row,
  msg: Row,
  reason: keyof typeof FAIL_TEXT,
  extra: AppendInput[] = [],
) {
  await ctx.store.append(
    [
      ev(inst, { type: 'JourneyMessageFailed', payload: { messageId: msg.id, reason: reason as never } }),
      ...extra,
    ],
    { tx },
  );
  const run = await stepRun(tx, inst.id, msg.visit);
  if (!run || run.status !== 'waiting') return;
  const def = await loadDefinition(tx, inst.journey_id, inst.journey_version);
  await advanceIn(ctx, tx, inst, def, run, 'cancelled', null, 'failed', FAIL_TEXT[reason]);
}

type Claimed = { msg: Row; mail: MailMessage; maskedTo: string; tries: number };

/** Tx 1: checks, limits and the claim. The claim is committed before the relay sees anything. */
async function claim(ctx: Ctx, messageId: string): Promise<Claimed | null> {
  return withAppendTx(ctx.pool, async (tx) => {
    const now = ctx.clock.now();
    const msg = await one(
      tx,
      `SELECT * FROM journey_messages WHERE id=$1 AND status IN ('queued','held') AND next_attempt_at <= $2
        FOR UPDATE SKIP LOCKED`,
      [messageId, now],
    );
    if (!msg) return null;
    const inst = await lockInstance(tx, msg.instance_id, msg.visit, 'waiting');
    if (!inst) {
      const any = (await one(tx, 'SELECT * FROM journey_instances WHERE id=$1', [msg.instance_id])) as Row;
      await ctx.store.append(
        [ev(any, { type: 'JourneyMessageStopped', payload: { messageId: msg.id, reason: 'run_moved' } })],
        { tx },
      );
      return null;
    }
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('journey-mail:' || $1::text))`, [msg.org_id]);
    if (ctx.config.journeyMail.serverPerHour > 0)
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('journey-mail:server'))`);
    const hit = await limitReached(ctx, tx, msg, now);
    if (hit) {
      const j = await one(tx, 'SELECT name FROM journeys WHERE id=$1', [msg.journey_id]);
      const notices = await limitNotice(tx, inst, String(j?.name ?? 'A journey'), hit, now);
      if (hit.limit === 'run') {
        await failMessage(ctx, tx, inst, msg, 'run_limit', notices);
        return null;
      }
      await ctx.store.append(
        [
          ev(inst, {
            type: 'JourneyMessageHeld',
            payload: { messageId: msg.id, reason: hit.limit, until: (hit.until as Date).toISOString() },
          }),
          ...notices,
        ],
        { tx },
      );
      return null;
    }
    const r = await renderFor(ctx, tx, msg);
    if (!r.ok) {
      await failMessage(ctx, tx, inst, msg, r.reason);
      return null;
    }
    const tries = Number(msg.tries) + 1;
    await ctx.store.append(
      [
        ev(inst, {
          type: 'JourneyMessageClaimed',
          payload: { messageId: msg.id, try: tries, at: now.toISOString() },
        }),
      ],
      { tx },
    );
    return { msg, mail: r.r.mail, maskedTo: maskAddress(r.r.mail.to), tries };
  });
}

type Outcome =
  | { kind: 'accepted' | 'refused'; smtpCode?: number; smtpStatus?: string }
  | { kind: 'retry'; smtpCode?: number }
  | { kind: 'unknown'; smtpCode?: number };

/** Sorts a transport error: only failures before the hand-over are tried again; anything unclear is `unknown`. */
export function classifyMailError(err: unknown, tries: number): Outcome {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
  const code = typeof e.responseCode === 'number' ? e.responseCode : undefined;
  const c = typeof e.code === 'string' ? e.code : '';
  const smtp = code !== undefined ? { smtpCode: code } : {};
  if (c === 'EMAILFROM') return { kind: 'refused' };
  const beforeHandover =
    c === 'ECONNECTION' ||
    c === 'EDNS' ||
    c === 'EAUTH' ||
    c === 'ETLS' ||
    (c === 'EENVELOPE' && code !== undefined && code >= 400 && code < 500);
  if (code !== undefined && code >= 500 && (c === 'EENVELOPE' || c === 'EMESSAGE'))
    return { kind: 'refused', ...smtp };
  if (beforeHandover)
    return tries < MESSAGE_MAX_TRIES ? { kind: 'retry', ...smtp } : { kind: 'refused', ...smtp };
  return { kind: 'unknown', ...smtp };
}

/** Tx 2: the relay's answer on the message and the step moves on. Nothing happens when it is no longer `sending`. */
async function recordResult(ctx: Ctx, c: Claimed, out: Outcome): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const msg = await one(tx, `SELECT * FROM journey_messages WHERE id=$1 AND status='sending' FOR UPDATE`, [
      c.msg.id,
    ]);
    if (!msg) return;
    const inst = (await one(tx, 'SELECT * FROM journey_instances WHERE id=$1 FOR UPDATE', [
      msg.instance_id,
    ])) as Row;
    if (out.kind === 'retry') {
      const next = new Date(
        ctx.clock.now().getTime() +
          (MESSAGE_RETRY_MS[Math.min(c.tries, MESSAGE_RETRY_MS.length) - 1] as number),
      );
      await ctx.store.append(
        [
          ev(inst, {
            type: 'JourneyMessageRetry',
            payload: {
              messageId: msg.id,
              try: c.tries,
              nextAttemptAt: next.toISOString(),
              ...(out.smtpCode !== undefined ? { smtpCode: out.smtpCode } : {}),
            },
          }),
        ],
        { tx },
      );
      return;
    }
    await settleIn(ctx, tx, inst, msg, out, c.maskedTo);
  });
}

async function settleIn(
  ctx: Ctx,
  tx: Tx,
  inst: Row,
  msg: Row,
  out: Exclude<Outcome, { kind: 'retry' }>,
  maskedTo: string | null,
  extra: AppendInput[] = [],
): Promise<void> {
  await ctx.store.append(
    [
      ev(inst, {
        type: 'JourneyMessageSent',
        payload: {
          messageId: msg.id,
          instanceId: msg.instance_id,
          visit: msg.visit,
          stepId: msg.step_id,
          mode: msg.mode,
          result: out.kind,
          ...(out.smtpCode !== undefined ? { smtpCode: out.smtpCode } : {}),
          ...('smtpStatus' in out && out.smtpStatus ? { smtpStatus: out.smtpStatus } : {}),
          ...(maskedTo ? { maskedTo } : {}),
          ...(msg.approved_by ? { approvedBy: msg.approved_by } : {}),
        },
      }),
      ...extra,
    ],
    { tx },
  );
  if (inst.status !== 'waiting' || inst.current_visit !== msg.visit) return;
  const run = await stepRun(tx, inst.id, msg.visit);
  if (!run || run.status !== 'waiting') return;
  const def = await loadDefinition(tx, inst.journey_id, inst.journey_version);
  if (out.kind === 'accepted') await advanceIn(ctx, tx, inst, def, run, 'done', null);
  else
    await advanceIn(
      ctx,
      tx,
      inst,
      def,
      run,
      'cancelled',
      null,
      'failed',
      out.kind === 'refused'
        ? `The mail server refused the message${out.smtpCode ? ` (${out.smtpCode})` : ''}.`
        : 'The server stopped while it was sending; the message may have gone out. It is not sent again.',
    );
}

/** One message: claim (committed), hand it to the relay outside any transaction, record the answer. */
export async function sendOne(ctx: Ctx, messageId: string): Promise<boolean> {
  const c = await claim(ctx, messageId);
  if (!c) return false;
  let out: Outcome;
  try {
    if (ctx.mailer.sendWithReceipt) {
      const r = await ctx.mailer.sendWithReceipt(c.mail);
      out = {
        kind: r.accepted ? 'accepted' : 'refused',
        ...(r.smtpCode !== null ? { smtpCode: r.smtpCode } : {}),
        ...(r.smtpStatus !== null ? { smtpStatus: r.smtpStatus } : {}),
      };
    } else {
      await ctx.mailer.send(c.mail);
      out = { kind: 'accepted' };
    }
  } catch (err) {
    out = classifyMailError(err, c.tries);
  }
  await recordResult(ctx, c, out);
  return true;
}

/** Sends every due message (queued, or held and its window ended), oldest first. Returns how many it claimed. */
export async function sendDueMessages(ctx: Ctx, projectId: string | null = null): Promise<number> {
  const due = await rows(
    ctx.pool,
    `SELECT id FROM journey_messages WHERE status IN ('queued','held') AND next_attempt_at <= $1
        AND ($2::uuid IS NULL OR project_id = $2) ORDER BY next_attempt_at, created_at LIMIT 50`,
    [ctx.clock.now(), projectId],
  );
  let n = 0;
  for (const d of due) {
    try {
      if (await sendOne(ctx, d.id)) n++;
    } catch (err) {
      ctx.log.error({ err, messageId: d.id }, 'journey message send failed');
    }
  }
  return n;
}

/**
 * Deletes stored contacts that should be gone: of a run that ended or no longer exists (belt and braces: the end
 * projectors already delete it), of a run stuck for longer than `AOM_JOURNEY_CONTACT_STUCK_DAYS`, and the copy on a
 * form start that is no longer waiting or was held for longer than that. Returns how many it removed.
 */
export async function sweepJourneyContacts(ctx: Ctx): Promise<number> {
  const cutoff = new Date(ctx.clock.now().getTime() - ctx.config.journeyMail.contactStuckDays * 86_400_000);
  const runs = await rows(
    ctx.pool,
    `DELETE FROM journey_run_contacts c
      WHERE NOT EXISTS (SELECT 1 FROM journey_instances i WHERE i.id = c.instance_id)
         OR EXISTS (SELECT 1 FROM journey_instances i WHERE i.id = c.instance_id
                     AND (i.status IN ('completed','cancelled') OR (i.status = 'stuck' AND i.updated_at < $1)))
      RETURNING c.instance_id`,
    [cutoff],
  );
  const starts = await rows(
    ctx.pool,
    `UPDATE form_starts SET contact_enc = NULL
      WHERE contact_enc IS NOT NULL AND (status IN ('started','discarded') OR (status = 'held' AND created_at < $1))
      RETURNING submission_id`,
    [cutoff],
  );
  return runs.length + starts.length;
}

/** Claims a restart cut off: `unknown`, one notice, the step moves on `failed`. Never a second send. */
export async function settleStaleSending(ctx: Ctx, projectId: string | null = null): Promise<number> {
  const cutoff = new Date(ctx.clock.now().getTime() - STALE_SENDING_MS);
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM journey_messages WHERE status='sending' AND updated_at <= $1
        AND ($2::uuid IS NULL OR project_id = $2) LIMIT 50`,
    [cutoff, projectId],
  );
  let n = 0;
  for (const s of stale)
    await withAppendTx(ctx.pool, async (tx) => {
      const msg = await one(
        tx,
        `SELECT * FROM journey_messages WHERE id=$1 AND status='sending' AND updated_at <= $2 FOR UPDATE SKIP LOCKED`,
        [s.id, cutoff],
      );
      if (!msg) return;
      const inst = (await one(tx, 'SELECT * FROM journey_instances WHERE id=$1 FOR UPDATE', [
        msg.instance_id,
      ])) as Row;
      await settleIn(ctx, tx, inst, msg, { kind: 'unknown' }, msg.masked_to, [
        notice(
          inst,
          'journeyMessageUnknown',
          'A message may have gone out',
          'The server stopped while it was sending a message of a journey. It may have gone out; it is not sent again. Check the run history.',
        ),
      ]);
      n++;
    });
  return n;
}

/** On cancel: messages not yet claimed are stopped and their review items closed. A `sending` one records its result. */
export async function stopMessagesIn(tx: Tx, ctx: Ctx, inst: Row): Promise<void> {
  const open = await rows(
    tx,
    `SELECT id, desk_item_id FROM journey_messages WHERE instance_id=$1 AND status IN ('review','queued','held') FOR UPDATE`,
    [inst.id],
  );
  if (!open.length) return;
  const events: AppendInput[] = [];
  for (const m of open) {
    events.push(
      ev(inst, { type: 'JourneyMessageStopped', payload: { messageId: m.id, reason: 'run_cancelled' } }),
    );
    if (m.desk_item_id)
      events.push(resolveDeskEvent(inst, m.desk_item_id, 'dismissed', 'The journey run was cancelled.'));
  }
  await ctx.store.append(events, { tx });
}

// ---- Review mode: the preview and a person's decision ----

/** May this user read and decide the message? The resolved reviewers of the step, and the project owner. */
async function mayReview(db: Tx, userId: string, inst: Row, msg: Row): Promise<boolean> {
  const def = await loadDefinition(db, inst.journey_id, inst.journey_version);
  const step = def.steps.find((s) => s.id === msg.step_id) as JourneySendMessageStep | undefined;
  const r = await resolveJourneyApprover(db, inst, step?.reviewer ?? { kind: 'project_owner' });
  if (r.userIds.includes(userId)) return true;
  if (r.role === 'admin' && (await orgRoleOf(db, userId, inst.org_id)) === 'admin') return true;
  const owner = await resolveJourneyApprover(db, inst, { kind: 'project_owner' });
  return owner.userIds.includes(userId);
}

async function messageFor(db: Tx, who: Who, id: string, lock = false): Promise<{ msg: Row; inst: Row }> {
  const msg = await one(
    db,
    `SELECT * FROM journey_messages WHERE id=$1 AND org_id=$2${lock ? ' FOR UPDATE' : ''}`,
    [id, who.orgId],
  );
  if (!msg) throw notFound();
  const inst = (await one(db, 'SELECT * FROM journey_instances WHERE id=$1', [msg.instance_id])) as Row;
  if (!(await mayReview(db, who.userId, inst, msg))) throw notFound();
  return { msg, inst };
}

const stateOf = (msg: Row) => ({
  id: msg.id as string,
  status: msg.status as string,
  mode: msg.mode as string,
  stepId: msg.step_id as string,
  maskedTo: (msg.masked_to as string | null) ?? null,
  approvedBy: (msg.approved_by as string | null) ?? null,
  result: msg.smtp_code ? { smtpCode: Number(msg.smtp_code), smtpStatus: msg.smtp_status ?? null } : null,
});

/** The rendered message for the reviewer. Rendered on request; without content once the run's contact is gone. */
export async function getJourneyMessage(ctx: Ctx, who: Who, id: string) {
  return withAppendTx(ctx.pool, async (tx) => {
    const { msg, inst } = await messageFor(tx, who, id);
    const def = await loadDefinition(tx, inst.journey_id, inst.journey_version);
    const step = def.steps.find((s) => s.id === msg.step_id);
    const base = {
      ...stateOf(msg),
      stepLabel: step?.label ?? msg.step_id,
      canDecide: msg.status === 'review',
    };
    if (msg.status !== 'review') return { ...base, preview: null };
    const r = await renderFor(ctx, tx, msg);
    if (!r.ok) return { ...base, canDecide: false, preview: null, problem: r.reason };
    return {
      ...base,
      preview: {
        fromName: r.r.fromName,
        replyTo: r.r.mail.replyTo as string,
        subject: r.r.subject,
        text: r.r.text,
        link: r.r.link,
        contentHash: r.r.hash,
      },
    };
  });
}

/**
 * A person sends the message they read. Only from `review` (a second click returns the state and sends nothing); an
 * API key's operator is refused; a message that changed since it was read is refused with 409.
 */
export async function sendReviewedMessage(ctx: Ctx, who: Who, id: string, contentHash: string) {
  const out = await withAppendTx(ctx.pool, async (tx) => {
    await assertNotOperatorId(tx, who.userId);
    const { msg, inst } = await messageFor(tx, who, id, true);
    if (msg.status !== 'review') return stateOf(msg);
    const r = await renderFor(ctx, tx, msg);
    if (!r.ok) throw conflict('message_not_sendable', FAIL_TEXT[r.reason] ?? 'The message cannot be sent.');
    if (r.r.hash !== contentHash)
      throw conflict(
        'message_changed',
        'The message changed since you read it. Read it again before you send it.',
      );
    const events: AppendInput[] = [
      ev(inst, { type: 'JourneyMessageApproved', payload: { messageId: msg.id, by: who.userId } }),
    ];
    if (msg.desk_item_id)
      events.push(resolveDeskEvent(inst, msg.desk_item_id, 'approved', 'Message sent.', who.userId));
    await ctx.store.append(events, { tx });
    return { state: { ...stateOf(msg), status: 'queued', approvedBy: who.userId }, approved: true };
  });
  if (!('approved' in out)) return out;
  // after the commit: the claim in `sendOne` is what keeps a second send out, not this call
  await sendOne(ctx, id).catch((err) => ctx.log.error({ err, messageId: id }, 'journey message send failed'));
  return out.state;
}

/** A person stops the message: nothing is sent, it is recorded, and the step moves on its "cancelled" path. */
export async function stopReviewedMessage(ctx: Ctx, who: Who, id: string) {
  return withAppendTx(ctx.pool, async (tx) => {
    await assertNotOperatorId(tx, who.userId);
    const { msg } = await messageFor(tx, who, id, true);
    if (!['review', 'queued', 'held'].includes(msg.status)) return stateOf(msg);
    const inst = (await one(tx, 'SELECT * FROM journey_instances WHERE id=$1 FOR UPDATE', [
      msg.instance_id,
    ])) as Row;
    const events: AppendInput[] = [
      ev(inst, {
        type: 'JourneyMessageStopped',
        payload: { messageId: msg.id, by: who.userId, reason: 'person' },
      }),
    ];
    if (msg.desk_item_id)
      events.push(resolveDeskEvent(inst, msg.desk_item_id, 'rejected', 'Message not sent.', who.userId));
    await ctx.store.append(events, { tx });
    if (inst.status === 'waiting' && inst.current_visit === msg.visit) {
      const run = await stepRun(tx, inst.id, msg.visit);
      if (run?.status === 'waiting') {
        const def = await loadDefinition(tx, inst.journey_id, inst.journey_version);
        await advanceIn(ctx, tx, inst, def, run, 'cancelled', null);
      }
    }
    return { ...stateOf(msg), status: 'stopped' };
  });
}
