import { once } from 'node:events';
import type { Readable } from 'node:stream';
import {
  type FormSubmissionOpenAction,
  type FormSubmissionOpenOutcome,
  inlineMagicMatches,
  isInlineType,
  type StorageErrorCode,
  SubmissionAnswersDocSchema,
  type SubmissionOpeningDto,
  type SubmissionViewAnswers,
  type SubmissionViewDto,
  streamId,
} from '@aom/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { projectScope, userActor } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { HttpError, notFound } from '../errors.ts';
import { runnerOf } from '../routes/card-attachments.ts';
import { typed } from '../routes/util.ts';
import type { StorageReadOpen } from '../storage-relay/read.ts';
import {
  gateSubmission,
  isDenied,
  isProjectOwner,
  type ShiftSubmissionContext,
  type SubmissionContext,
  shiftSubmission,
} from './access.ts';

/** The largest answers JSON read back (it holds text answers only; files are separate). */
export const ANSWERS_DOC_MAX_BYTES = 1024 * 1024;

/** The one answer to every request that may not see a submission, whether it exists or not (T1, T2). */
const NOT_FOUND = () => notFound('Not found.');

/** Headers of every file response, also of its errors (T3): no sniffing, no script, not embeddable elsewhere, not kept. */
export const FILE_RESPONSE_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store, private',
};

/** How a failed read is reported to the page, and how it is recorded. */
const READ_FAILURES: Partial<
  Record<
    StorageErrorCode,
    { status: number; code: string; message: string; outcome: FormSubmissionOpenOutcome }
  >
> = {
  runner_offline: {
    status: 503,
    code: 'runner_offline',
    message: "The computer that keeps this firm's files is off. The files can be opened when it is back on.",
    outcome: 'offline',
  },
  unavailable: {
    status: 503,
    code: 'unavailable',
    message: 'The files cannot be opened right now. Try again later.',
    outcome: 'offline',
  },
  timeout: {
    status: 504,
    code: 'timeout',
    message: "The computer that keeps this firm's files did not answer in time. Try again later.",
    outcome: 'timeout',
  },
  changed: {
    status: 409,
    code: 'file_changed',
    message: "This file was changed in the firm's storage after it was sent, so it is not shown here.",
    outcome: 'changed',
  },
  malware_detected: {
    status: 422,
    code: 'file_infected',
    message: 'This file failed the virus check and is not opened.',
    outcome: 'infected',
  },
  scan_unavailable: {
    status: 503,
    code: 'scan_failed',
    message: 'The virus check could not run, so this file is not opened. Try again later.',
    outcome: 'scan_failed',
  },
  too_large: {
    status: 413,
    code: 'too_large',
    message: "This file is too large to open here. It is in the firm's storage.",
    outcome: 'too_large',
  },
  not_found: {
    status: 404,
    code: 'file_missing',
    message: "This file is no longer in the firm's storage.",
    outcome: 'failed',
  },
};
const readFailure = (code: StorageErrorCode) =>
  READ_FAILURES[code] ?? {
    status: 502,
    code: 'read_failed',
    message: "The file could not be read from the firm's storage.",
    outcome: 'failed' as const,
  };

/** A per-user bucket of opens per minute: stops a flood of reads and of history entries. Memory only. */
export function createOpenLimiter(perMinute: number, now: () => number) {
  const hits = new Map<string, { start: number; n: number }>();
  return (userId: string): boolean => {
    const t = now();
    const h = hits.get(userId);
    if (!h || t - h.start >= 60_000) {
      if (hits.size > 10_000) hits.clear();
      hits.set(userId, { start: t, n: 1 });
      return true;
    }
    h.n++;
    return h.n <= perMinute;
  };
}

