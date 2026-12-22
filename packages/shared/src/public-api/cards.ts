import { z } from 'zod';
import type { CreateCardRequest, PatchCardRequest } from '../api/cards.ts';
import { MOCK_FIELD_KEYS } from '../cards/fields.ts';
import { CardType } from '../cards/types.ts';
import { CARD_GOVERNANCE_FIELDS } from './never-list.ts';

/**
 * Card and comment writes through the public API (API-1 section 8.2): `POST /api/v1/cards`, `PATCH /api/v1/cards/{card}`
 * and `POST /api/v1/cards/{card}/comments`. The public body uses API-1's names for the six text fields and a `fields`
 * object for every other workflow field; the server maps it onto the web's card requests and runs the same commands.
 */

/** Public name -> internal card field (the same names as `PublicCard`). */
export const PUBLIC_TEXT_FIELDS = Object.freeze({
  description: 'context',
  requirements: 'requirements',
  acceptanceCriteria: 'acceptanceCriteria',
  affectedAreas: 'affectedAreas',
  constraints: 'constraints',
  testPlan: 'testPlan',
} as const);
export type PublicTextField = keyof typeof PUBLIC_TEXT_FIELDS;
const TEXT_KEYS = Object.keys(PUBLIC_TEXT_FIELDS) as PublicTextField[];

/**
 * Internal field keys a key never writes inside `fields`: mock runtime fields, regression and deploy internals, ledger
 * and document links, the integration tests switch (a flag of its own) and the six text fields (they have public names).
 */
export const NOT_PUBLIC_FIELDS: ReadonlySet<string> = new Set([
  ...MOCK_FIELD_KEYS,
  'platform',
  'suiteBranch',
  'targetUrl',
  'deployTarget',
  'linkedLedgerIds',
  'linkedDocIds',
  'integrationTests',
  ...Object.values(PUBLIC_TEXT_FIELDS),
]);

// The governance keys are in the schema only so the never-list check sees them: the route schema runs before the
// never-list, and a strict schema without them would answer 400 instead of `never_by_key`.
const governanceShape = Object.fromEntries(
  Object.keys(CARD_GOVERNANCE_FIELDS).map((k) => [k, z.unknown().optional()]),
) as Record<string, z.ZodOptional<z.ZodUnknown>>;

const text = z.string().max(20_000);
const writable = {
  description: text.nullable().optional(),
  requirements: text.nullable().optional(),
  acceptanceCriteria: z.array(z.string().max(2000)).max(100).nullable().optional(),
  affectedAreas: text.nullable().optional(),
  constraints: text.nullable().optional(),
  testPlan: text.nullable().optional(),
  fields: z.record(z.string().min(1).max(80), z.unknown()).optional(),
  priority: z.number().int().min(1).max(9).optional(),
  docsNeeded: z.boolean().optional(),
  designNeeded: z.boolean().optional(),
  investigationOnly: z.boolean().optional(),
  mergeMainFirst: z.boolean().nullable().optional(),
  dependencies: z.array(z.uuid()).max(50).optional(),
};

export const PublicCreateCardRequestSchema = z
  .object({
    projectId: z.uuid(),
    title: z.string().min(1).max(300),
    type: CardType.default('feature'),
    workflowKey: z.string().min(1).max(120).optional(),
    repoId: z.uuid().optional(),
    findRepo: z.boolean().optional(),
    specify: z.boolean().optional(),
    ...writable,
    ...governanceShape,
  })
  .strict();

export const PublicPatchCardRequestSchema = z
  .object({
    title: z.string().min(1).max(300).optional(),
    repoId: z.uuid().nullable().optional(),
    integrationTests: z.boolean().optional(),
    ...writable,
    ...governanceShape,
  })
  .strict();

export const PublicCommentRequestSchema = z.object({ body: z.string().min(1).max(20_000) }).strict();

