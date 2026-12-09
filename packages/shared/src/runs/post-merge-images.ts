import { z } from 'zod';
import { isSafeRelativeDir } from './plan.ts';

/**
 * The images a merge may change, built by the post-merge run (no push, no tag) and checked for weight and size. Owner
 * confirmed settings (`integration_tests.images`), next to the suites; generic per project.
 */

/** A runner that announces it builds images in a post-merge run. */
export const POST_MERGE_IMAGES_CAPABILITY = 'post-merge-images:1';
export const POST_MERGE_IMAGES_MAX = 10;

const RelPath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((p) => isSafeRelativeDir(p), 'the path must be relative and stay inside the repository');

export const PostMergeImageNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.\-/]*$/, 'use letters, digits, spaces and "_ . - /"');

export const ImageCheckSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  /** A repository file, run inside the built image: `<shell> /aom-check/<script> <args…>`. */
  script: RelPath,
  args: z.array(z.string().max(500)).max(20).default([]),
  /** Repository files the script reads, mounted read-only at /aom-check/<path>. */
  files: z.array(RelPath).max(5).default([]),
  shell: z.enum(['sh', 'bash']).default('sh'),
  timeoutMin: z.number().int().min(1).max(60).default(15),
});
export type ImageCheck = z.infer<typeof ImageCheckSchema>;

export const ImageSourceSchema = z.discriminatedUnion('from', [
  z.object({
    from: z.literal('dockerfile'),
    dockerfile: RelPath.default('Dockerfile'),
    context: RelPath.default('.'),
    target: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .optional(),
    buildArgs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.string().max(500)).default({}),
    /** Named build contexts: repository folders only (never docker-image://, URLs or git refs). */
    buildContexts: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), RelPath).default({}),
  }),
  z.object({
    from: z.literal('compose'),
    file: RelPath,
    service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
  }),
]);
export type ImageSource = z.infer<typeof ImageSourceSchema>;

const PostMergeImageBase = z.object({
  /** The "suite" name in results and in the bug card fingerprint. Unique across suites and images. */
  name: PostMergeImageNameSchema,
  repoId: z.uuid(),
  source: ImageSourceSchema,
  /** Globs that replace the automatic change detection when set. */
  paths: z.array(z.string().max(300)).max(50).optional(),
  maxSizeMb: z.number().int().min(1).max(200_000).optional(),
  /** The Docker root must have this much room before the build starts. */
  minFreeGb: z.number().int().min(1).max(2000).default(10),
  timeoutMin: z.number().int().min(5).max(180).default(60),
  checks: z.array(ImageCheckSchema).max(5).default([]),
  confirmed: z.boolean().default(true),
});
export const PostMergeImageSchema = PostMergeImageBase.superRefine((v, ctx) => {
  if (v.source.from === 'compose')
    ctx.addIssue({
      code: 'custom',
      path: ['source', 'from'],
      message:
        'compose services are not built by this runner yet: describe the image as a Dockerfile (with its context and build args)',
    });
});
export type PostMergeImage = z.infer<typeof PostMergeImageSchema>;

/** An image as sent to a runner: with the commit its change range starts at (null: the runner uses HEAD^1). */
export const PostMergeImageJobSchema = PostMergeImageBase.extend({
  sinceSha: z.string().max(64).nullable().default(null),
});
export type PostMergeImageJob = z.infer<typeof PostMergeImageJobSchema>;

/** The confirmed images of one repository. */
export const postMergeImages = (s: { images?: PostMergeImage[] }, repoId: string): PostMergeImage[] =>
  (s.images ?? []).filter((i) => i.confirmed && i.repoId === repoId).slice(0, POST_MERGE_IMAGES_MAX);

/** The time an image's build and checks may take, for the run's deadline. */
export const imageBudgetMs = (i: Pick<PostMergeImage, 'timeoutMin' | 'checks'>): number =>
  (i.timeoutMin + i.checks.reduce((a, c) => a + c.timeoutMin, 0)) * 60_000;

export const PostMergeImageOutcomeSchema = z.enum(['passed', 'failed', 'could_not_run', 'skipped']);
export type PostMergeImageOutcome = z.infer<typeof PostMergeImageOutcomeSchema>;