/** Records one opening (or refusal) on the run. Ids, action and outcome only. */
export async function recordOpening(
  ctx: Ctx,
  inst: Row,
  actor: { kind: 'user' | 'agent'; id: string },
  payload: {
    submissionId: string;
    action: FormSubmissionOpenAction;
    outcome: FormSubmissionOpenOutcome;
    waitId?: string | undefined;
    stepId?: string | undefined;
    shiftId?: string | undefined;
    fileId?: string | undefined;
    fieldId?: string | undefined;
  },
): Promise<void> {
  const clean = Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
  await ctx.store.append([
    {
      streamId: streamId.journeyInstance(inst.id as string),
      event: {
        type: 'FormSubmissionOpened',
        payload: { ...clean, instanceId: inst.id as string } as never,
      },
      actor: actor.kind === 'user' ? userActor(actor.id) : { kind: 'agent', id: actor.id },
      scope: projectScope(inst.org_id as string, inst.project_id as string),
    },
  ]);
}

/** Reads a whole small stream into memory, refusing more than `max` bytes. */
async function readSmall(body: Readable, max: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    n += (c as Buffer).length;
    if (n > max) {
      body.destroy();
      return null;
    }
    parts.push(c as Buffer);
  }
  return Buffer.concat(parts);
}

/** The first bytes of a stream, put back so the whole stream can still be sent. Null when it ends or fails first. */
async function peek(body: Readable): Promise<Buffer | null> {
  for (;;) {
    const c = body.read() as Buffer | null;
    if (c !== null) {
      body.unshift(c);
      return c;
    }
    if (body.readableEnded || body.destroyed) return null;
    const r = await Promise.race([
      once(body, 'readable').then(() => 'readable' as const),
      once(body, 'end').then(() => 'end' as const),
      once(body, 'close').then(() => 'close' as const),
    ]).catch(() => 'error' as const);
    if (r !== 'readable') return null;
  }
}

/** Reads the answers JSON through the computer that holds it, and keeps only labels and values, in memory. */
export async function readAnswers(
  ctx: Ctx,
  s: Pick<SubmissionContext, 'answersRef' | 'submission'>,
  purpose: 'view' | 'agent_copy',
): Promise<
  | {
      state: 'ok';
      items: Extract<SubmissionViewAnswers, { state: 'ok' }>['items'];
      names: Map<number, string>;
    }
  | { state: 'unavailable'; reason: Extract<SubmissionViewAnswers, { state: 'unavailable' }>['reason'] }
> {
  const ref = s.answersRef;
  if (!ref) return { state: 'unavailable', reason: 'failed' };
  const open = await ctx.services.storageRead.read({
    orgId: s.submission.org_id as string,
    connectionId: ref.connectionId,
    path: ref.path,
    ...(ref.providerId ? { providerId: ref.providerId } : {}),
    size: ref.size,
    sha256: ref.sha256,
    maxBytes: ANSWERS_DOC_MAX_BYTES,
    purpose,
  });
  if (!open.ok) {
    const c = open.error.code;
    return {
      state: 'unavailable',
      reason:
        c === 'runner_offline'
          ? 'runner_offline'
          : c === 'timeout'
            ? 'timeout'
            : c === 'changed'
              ? 'changed'
              : c === 'unavailable' && /too old/.test(open.error.message)
                ? 'too_old'
                : 'failed',
    };
  }
  let text: Buffer | null;
  try {
    text = await readSmall(open.body, ANSWERS_DOC_MAX_BYTES);
  } catch (e) {
    return { state: 'unavailable', reason: (e as Error).message === 'changed' ? 'changed' : 'failed' };
  }
  if (!text) return { state: 'unavailable', reason: 'failed' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.toString('utf8'));
  } catch {
    return { state: 'unavailable', reason: 'failed' };
  }
  const doc = SubmissionAnswersDocSchema.safeParse(parsed);
  if (!doc.success || doc.data.submission.id !== s.submission.id)
    return { state: 'unavailable', reason: 'failed' };
  // The files of the document are in upload order, one per stored part.
  const names = new Map<number, string>();
  for (const [i, f] of doc.data.files.entries()) names.set(i, f.name);
  return {
    state: 'ok',
    items: doc.data.answers.map((a) => ({ fieldId: a.id, label: a.label, type: a.type, value: a.value })),
    names,
  };
}