interface Writable {
  description?: string | null | undefined;
  requirements?: string | null | undefined;
  acceptanceCriteria?: string[] | null | undefined;
  affectedAreas?: string | null | undefined;
  constraints?: string | null | undefined;
  testPlan?: string | null | undefined;
  fields?: Record<string, unknown> | undefined;
  priority?: number | undefined;
  docsNeeded?: boolean | undefined;
  designNeeded?: boolean | undefined;
  investigationOnly?: boolean | undefined;
  mergeMainFirst?: boolean | null | undefined;
  dependencies?: string[] | undefined;
}

export interface PublicCreateCardRequest extends Writable {
  projectId: string;
  title: string;
  type: CardType;
  workflowKey?: string | undefined;
  repoId?: string | undefined;
  findRepo?: boolean | undefined;
  specify?: boolean | undefined;
}

export interface PublicPatchCardRequest extends Writable {
  title?: string | undefined;
  repoId?: string | null | undefined;
  integrationTests?: boolean | undefined;
}

export interface PublicCommentRequest {
  body: string;
}

/** `POST /api/v1/cards` answer. */
export interface PublicCreateCardResponse<Card = unknown> {
  card: Card;
  /** The card left the draft column (`specify` was asked and nothing required was missing). */
  specified: boolean;
  /** `specify` was asked but these required fields are missing: the card stays a draft. */
  missing?: string[];
}

/** The `fields` keys that are not public (refused with 400 before any command runs). */
export function notPublicFieldsOf(fields: Record<string, unknown> | undefined): string[] {
  return Object.keys(fields ?? {}).filter((k) => NOT_PUBLIC_FIELDS.has(k));
}

/** `'card_governance'` when `fields` carries a governance key (top-level keys are the operation's forbiddenFields). */
export function governanceInFields(body: unknown): 'card_governance' | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const fields = (body as { fields?: unknown }).fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  return Object.keys(fields).some((k) => Object.hasOwn(CARD_GOVERNANCE_FIELDS, k)) ? 'card_governance' : null;
}

/** The workflow fields of a public body: `fields` plus the text fields under their internal names (absent dropped). */
function internalFields(body: Writable): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(body.fields ?? {}) };
  for (const k of TEXT_KEYS) if (body[k] !== undefined) out[PUBLIC_TEXT_FIELDS[k]] = body[k];
  return out;
}

const defined = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** The web's create request for a public one. Never sets the completion action, an interest or a mock field. */
export function toInternalCreate(body: PublicCreateCardRequest): CreateCardRequest {
  // A text field sent as null on create means "empty": it is simply not set.
  const fields = Object.fromEntries(Object.entries(internalFields(body)).filter(([, v]) => v !== null));
  return {
    projectId: body.projectId,
    title: body.title,
    cardType: body.type,
    fields,
    ...defined({
      repoId: body.repoId,
      workflowKey: body.workflowKey,
      findRepo: body.findRepo,
      specify: body.specify,
      priority: body.priority,
      docsNeeded: body.docsNeeded,
      designNeeded: body.designNeeded,
      investigationOnly: body.investigationOnly,
      mergeMainFirst: body.mergeMainFirst,
      dependencies: body.dependencies,
    }),
  } as CreateCardRequest;
}

/** The web's patch request for a public one. A text field sent as null is removed (as on the web); absent stays absent. */
export function toInternalPatch(body: PublicPatchCardRequest): PatchCardRequest {
  const fields = internalFields(body);
  return {
    ...defined({
      title: body.title,
      repoId: body.repoId,
      integrationTests: body.integrationTests,
      priority: body.priority,
      docsNeeded: body.docsNeeded,
      designNeeded: body.designNeeded,
      investigationOnly: body.investigationOnly,
      mergeMainFirst: body.mergeMainFirst,
      dependencies: body.dependencies,
    }),
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  } as PatchCardRequest;
}

/** What text from outside a public body writes: the internal field keys with a value, and whether it sets the title. */
export function outsideFieldsOf(body: Writable & { title?: string | undefined }): {
  fields: string[];
  title: boolean;
} {
  const fields = Object.entries(internalFields(body))
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k]) => k)
    .sort();
  return { fields, title: typeof body.title === 'string' };
}
