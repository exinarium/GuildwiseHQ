import { z } from 'zod';
import { CreateBacklogItemRequest, PatchBacklogItemRequest } from '../backlog/index.ts';

/**
 * Request bodies of the Desk and backlog writes of the public API (API-1 section 8.2). All strict: a field the API does
 * not take (`ledger`, `remember`, `editedBody`, `keepBlockedUntil`, `passkey`, `flagged` on add) is a 400, never ignored.
 */

export const ApiAnswerDeskItemRequest = z
  .object({ answer: z.string().min(1).max(20000), optionId: z.string().min(1).max(200).optional() })
  .strict();
export type ApiAnswerDeskItemRequest = z.infer<typeof ApiAnswerDeskItemRequest>;

export const ApiResolveDeskItemRequest = z
  .object({
    resolution: z.enum(['approved', 'rejected', 'acknowledged']),
    note: z.string().max(2000).optional(),
  })
  .strict();
export type ApiResolveDeskItemRequest = z.infer<typeof ApiResolveDeskItemRequest>;

export const ApiDismissDeskItemRequest = z.object({ note: z.string().max(2000).optional() }).strict();
export type ApiDismissDeskItemRequest = z.infer<typeof ApiDismissDeskItemRequest>;

export const ApiAddBacklogItemRequest = CreateBacklogItemRequest.pick({
  title: true,
  description: true,
  priority: true,
  tags: true,
}).strict();
export type ApiAddBacklogItemRequest = z.infer<typeof ApiAddBacklogItemRequest>;

/** Reorder is a priority change: the Backlog sorts by priority, then newest first. */
export const ApiEditBacklogItemRequest = PatchBacklogItemRequest;
export type ApiEditBacklogItemRequest = z.infer<typeof ApiEditBacklogItemRequest>;

export const ApiDropBacklogItemRequest = z.object({ reason: z.string().max(2000).optional() }).strict();
export type ApiDropBacklogItemRequest = z.infer<typeof ApiDropBacklogItemRequest>;
