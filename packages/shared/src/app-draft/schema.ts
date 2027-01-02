/**
 * The app draft (Describe an app): the existing form and journey definitions plus a thin wrapper for the open questions
 * and the wishes today's journeys cannot do. There is no second format: both parts go to the existing create commands.
 */
import { z } from 'zod';
import { FormDefinitionSchema } from '../forms/schema.ts';
import { JourneyDefinitionSchema, StepIdSchema } from '../journeys/schema.ts';
import { JourneyApproverSchema } from '../journeys/steps-wait.ts';

export const CANNOT_DO_YET = 'Guildwise cannot do this part yet';

/** What journeys cannot do today and the nearest thing that works. Kept true to the journey schema (see the tests). */
export const APP_DRAFT_LIMITS = {
  form_answer_condition: {
    what: 'A step cannot choose its path from a form answer.',
    nearest: 'Let every request go through the extra approval step, or let the approver decide.',
  },
  manager_of_person: {
    what: 'An approver cannot be "the manager of this person".',
    nearest: 'Name one member, or use the Owner, the Admins or the project owner.',
  },
  calendar: {
    what: 'There is no calendar step.',
    nearest: 'Add a web hook step in the journey designer that calls your calendar tool.',
  },
  messaging: {
    what: 'There is no step that sends a chat message.',
    nearest: 'Add a web hook step in the journey designer that calls your chat tool.',
  },
  data_table: {
    what: 'There is no data table.',
    nearest: 'The answers are kept in the storage folder of the form. A web hook step can send them on.',
  },
} as const;
export type AppDraftLimit = keyof typeof APP_DRAFT_LIMITS;
export const APP_DRAFT_LIMIT_KEYS = Object.keys(APP_DRAFT_LIMITS) as AppDraftLimit[];

const Wish = z.string().trim().min(1).max(200);
export const CannotDoSchema = z.discriminatedUnion('limit', [
  z.strictObject({ limit: z.literal('form_answer_condition'), wish: Wish }),
  z.strictObject({ limit: z.literal('manager_of_person'), wish: Wish }),
  z.strictObject({ limit: z.literal('calendar'), wish: Wish }),
  z.strictObject({ limit: z.literal('messaging'), wish: Wish }),
  z.strictObject({ limit: z.literal('data_table'), wish: Wish }),
  z.strictObject({ limit: z.literal('other'), wish: Wish, nearest: Wish }),
]);
export type CannotDo = z.infer<typeof CannotDoSchema>;

/** The nearest thing that works for a note, from the catalogue or the model's own words (limit `other`). */
export const cannotDoNearest = (c: CannotDo): string =>
  c.limit === 'other' ? c.nearest : APP_DRAFT_LIMITS[c.limit].nearest;

export const AppDraftQuestionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('approver'),
    key: z.string().max(80),
    stepId: StepIdSchema,
    text: z.string().max(300),
  }),
  z.strictObject({
    kind: z.literal('workflow'),
    key: z.string().max(80),
    stepId: StepIdSchema,
    text: z.string().max(300),
  }),
  z.strictObject({ kind: z.literal('storage'), key: z.literal('storage'), text: z.string().max(300) }),
  z.strictObject({
    kind: z.literal('text'),
    key: z.string().regex(/^text:[a-z0-9_]{1,40}$/),
    text: z.string().max(300),
    stepId: StepIdSchema.optional(),
  }),
]);
export type AppDraftQuestion = z.infer<typeof AppDraftQuestionSchema>;

export const AppDraftSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  summary: z.string().max(500).default(''),
  form: FormDefinitionSchema,
  journey: JourneyDefinitionSchema,
  questions: z.array(AppDraftQuestionSchema).max(12),
  cannotDo: z.array(CannotDoSchema).max(8),
});
export type AppDraft = z.infer<typeof AppDraftSchema>;

export const AppDraftAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approver'), approver: JourneyApproverSchema }),
  z.strictObject({ kind: z.literal('workflow'), workflowKey: z.string().min(1).max(130) }),
  z.strictObject({ kind: z.literal('storage'), connectionId: z.uuid() }),
  z.strictObject({ kind: z.literal('text'), text: z.string().trim().min(1).max(500) }),
]);
export type AppDraftAnswer = z.infer<typeof AppDraftAnswerSchema>;
export type AppDraftAnswers = Record<string, AppDraftAnswer>;
