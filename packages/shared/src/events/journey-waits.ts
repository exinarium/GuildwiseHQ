import { z } from 'zod';
import { HookMappingSchema } from '../journeys/steps-wait.ts';
import { defineEvent, Id } from './define.ts';

const Visit = z.number().int().min(1);
const MessageMode = z.enum(['review', 'automatic']);
const MessageHoldReason = z.enum(['journey_hour', 'org_day', 'server_hour']);
const WaitKind = z.enum(['duration', 'date', 'form', 'webhook', 'gate', 'manual']);

export const FORM_SUBMISSION_OPEN_ACTIONS = ['list', 'view', 'download', 'agent_copy'] as const;
export type FormSubmissionOpenAction = (typeof FORM_SUBMISSION_OPEN_ACTIONS)[number];
export const FORM_SUBMISSION_OPEN_OUTCOMES = [
  'ok',
  'refused',
  'offline',
  'failed',
  'timeout',
  'changed',
  'too_large',
  'infected',
  'scan_failed',
  'expired',
] as const;
export type FormSubmissionOpenOutcome = (typeof FORM_SUBMISSION_OPEN_OUTCOMES)[number];

/**
 * Journey waits, gates, outbound webhook calls and inbound hook triggers (project scope). Wait, gate and call events go on
 * `journey-instance-<id>`, trigger events on `journey-<journeyId>`. None carries payload content, an address, a link
 * token or a secret in clear text.
 */
