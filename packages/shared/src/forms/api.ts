import { z } from 'zod';
import { FormDefinitionSchema } from './schema.ts';

export const FormStatusSchema = z.enum(['active', 'archived']);
export type FormStatus = z.infer<typeof FormStatusSchema>;

export const FormSummaryDtoSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  latestVersion: z.number().int(),
  status: FormStatusSchema,
  fieldCount: z.number().int(),
  updatedAt: z.string(),
  updatedByName: z.string().nullable(),
});
export type FormSummaryDto = z.infer<typeof FormSummaryDtoSchema>;

export const FormVersionInfoSchema = z.object({
  version: z.number().int(),
  savedAt: z.string(),
  savedByName: z.string().nullable(),
});
export type FormVersionInfo = z.infer<typeof FormVersionInfoSchema>;

export const FormDtoSchema = z.object({
  id: z.uuid(),
  status: FormStatusSchema,
  latestVersion: z.number().int(),
  definition: FormDefinitionSchema,
  versions: z.array(FormVersionInfoSchema),
});
export type FormDto = z.infer<typeof FormDtoSchema>;

export const FormVersionDtoSchema = z.object({
  formId: z.uuid(),
  version: z.number().int(),
  definition: FormDefinitionSchema,
  savedAt: z.string(),
  savedByName: z.string().nullable(),
});
export type FormVersionDto = z.infer<typeof FormVersionDtoSchema>;

/** The definition is checked by `validateFormDefinition` in the command (422 with the issues), not here. */
export const CreateFormRequestSchema = z.object({ definition: z.unknown() });
export type CreateFormRequest = z.infer<typeof CreateFormRequestSchema>;
export const SaveFormRequestSchema = z.object({
  baseVersion: z.number().int().min(1),
  definition: z.unknown(),
});
export type SaveFormRequest = z.infer<typeof SaveFormRequestSchema>;

export const FormLogoDtoSchema = z.object({ imageId: z.uuid(), url: z.string() });
export type FormLogoDto = z.infer<typeof FormLogoDtoSchema>;
export const formLogoUrl = (imageId: string): string => `/api/forms/logos/${imageId}`;

// ---------------------------------------------------------------------------------------- what a submission starts

/** "When someone fills in this form": only keep the answers, start a journey, or start a workflow (a card). */
export const FormStartTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('journey'), journeyId: z.uuid() }),
  z.object({
    kind: z.literal('workflow'),
    projectId: z.uuid(),
    workflowKey: z.string().min(1).max(100),
    cardType: z.string().min(1).max(60).optional(),
  }),
]);
export type FormStartTargetInput = z.infer<typeof FormStartTargetInputSchema>;

export const FORM_START_HOLD_CAUSES = [
  'limit',
  'setter_left',
  'target_off',
  'target_invalid',
  'failed',
] as const;
export type FormStartHoldCause = (typeof FORM_START_HOLD_CAUSES)[number];

export const FormStartDtoSchema = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({
      kind: z.literal('journey'),
      journeyId: z.uuid(),
      journeyName: z.string(),
      projectId: z.uuid(),
    }),
    z.object({
      kind: z.literal('workflow'),
      projectId: z.uuid(),
      projectName: z.string(),
      workflowKey: z.string(),
      /** The workflow's own name, when it can still be found. */
      workflowName: z.string().optional(),
      cardType: z.string(),
    }),
  ]),
  setBy: z.object({ userId: z.uuid(), name: z.string() }).nullable(),
  setAt: z.string().nullable(),
  /** The caller may change the setting (form writer and owner of the current target's project). */
  canChange: z.boolean(),
  limitPerHour: z.number().int(),
  held: z.array(z.object({ cause: z.enum(FORM_START_HOLD_CAUSES), count: z.number().int() })),
});
export type FormStartDto = z.infer<typeof FormStartDtoSchema>;