/** Opens one stored file of the submission (after the access check). */
export function openSubmissionFile(
  ctx: Ctx,
  orgId: string,
  ref: { connectionId: string; path: string; providerId?: string | undefined; size: number; sha256: string },
  purpose: 'view' | 'download' | 'agent_copy',
): Promise<StorageReadOpen> {
  return ctx.services.storageRead.read({
    orgId,
    connectionId: ref.connectionId,
    path: ref.path,
    ...(ref.providerId ? { providerId: ref.providerId } : {}),
    size: ref.size,
    sha256: ref.sha256,
    maxBytes: ctx.config.submissionView.maxBytes,
    purpose,
  });
}

export const outcomeOfRead = (code: StorageErrorCode): FormSubmissionOpenOutcome => readFailure(code).outcome;

/** The download name: the field label (written by the firm) and the recorded extension, never the sender's name. */
export function downloadName(label: string, n: number, ext: string): string {
  const base =
    label
      .normalize('NFKD')
      .replace(/[^\w .-]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'file';
  const e = ext.replace(/[^a-z0-9]/gi, '').slice(0, 10);
  return `${base}-${n}${e ? `.${e}` : ''}`;
}

/**
 * Reading the form submission that started a journey run, at its gate (docs/investigations/APP-5, 4.4). Only the approver
 * of an open gate and project owners; everyone else gets the same 404. The server streams bytes and keeps none.
 */
export function formSubmissionRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const allow = createOpenLimiter(ctx.config.submissionView.perUserPerMinute, () =>
      ctx.clock.now().getTime(),
    );
    const WaitId = z.object({ waitId: z.uuid() });

    /** The access check; a denial is recorded when it concerns a real run of the caller's org, then the same 404. */
    const access = async (
      req: Parameters<typeof requireOrg>[1],
      waitId: string,
      action: FormSubmissionOpenAction,
      route: string,
    ) => {
      const a = await requireOrg(ctx, req, { min: 'member' });
      const userId = a.session.user.id;
      if (!allow(userId)) throw new HttpError(429, 'rate_limited', 'Too many files opened: wait a minute.');
      const s = await gateSubmission(ctx.pool, userId, a.orgId, waitId);
      if (isDenied(s)) {
        if (s.denied === 'missing') {
          ctx.log.info({ submissionView: { userId, route, outcome: 'missing' } }, 'submission view');
          throw NOT_FOUND();
        }
        await recordOpening(
          ctx,
          s.inst,
          { kind: 'user', id: userId },
          {
            submissionId: s.submissionId,
            waitId,
            stepId: (s.wait?.step_id as string | undefined) ?? undefined,
            action,
            outcome: s.denied === 'expired' ? 'expired' : 'refused',
          },
        );
        if (s.denied === 'expired')
          throw new HttpError(
            404,
            'submission_removed',
            'This submission was removed from the firm’s storage.',
          );
        throw NOT_FOUND();
      }
      return { userId, s };
    };

    app.get('/api/journey-gates/:waitId/submission', { schema: { params: WaitId } }, async (req, reply) => {
      const { userId, s } = await access(req, req.params.waitId, 'list', 'list');
      reply.header('cache-control', 'no-store, private');
      const answers = await readAnswers(ctx, s, 'view');
      await recordOpening(
        ctx,
        s.inst,
        { kind: 'user', id: userId },
        {
          submissionId: s.submission.id as string,
          waitId: req.params.waitId,
          stepId: s.wait?.step_id as string | undefined,
          action: 'list',
          outcome:
            answers.state === 'ok'
              ? 'ok'
              : answers.reason === 'runner_offline' || answers.reason === 'too_old'
                ? 'offline'
                : answers.reason === 'timeout'
                  ? 'timeout'
                  : answers.reason === 'changed'
                    ? 'changed'
                    : 'failed',
        },
      );
      const { inlineMaxBytes, maxBytes } = ctx.config.submissionView;
      const dto: SubmissionViewDto = {
        submissionId: s.submission.id as string,
        formTitle: s.formTitle,
        submittedAt: new Date((s.submission.completed_at ?? s.submission.created_at) as string).toISOString(),
        answers: answers.state === 'ok' ? { state: 'ok', items: answers.items } : answers,
        files: s.files.map((f) => ({
          fileId: f.fileId,
          fieldId: f.fieldId,
          label: f.label,
          name: answers.state === 'ok' ? (answers.names.get(f.index) ?? null) : null,
          contentType: f.reference.contentType,
          size: f.reference.size,
          // Absent on older references: the server does not know, so it says not scanned (fail safe).
          scan: f.reference.scan === 'clean' ? 'clean' : 'not_scanned',
          viewable: isInlineType(f.reference.contentType) && f.reference.size <= inlineMaxBytes,
          downloadable: f.reference.size <= maxBytes,
        })),
        storage: {
          online:
            answers.state === 'ok' || (answers.reason !== 'runner_offline' && answers.reason !== 'too_old'),
        },
      };
      return dto;
    });

    app.get(
      '/api/journey-gates/:waitId/submission/files/:fileId',
      {
        schema: {
          params: z.object({ waitId: z.uuid(), fileId: z.string().max(64) }),
          querystring: z.object({ mode: z.enum(['view', 'download']).default('view') }),
        },
      },
      async (req, reply) => {
        for (const [k, v] of Object.entries(FILE_RESPONSE_HEADERS)) reply.header(k, v);
        const mode = req.query.mode;
        const { userId, s } = await access(req, req.params.waitId, mode, 'file');
        const file = s.files.find((f) => f.fileId === req.params.fileId);
        if (!file) throw NOT_FOUND();
        const record = (outcome: FormSubmissionOpenOutcome) =>
          recordOpening(
            ctx,
            s.inst,
            { kind: 'user', id: userId },
            {
              submissionId: s.submission.id as string,
              waitId: req.params.waitId,
              stepId: s.wait?.step_id as string | undefined,
              fileId: file.fileId,
              fieldId: file.fieldId,
              action: mode,
              outcome,
            },
          );
        const ref = file.reference;
        const { inlineMaxBytes, maxBytes } = ctx.config.submissionView;
        if (ref.size > maxBytes) {
          await record('too_large');
          throw new HttpError(
            413,
            'too_large',
            "This file is too large to open here. It is in the firm's storage.",
          );
        }
        if (mode === 'view' && (!isInlineType(ref.contentType) || ref.size > inlineMaxBytes))
          throw new HttpError(415, 'not_viewable', 'This file cannot be shown here. Download it instead.');
        const open = await openSubmissionFile(ctx, s.inst.org_id as string, ref, mode);
        if (!open.ok) {
          const f = readFailure(open.error.code);
          await record(f.outcome);
          throw new HttpError(f.status, f.code, f.message);
        }
        if (mode === 'view') {
          const first = await peek(open.body);
          if (!first || !inlineMagicMatches(ref.contentType, first)) {
            open.body.destroy();
            await record('failed');
            throw new HttpError(415, 'not_viewable', 'This file cannot be shown here. Download it instead.');
          }
        }
        await record('ok');
        sendFile(
          reply,
          open.body,
          open.meta.size,
          mode,
          ref.contentType,
          downloadName(file.label, file.index + 1, file.ext),
        );
        return reply;
      },
    );

    // ---- the agent copy (4.6): the runner of the shift asks, with its own token; the same 404 for anything else.
    const Shift = z.object({ shift: z.uuid() });
    const shiftAccess = async (req: Parameters<typeof runnerOf>[1], shiftId: string) => {
      const { workstationId } = await runnerOf(ctx, req);
      const s = await shiftSubmission(ctx.pool, workstationId, shiftId);
      if (!s) throw NOT_FOUND();
      return s;
    };
    const agentOf = (s: ShiftSubmissionContext) => ({
      kind: 'agent' as const,
      id: s.shift.agent_id as string,
    });

    app.get('/api/runner/submission/answers', { schema: { querystring: Shift } }, async (req, reply) => {
      const s = await shiftAccess(req, req.query.shift);
      reply.header('cache-control', 'no-store, private');
      const answers = await readAnswers(ctx, s, 'agent_copy');
      await recordOpening(ctx, s.inst, agentOf(s), {
        submissionId: s.submission.id as string,
        shiftId: s.shift.id as string,
        stepId: s.stepId,
        action: 'agent_copy',
        outcome: answers.state === 'ok' ? 'ok' : answers.reason === 'runner_offline' ? 'offline' : 'failed',
      });
      return {
        answers: answers.state === 'ok' ? { state: 'ok', items: answers.items } : answers,
        files: s.files.map((f) => ({
          fileId: f.fileId,
          fieldId: f.fieldId,
          label: f.label,
          ext: f.ext,
          name: answers.state === 'ok' ? (answers.names.get(f.index) ?? null) : null,
          contentType: f.reference.contentType,
          size: f.reference.size,
          scan: f.reference.scan === 'clean' ? 'clean' : 'not_scanned',
        })),
      };
    });

    app.get(
      '/api/runner/submission/files/:fileId',
      { schema: { params: z.object({ fileId: z.string().max(64) }), querystring: Shift } },
      async (req, reply) => {
        const s = await shiftAccess(req, req.query.shift);
        const file = s.files.find((f) => f.fileId === req.params.fileId);
        if (!file) throw NOT_FOUND();
        const record = (outcome: FormSubmissionOpenOutcome) =>
          recordOpening(ctx, s.inst, agentOf(s), {
            submissionId: s.submission.id as string,
            shiftId: s.shift.id as string,
            stepId: s.stepId,
            fileId: file.fileId,
            fieldId: file.fieldId,
            action: 'agent_copy',
            outcome,
          });
        // the runner scans the copy when its scanner is on: an infected or unscannable file is never copied
        const open = await openSubmissionFile(ctx, s.inst.org_id as string, file.reference, 'agent_copy');
        if (!open.ok) {
          const f = readFailure(open.error.code);
          await record(f.outcome);
          throw new HttpError(f.status, f.code, f.message);
        }
        await record('ok');
        reply.header('x-content-sha256', open.meta.sha256);
        reply.header('x-scan', open.meta.scan);
        sendFile(reply, open.body, open.meta.size, 'download', file.reference.contentType, 'file');
        return reply;
      },
    );

    app.get(
      '/api/journey-instances/:id/submission-openings',
      { schema: { params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        const a = await requireOrg(ctx, req, { min: 'member' });
        const inst = await one(ctx.pool, 'SELECT * FROM journey_instances WHERE id=$1 AND org_id=$2', [
          req.params.id,
          a.orgId,
        ]);
        if (!inst || !(await isProjectOwner(ctx.pool, a.session.user.id, inst.project_id as string)))
          throw NOT_FOUND();
        reply.header('cache-control', 'no-store, private');
        const list = await rows(
          ctx.pool,
          `SELECT o.*, u.display_name AS actor_name FROM form_submission_openings o
             LEFT JOIN users u ON o.actor_kind='user' AND u.id::text = o.actor_id
            WHERE o.instance_id=$1 AND o.org_id=$2 ORDER BY o.at DESC, o.event_seq DESC LIMIT 200`,
          [inst.id, a.orgId],
        );
        return {
          openings: list.map(
            (r): SubmissionOpeningDto => ({
              at: new Date(r.at as string).toISOString(),
              actorKind: r.actor_kind === 'user' ? 'member' : 'agent',
              actorId: r.actor_id as string,
              actorName: (r.actor_name as string | null) ?? null,
              shiftId: (r.shift_id as string | null) ?? null,
              action: r.action as SubmissionOpeningDto['action'],
              outcome: r.outcome as string,
              fileId: (r.file_id as string | null) ?? null,
              fieldId: (r.field_id as string | null) ?? null,
            }),
          ),
        };
      },
    );
  };
}

/** Sends the verified stream with the safe headers: inline only for an allowed type, otherwise an octet-stream attachment. */
function sendFile(
  reply: FastifyReply,
  body: Readable,
  size: number,
  mode: 'view' | 'download',
  contentType: string,
  name: string,
): void {
  for (const [k, v] of Object.entries(FILE_RESPONSE_HEADERS)) reply.header(k, v);
  if (mode === 'view' && isInlineType(contentType)) {
    reply.header('content-type', contentType);
    reply.header('content-disposition', 'inline');
  } else {
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${name.replace(/"/g, '')}"`);
  }
  reply.header('content-length', String(size));
  reply.send(body);
}