export const journeyWaitEvents = [
  defineEvent(
    'JourneyWaitStarted',
    z.object({
      waitId: Id,
      instanceId: Id,
      visit: Visit,
      stepId: z.string().min(1),
      kind: WaitKind,
      startedAt: z.string(),
      deadlineAt: z.string().optional(),
      nextFireAt: z.string().optional(),
      config: z.record(z.string(), z.unknown()),
      linkId: z.string().optional(),
      linkExpiresAt: z.string().optional(),
      triggerId: Id.optional(),
      /** The public submission that started the run already fills this wait: no link, no Desk task. */
      submissionId: Id.optional(),
    }),
  ),
  defineEvent(
    'JourneyWaitLinkSent',
    z.object({
      waitId: Id,
      linkId: z.string().min(1),
      via: z.enum(['desk', 'webhook', 'offline_email']),
      expiresAt: z.string(),
      deskItemId: Id.optional(),
    }),
  ),
  /** The client tried the form while the firm's runner was offline: a sub-state of the form wait (no email in it). */
  defineEvent('JourneyWaitOfflinePending', z.object({ waitId: Id, requestId: Id, attemptedAt: z.string() })),
  defineEvent(
    'JourneyWaitTimedOut',
    z.object({
      waitId: Id,
      firedFor: z.string(),
      action: z.enum(['remind', 'goto', 'escalate', 'cancel']),
      n: z.number().int().optional(),
    }),
  ),
  defineEvent(
    'JourneyWaitReminded',
    z.object({
      waitId: Id,
      firedFor: z.string(),
      n: z.number().int().min(1),
      of: z.number().int().min(1),
      nextFireAt: z.string(),
      linkId: z.string().optional(),
      /** A gate reminder raises a fresh desk question for the approver; it replaces the one the wait pointed at. */
      deskItemId: Id.optional(),
    }),
  ),
  defineEvent(
    'JourneyWaitEscalated',
    z.object({
      waitId: Id,
      firedFor: z.string().optional(),
      deskItemId: Id,
      addresseeUserId: Id,
      reason: z.enum(['timeout', 'date_missing']),
    }),
  ),
  defineEvent('JourneyWaitExtended', z.object({ waitId: Id, by: Id, deadlineAt: z.string() })),
  defineEvent(
    'JourneyWaitResolved',
    z.object({
      waitId: Id,
      reason: z.enum([
        'elapsed',
        'date_reached',
        'form_submitted',
        'webhook_received',
        'approved',
        'rejected',
        'continued',
        'goto',
        'cancelled',
      ]),
      by: Id.optional(),
      submissionId: Id.optional(),
      firedFor: z.string().optional(),
    }),
  ),
  defineEvent('JourneyWaitCancelled', z.object({ waitId: Id, reason: z.string().max(200) })),
  defineEvent(
    'JourneyGateOpened',
    z.object({
      waitId: Id,
      deskItemId: Id,
      approverUserId: Id.optional(),
      approverRole: z.string().optional(),
      fellBack: z.boolean().default(false),
    }),
  ),
  defineEvent(
    'JourneyGateDecided',
    z.object({
      waitId: Id,
      decision: z.enum(['approved', 'rejected']),
      by: Id,
      note: z.string().max(2000).optional(),
    }),
  ),
  defineEvent(
    'JourneyWebhookCallStarted',
    z.object({ callId: Id, instanceId: Id, visit: Visit, stepId: z.string().min(1), workstationId: Id }),
  ),
  defineEvent(
    'JourneyWebhookCallDispatched',
    z.object({ callId: Id, attempt: z.number().int().min(1), commandId: Id, deadline: z.string() }),
  ),
  defineEvent(
    'JourneyWebhookCallAttempted',
    z.object({
      callId: Id,
      attempt: z.number().int().min(1),
      ok: z.boolean(),
      httpStatus: z.number().int().optional(),
      error: z.string().max(500).optional(),
      durationMs: z.number().int().min(0),
      nextAttemptAt: z.string().optional(),
    }),
  ),
  defineEvent(
    'JourneyWebhookCallFinished',
    z.object({
      callId: Id,
      ok: z.boolean(),
      attempts: z.number().int().min(0),
      httpStatus: z.number().int().optional(),
    }),
  ),
  defineEvent(
    'JourneyHookTriggerCreated',
    z.object({
      triggerId: Id,
      journeyId: Id,
      orgId: Id,
      projectId: Id,
      purpose: z.enum(['start', 'resume']),
      name: z.string().min(1).max(120),
      tokenHash: z.string().min(1),
      secretEnc: z.string().min(1),
      scheme: z.enum(['guildwise', 'body_sha256']),
      mapping: HookMappingSchema,
      onNoMatch: z.enum(['create', 'refuse']),
      by: Id,
    }),
  ),
  defineEvent(
    'JourneyHookTriggerUpdated',
    z.object({
      triggerId: Id,
      name: z.string().min(1).max(120).optional(),
      scheme: z.enum(['guildwise', 'body_sha256']).optional(),
      mapping: HookMappingSchema.optional(),
      onNoMatch: z.enum(['create', 'refuse']).optional(),
    }),
  ),
  defineEvent(
    'JourneyHookTriggerRotated',
    z.object({ triggerId: Id, tokenHash: z.string().min(1), secretEnc: z.string().min(1) }),
  ),
  defineEvent('JourneyHookTriggerDisabled', z.object({ triggerId: Id })),
  defineEvent(
    'JourneyStartedByHook',
    z.object({ triggerId: Id, instanceId: Id, recordId: Id, recordMatched: z.boolean() }),
  ),
  defineEvent(
    'JourneyStartedByForm',
    z.object({ formId: Id, submissionId: Id, instanceId: Id, recordId: Id }),
  ),
  /**
   * Someone (a member at a gate, or the agent of a shift) listed, viewed, downloaded or was given a copy of the form
   * submission that started the run, or was refused. Ids and outcome only: never an answer, a file name or a path.
   */
  defineEvent(
    'FormSubmissionOpened',
    z.object({
      submissionId: Id,
      instanceId: Id,
      waitId: Id.optional(),
      stepId: z.string().max(60).optional(),
      shiftId: Id.optional(),
      fileId: z
        .string()
        .regex(/^[0-9a-f]{32}$/)
        .optional(),
      fieldId: z.string().max(60).optional(),
      action: z.enum(FORM_SUBMISSION_OPEN_ACTIONS),
      outcome: z.enum(FORM_SUBMISSION_OPEN_OUTCOMES),
    }),
  ),
  // Send a message steps. Ids, codes and the masked address only: never the address, an answer or the text.
  defineEvent(
    'JourneyMessageCreated',
    z.object({
      messageId: Id,
      instanceId: Id,
      journeyId: Id,
      visit: Visit,
      stepId: z.string().min(1),
      mode: MessageMode,
      idemKey: z.string().min(1).max(200),
      status: z.enum(['review', 'queued', 'failed']),
      maskedTo: z.string().max(80).optional(),
      failReason: z.enum(['no_address', 'missing_answer']).optional(),
      deskItemId: Id.optional(),
    }),
  ),
  defineEvent('JourneyMessageApproved', z.object({ messageId: Id, by: Id })),
  defineEvent(
    'JourneyMessageStopped',
    z.object({
      messageId: Id,
      by: Id.optional(),
      reason: z.enum(['person', 'run_cancelled', 'run_moved']).default('person'),
    }),
  ),
  defineEvent(
    'JourneyMessageHeld',
    z.object({ messageId: Id, reason: MessageHoldReason, until: z.string() }),
  ),
  defineEvent(
    'JourneyMessageClaimed',
    z.object({ messageId: Id, try: z.number().int().min(1), at: z.string() }),
  ),
  defineEvent(
    'JourneyMessageRetry',
    z.object({
      messageId: Id,
      try: z.number().int().min(1),
      nextAttemptAt: z.string(),
      smtpCode: z.number().int().optional(),
    }),
  ),
  defineEvent(
    'JourneyMessageSent',
    z.object({
      messageId: Id,
      instanceId: Id,
      visit: Visit,
      stepId: z.string().min(1),
      mode: MessageMode,
      result: z.enum(['accepted', 'refused', 'unknown']),
      smtpCode: z.number().int().optional(),
      smtpStatus: z.string().max(20).optional(),
      maskedTo: z.string().max(80).optional(),
      approvedBy: Id.optional(),
    }),
  ),
  defineEvent(
    'JourneyMessageFailed',
    z.object({
      messageId: Id,
      reason: z.enum([
        'run_limit',
        'no_address',
        'missing_answer',
        'mail_not_configured',
        'no_reply_address',
      ]),
    }),
  ),
] as const;
