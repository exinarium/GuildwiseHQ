import fs from 'node:fs';
import path from 'node:path';
import { type FindingSeverity, ReviewerFindingSchema } from '@aom/shared';
import { z } from 'zod';

export const SEEDED_CATEGORIES = ['edge-case', 'weak-test', 'cross-module', 'security'] as const;
export type SeededCategory = (typeof SEEDED_CATEGORIES)[number];
export type Category = SeededCategory | 'clean';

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

const base = {
  id: z.string().regex(/^(edge|test|cross|sec|clean)-\d{2}$/),
  title: z.string().min(1),
  card: RelPath,
  change: RelPath,
};

const seeded = {
  ...base,
  defect: LocationSchema,
  expectedFinding: z.string().min(40),
  minSeverity: SeveritySchema,
  match: MatchRuleSchema,
  samples: z.object({ caught: ReviewerFindingSchema, wrongReason: ReviewerFindingSchema }).strict(),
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

export const MANIFEST_FILE = 'manifest.json';

/** The raw manifest JSON (not validated). */
export function readManifestJson(root: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8'));
}

/** The parsed manifest; throws a ZodError when it does not match the schema. */
export function loadManifest(root: string): Manifest {
  return ManifestSchema.parse(readManifestJson(root));
}
