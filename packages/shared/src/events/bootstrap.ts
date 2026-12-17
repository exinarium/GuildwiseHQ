import { z } from 'zod';
import { BootstrapErrorCodeSchema, BootstrapFactsSchema } from '../bootstrap/errors.ts';
import { BootstrapSpecSchema } from '../bootstrap/spec.ts';
import { BootstrapStepKeySchema } from '../bootstrap/steps.ts';
import { defineEvent, Id } from './define.ts';

/**
 * Bootstrap job events ("Start the project": eight steps as one job). Stream `bootstrap-<jobId>`. The projection keeps
 * `bootstrap_jobs` and `bootstrap_steps`. Facts are strict: codes and counts, never free text or a sign-in.
 */
export const bootstrapEvents = [
  defineEvent(
    'BootstrapJobStarted',
    z.object({
      jobId: Id,
      orgId: Id,
      projectId: Id,
      startedBy: Id,
      workstationId: Id,
      draftId: Id.nullable(),
      spec: BootstrapSpecSchema,
      notApplicable: z.array(BootstrapStepKeySchema),
    }),
  ),
  defineEvent(
    'BootstrapStepStarted',
    z.object({
      jobId: Id,
      step: BootstrapStepKeySchema,
      attempt: z.number().int().min(1),
      commandId: Id.optional(),
      envId: Id.optional(),
    }),
  ),
  defineEvent(
    'BootstrapStepDone',
    z.object({
      jobId: Id,
      step: BootstrapStepKeySchema,
      attempt: z.number().int().min(1),
      facts: BootstrapFactsSchema,
    }),
  ),
  defineEvent(
    'BootstrapStepFailed',
    z.object({
      jobId: Id,
      step: BootstrapStepKeySchema,
      attempt: z.number().int().min(1),
      code: BootstrapErrorCodeSchema,
      facts: BootstrapFactsSchema,
    }),
  ),
  defineEvent(
    'BootstrapStepNeedsYou',
    z.object({
      jobId: Id,
      step: BootstrapStepKeySchema,
      attempt: z.number().int().min(1),
      waitingOnDesk: z.number().int().min(0),
    }),
  ),
  defineEvent(
    'BootstrapStepRetried',
    z.object({ jobId: Id, step: BootstrapStepKeySchema, attempt: z.number().int().min(1), by: Id }),
  ),
  defineEvent('BootstrapStepSkipped', z.object({ jobId: Id, step: BootstrapStepKeySchema, by: Id })),
  defineEvent('BootstrapJobFinished', z.object({ jobId: Id })),
];
