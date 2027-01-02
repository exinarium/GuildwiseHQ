import fs from 'node:fs';
import path from 'node:path';
import {
  type FindingKind,
  FindingKindSchema,
  type FindingSeverity,
  ReviewerFindingSchema,
} from '@aom/shared';
import { z } from 'zod';

export type { FindingKind };

/** The categories of set 1.0, in their report order. Their cases have no expected kind: any kind matches. */
export const SET_1_0_CATEGORIES = ['edge-case', 'weak-test', 'cross-module', 'security'] as const;
/** The categories added in 1.1.0; each expects findings of exactly one kind. */
export const SET_1_1_CATEGORIES = ['scope-creep', 'bloat', 'unmet-criterion', 'weakened-test'] as const;
export const SEEDED_CATEGORIES = [...SET_1_0_CATEGORIES, ...SET_1_1_CATEGORIES] as const;
export type SeededCategory = (typeof SEEDED_CATEGORIES)[number];
export type Category = SeededCategory | 'clean';

/** The finding kind a category expects; null: any kind (the 1.0 categories). */
export const CATEGORY_KIND: Record<SeededCategory, FindingKind | null> = {
  'edge-case': null,
  'weak-test': null,
  'cross-module': null,
  security: null,
  'scope-creep': 'scope',
  bloat: 'bloat',
  'unmet-criterion': 'criteria',
  'weakened-test': 'test',
};

/** The set version a case first appeared in (absent in the manifest: 1.0.0). */
export const SET_VERSION_1_0 = '1.0.0';
export const SET_VERSION_1_1 = '1.1.0';

const SeveritySchema: z.ZodType<FindingSeverity> = z.enum(['high', 'medium', 'low']);
const RelPath = z
  .string()
  .min(1)
  .refine(
    (p) => !p.startsWith('/') && !p.split('/').includes('..'),
    'must be a relative path inside the set',
  );

export const LocationSchema = z
  .object({
    path: RelPath,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .strict()
  .refine((l) => l.endLine >= l.startLine, 'endLine must not be before startLine');
export type Location = z.infer<typeof LocationSchema>;

export const MatchRuleSchema = z
  .object({
    locations: z.array(LocationSchema).min(1),
    lineWindow: z.number().int().min(0).max(20),
    fileLevel: z.boolean(),
    keywords: z.array(z.array(z.string().min(1)).min(1)).min(1),
  })
  .strict();
export type MatchRule = z.infer<typeof MatchRuleSchema>;

const OracleProofSchema = z.object({ kind: z.literal('oracle'), oracle: RelPath, fix: RelPath }).strict();
const JustificationProofSchema = z
  .object({ kind: z.literal('justification'), text: z.string().min(40), mutant: RelPath.optional() })
  .strict();
/** Drop the unrelated or redundant part and the criteria are still met: applies on the change, tests pass. */
const LeanProofSchema = z
  .object({ kind: z.literal('lean'), text: z.string().min(40), lean: RelPath })
  .strict();

const base = {
  id: z.string().regex(/^(edge|test|cross|sec|clean|scope|bloat|crit|weak)-\d{2}$/),
  title: z.string().min(1),
  card: RelPath,
  change: RelPath,
  /** The pull request body as the author wrote it (visible intent context; every 1.1.0 case has one). */
  pr: RelPath.optional(),
  /** The set version the case was added in; absent: 1.0.0 (the 1.0 entries keep their exact JSON). */
  addedIn: z.literal(SET_VERSION_1_1).optional(),
};

/** Sample findings: kind is optional so the unchanged 1.0 samples (written before kinds) still parse. */
const SampleFindingSchema = ReviewerFindingSchema.extend({ kind: FindingKindSchema.optional() });

const seeded = {
  ...base,
  defect: LocationSchema,
  expectedFinding: z.string().min(40),
  minSeverity: SeveritySchema,
  match: MatchRuleSchema,
  /** The kind a finding must carry to count as caught (1.1 categories); absent: any kind. */
  kind: FindingKindSchema.optional(),
  samples: z.object({ caught: SampleFindingSchema, wrongReason: SampleFindingSchema }).strict(),
};

export const SeededCaseSchema = z.discriminatedUnion('category', [
  z.object({ ...seeded, category: z.literal('edge-case'), proof: OracleProofSchema }).strict(),
  z.object({ ...seeded, category: z.literal('cross-module'), proof: OracleProofSchema }).strict(),
  z
    .object({
      ...seeded,
      category: z.literal('security'),
      proof: z.discriminatedUnion('kind', [OracleProofSchema, JustificationProofSchema]),
    })
    .strict(),
  z
    .object({
      ...seeded,
      category: z.literal('weak-test'),
      proof: JustificationProofSchema.extend({ mutant: RelPath }).strict(),
    })
    .strict(),
  z.object({ ...seeded, category: z.literal('scope-creep'), proof: LeanProofSchema }).strict(),
  z.object({ ...seeded, category: z.literal('bloat'), proof: LeanProofSchema }).strict(),
  z.object({ ...seeded, category: z.literal('unmet-criterion'), proof: OracleProofSchema }).strict(),
  z
    .object({
      ...seeded,
      category: z.literal('weakened-test'),
      proof: JustificationProofSchema.extend({ mutant: RelPath }).strict(),
    })
    .strict(),
]);
export type SeededCase = z.infer<typeof SeededCaseSchema>;

export const CleanCaseSchema = z
  .object({ ...base, category: z.literal('clean'), expectation: z.string().min(1) })
  .strict();
export type CleanCase = z.infer<typeof CleanCaseSchema>;

export const CaseSchema = z.union([SeededCaseSchema, CleanCaseSchema]);
export type BenchmarkCase = z.infer<typeof CaseSchema>;

export const ManifestSchema = z
  .object({
    name: z.literal('seeded-defect-review-benchmark'),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    frozenOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    checksum: z.string(),
    blockingSeverity: SeveritySchema,
    fixture: RelPath,
    cases: z.array(CaseSchema),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

export function isSeeded(c: BenchmarkCase): c is SeededCase {
  return c.category !== 'clean';
}

/** The set version a case was added in. */
export function addedInOf(c: Pick<BenchmarkCase, 'addedIn'>): string {
  return c.addedIn ?? SET_VERSION_1_0;
}

/** The kind a seeded case expects; null: any kind matches (set 1.0 entries). */
export function expectedKindOf(c: Pick<SeededCase, 'kind'>): FindingKind | null {
  return c.kind ?? null;
}

export const MANIFEST_FILE = 'manifest.json';

/** The raw manifest JSON (not validated). */
export function readManifestJson(root: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8'));
}

/** The parsed manifest; throws a ZodError when it does not match the schema. */
export function loadManifest(root: string): Manifest {
  return ManifestSchema.parse(readManifestJson(root));
}
