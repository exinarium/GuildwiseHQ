import { z } from 'zod';

/** The ages a game from an upload is made for. */
export const PLAN_AGE_BANDS = ['5_under', '6_8', '9_11'] as const;
export type PlanAgeBand = (typeof PLAN_AGE_BANDS)[number];

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const int = z.number().int().min(0);

/**
 * The accepted files of a web-game upload (APP-4 card 2), frozen at start. `parts` are the stored parts (a loose file
 * or a zip; `path` is the stored name, a string only, never a path on disk); `files` are the accepted files with the
 * part they come from and the digest recorded when they were checked.
 */
export const BootstrapUploadSchema = z
  .strictObject({
    uploadId: z.uuid(),
    game: z.number().int().min(0).max(19).nullable(),
    ageBand: z.enum(PLAN_AGE_BANDS),
    parts: z
      .array(z.strictObject({ n: int, path: z.string().min(1).max(240), size: int, sha256: SHA256 }))
      .min(1)
      .max(2000),
    files: z
      .array(z.strictObject({ part: int, path: z.string().min(1).max(240), size: int, sha256: SHA256 }))
      .min(1)
      .max(2000),
  })
  .superRefine((u, ctx) => {
    const ns = new Set(u.parts.map((p) => p.n));
    if (ns.size !== u.parts.length)
      ctx.addIssue({ code: 'custom', path: ['parts'], message: 'parts repeat' });
    u.files.forEach((f, i) => {
      if (!ns.has(f.part))
        ctx.addIssue({ code: 'custom', path: ['files', i, 'part'], message: 'unknown part' });
    });
  });
export type BootstrapUpload = z.infer<typeof BootstrapUploadSchema>;
