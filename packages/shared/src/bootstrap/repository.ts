import { z } from 'zod';

export const BootstrapRepositorySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('github'),
    owner: z.string().max(100).nullable(),
    name: z.string().min(1).max(100),
  }),
  z.strictObject({ kind: z.literal('local'), name: z.string().min(1).max(100) }),
  z.strictObject({
    kind: z.literal('existing'),
    remote: z.string().min(1).max(300),
    name: z.string().min(1).max(200),
  }),
  z.strictObject({ kind: z.literal('none') }),
]);
export type BootstrapRepository = z.infer<typeof BootstrapRepositorySchema>;
