import { z } from 'zod';
import {
  DOCUMENT_MAX_TAGS,
  DOCUMENT_TAG_MAX,
  DocumentKindSchema,
  DocumentStatusSchema,
} from '../documents/index.ts';
import { defineEvent, Id } from './define.ts';

/** Documents (stream `document-<docId>`; project scope when the document has a project, else org scope). */
export const documentEvents = [
  defineEvent(
    'DocumentCreated',
    z.object({
      docId: Id,
      orgId: Id,
      projectId: Id.optional(),
      kind: DocumentKindSchema,
      title: z.string().min(1).max(200),
      slug: z.string().min(1).max(60),
      createdBy: Id.nullable(),
      sourceThreadIds: z.array(Id).max(20).default([]),
      tags: z.array(z.string().max(DOCUMENT_TAG_MAX)).max(DOCUMENT_MAX_TAGS).optional(),
      /** An uploaded file (its bytes are operational, not in the event). */
      file: z
        .object({
          name: z.string().min(1).max(200),
          contentType: z.string().min(1).max(200),
          size: z.number().int().min(1),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        })
        .optional(),
      /** Absent: authored or uploaded by a person (as always). `agent`: filed by a shift; `adopted`: found in the vault. */
      origin: z.enum(['agent', 'adopted', 'maintenance']).optional(),
      filedBy: z
        .object({
          kind: z.literal('agent'),
          agentId: Id,
          agentName: z.string().max(200),
          shiftId: Id.nullable(),
          /** Filed by the CEO (Ada): from her chat or a background shift. Absent: a shift that works a card. */
          via: z.enum(['ceo_chat', 'ceo_shift']).optional(),
        })
        .optional(),
      /** The card the document belongs to. */
      card: z.object({ id: Id, ref: z.string().min(1).max(40) }).optional(),
      /** `awaiting`: written to the vault only once a person approves it (`DocumentApprovalDecided`). */
      approval: z.literal('awaiting').optional(),
      /** The sha256 of the filed bytes (text documents too), to recognise the same file filed again. */
      filedSha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
      /** Adoption: the vault paths the document already has (kept as found, never renamed). */
      fixedPaths: z
        .object({
          path: z.string().min(1).max(500).optional(),
          filePath: z.string().min(1).max(500).optional(),
        })
        .optional(),
    }),
  ),
  /** A person (or, later, an agent allowed to) approved or rejected a document that was waiting for approval. */
  defineEvent(
    'DocumentApprovalDecided',
    z.object({
      docId: Id,
      decision: z.enum(['approved', 'rejected']),
      by: z.object({ kind: z.enum(['user', 'agent']), id: Id }),
      reason: z.string().max(500).optional(),
      /** The CEO action that decided it (Ada under policy decide): the report's Undo names it. */
      ceoActionId: Id.optional(),
    }),
  ),
  /** Ada's recommendation on a document waiting for approval (policy recommend): shown on the document, decided by the owner. */
  defineEvent(
    'DocumentCeoRecommended',
    z.object({
      docId: Id,
      verdict: z.enum(['approve', 'reject']),
      why: z.string().min(1).max(200),
      confidence: z.number().min(0).max(1),
      agentId: Id,
      actionId: Id,
    }),
  ),
  /** The owner undid Ada's approval: the document leaves the vault and waits for the owner's approval again. */
  defineEvent(
    'DocumentCeoApprovalUndone',
    z.object({ docId: Id, actionId: Id, by: Id, version: z.number().int().min(1) }),
  ),
  /** The owner undid Ada's rejection: the document waits for the owner's approval again. */
  defineEvent('DocumentCeoRejectionUndone', z.object({ docId: Id, actionId: Id, by: Id })),
  /** The vault copy (and stub) of a withdrawn document was handed to a workstation as a `vault.remove` command. */
  defineEvent(
    'DocumentVaultRemovalQueued',
    z.object({
      docId: Id,
      paths: z.array(z.string().min(1).max(500)).min(1).max(10),
      vaultId: Id,
      workstationId: Id,
      commandId: z.string().min(1).max(100),
    }),
  ),
  /** The whole set of tags (not a diff). */
  defineEvent(
    'DocumentTagsChanged',
    z.object({
      docId: Id,
      tags: z.array(z.string().max(DOCUMENT_TAG_MAX)).max(DOCUMENT_MAX_TAGS),
      by: Id.nullable(),
    }),
  ),
  /** A new version. `version` is assigned by the server (current + 1); the content is the whole document. */
  defineEvent(
    'DocumentVersionSaved',
    z.object({
      docId: Id,
      versionId: Id,
      version: z.number().int().min(1),
      content: z.string(),
      title: z.string().min(1).max(200).optional(),
      note: z.string().max(500).optional(),
      savedBy: z.object({
        kind: z.enum(['user', 'agent', 'persona', 'system']),
        id: z.string().max(80).nullable(),
      }),
      sourceThreadIds: z.array(Id).max(20).optional(),
      /** A file document's new bytes (operational, not in the event): the file the document holds from this version on. */
      file: z
        .object({ size: z.number().int().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
        .optional(),
    }),
  ),
  /** `version` is the version the change applies to (the approved one for `approved`). */
  defineEvent(
    'DocumentStatusChanged',
    z.object({
      docId: Id,
      from: DocumentStatusSchema,
      to: DocumentStatusSchema,
      version: z.number().int().min(1),
      by: Id.nullable(),
      note: z.string().max(500).optional(),
    }),
  ),
  /**
   * The vault copy of an approved version was handed to a workstation as a durable `vault.write` command (the command
   * queue retries delivery). Not appended while no vault or workstation exists: the document then stays `pending`.
   */
  defineEvent(
    'DocumentPublishQueued',
    z.object({
      docId: Id,
      version: z.number().int().min(1),
      vaultId: Id,
      vaultPath: z.string().min(1).max(500),
      workstationId: Id,
      commandId: z.string().min(1).max(100),
    }),
  ),
] as const;
