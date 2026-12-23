import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

const ev = <
  T extends
    | 'DocumentCreated'
    | 'DocumentVersionSaved'
    | 'DocumentStatusChanged'
    | 'DocumentPublishQueued'
    | 'DocumentTagsChanged'
    | 'DocumentApprovalDecided'
    | 'DocumentCeoRecommended'
    | 'DocumentCeoApprovalUndone'
    | 'DocumentCeoRejectionUndone'
    | 'DocumentVaultRemovalQueued',
>(
  e: StoredEvent,
) => e.event as EventOf<T>;

/** Documents and their versions. Every write uses the event's time, never now(), so a rebuild gives the same rows. */
export const documentProjectors: Record<string, Projector> = {
  DocumentCreated: async (tx, e) => {
    const p = ev<'DocumentCreated'>(e).payload;
    await exec(
      tx,
      `INSERT INTO documents (id, org_id, project_id, kind, title, slug, status, current_version, source_thread_ids, created_by, created_at, updated_at,
                              tags, file_name, file_content_type, file_size, file_sha256,
                              origin, filed_by_agent_id, filed_by_agent_name, filed_shift_id, card_id, card_ref,
                              filed_sha256, approval, vault_path_fixed, file_vault_path_fixed, filed_via)
       VALUES ($1,$2,$3,$4,$5,$6,'draft',0,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.docId,
        p.orgId,
        p.projectId ?? null,
        p.kind,
        p.title,
        p.slug,
        p.sourceThreadIds,
        p.createdBy,
        e.createdAt,
        p.tags ?? [],
        p.file?.name ?? null,
        p.file?.contentType ?? null,
        p.file?.size ?? null,
        p.file?.sha256 ?? null,
        p.origin ?? null,
        p.filedBy?.agentId ?? null,
        p.filedBy?.agentName ?? null,
        p.filedBy?.shiftId ?? null,
        p.card?.id ?? null,
        p.card?.ref ?? null,
        p.filedSha256 ?? null,
        p.approval ?? null,
        p.fixedPaths?.path ?? null,
        p.fixedPaths?.filePath ?? null,
        p.filedBy?.via ?? null,
      ],
    );
  },
  DocumentApprovalDecided: async (tx, e) => {
    const p = ev<'DocumentApprovalDecided'>(e).payload;
    await exec(
      tx,
      `UPDATE documents SET approval = $2, approval_by_kind = $3, approval_by_id = $4, approval_at = $5,
              approval_reason = $6, approval_ceo_action_id = $7, updated_at = $5,
              -- Approved again before a withdrawal reached the vault: the new publish rewrites the same paths.
              vault_remove_state = CASE WHEN $2 = 'approved' AND vault_remove_state = 'pending' THEN 'none'
                                        ELSE vault_remove_state END
        WHERE id = $1`,
      [p.docId, p.decision, p.by.kind, p.by.id, e.createdAt, p.reason ?? null, p.ceoActionId ?? null],
    );
  },
  DocumentCeoRecommended: async (tx, e) => {
    const p = ev<'DocumentCeoRecommended'>(e).payload;
    await exec(
      tx,
      `UPDATE documents SET ceo_recommendation = $2::jsonb
                || jsonb_build_object('agentName', (SELECT name FROM agents WHERE id = $4)), updated_at = $3
        WHERE id = $1`,
      [
        p.docId,
        JSON.stringify({
          verdict: p.verdict,
          why: p.why,
          confidence: p.confidence,
          agentId: p.agentId,
          actionId: p.actionId,
          at: e.createdAt,
        }),
        e.createdAt,
        p.agentId,
      ],
    );
  },
  // The owner undid Ada's approval: back to awaiting, out of the vault (removal pending), and only the owner decides it now.
  DocumentCeoApprovalUndone: async (tx, e) => {
    const p = ev<'DocumentCeoApprovalUndone'>(e).payload;
    await exec(
      tx,
      `UPDATE documents SET approval = 'awaiting', status = 'in_review',
              approval_by_kind = NULL, approval_by_id = NULL, approval_at = NULL, approval_reason = NULL,
              approval_ceo_action_id = NULL, approved_version = NULL, publish_state = 'none', publish_version = NULL,
              published_version = NULL, vault_path = NULL, owner_decides = true, vault_remove_state = 'pending',
              updated_at = $2
        WHERE id = $1`,
      [p.docId, e.createdAt],
    );
  },
  DocumentCeoRejectionUndone: async (tx, e) => {
    const p = ev<'DocumentCeoRejectionUndone'>(e).payload;
    await exec(
      tx,
      `UPDATE documents SET approval = 'awaiting', status = 'in_review',
              approval_by_kind = NULL, approval_by_id = NULL, approval_at = NULL, approval_reason = NULL,
              approval_ceo_action_id = NULL, owner_decides = true, updated_at = $2
        WHERE id = $1`,
      [p.docId, e.createdAt],
    );
  },
  DocumentVaultRemovalQueued: async (tx, e) => {
    const p = ev<'DocumentVaultRemovalQueued'>(e).payload;
    await exec(tx, `UPDATE documents SET vault_remove_state = 'queued', updated_at = $2 WHERE id = $1`, [
      p.docId,
      e.createdAt,
    ]);
  },
  DocumentTagsChanged: async (tx, e) => {
    const p = ev<'DocumentTagsChanged'>(e).payload;
    // The vault copy carries the tags, so an approved document owes the vault a new copy.
    await exec(
      tx,
      `UPDATE documents SET tags = $2::text[], updated_at = $3,
              publish_state = CASE WHEN status IN ('approved','handed_off') AND publish_version IS NOT NULL
                                   THEN 'pending' ELSE publish_state END
        WHERE id = $1`,
      [p.docId, p.tags, e.createdAt],
    );
  },
  DocumentVersionSaved: async (tx, e) => {
    const p = ev<'DocumentVersionSaved'>(e).payload;
    await exec(
      tx,
      `INSERT INTO document_versions (id, document_id, version, content, note, saved_by_kind, saved_by_id, event_seq, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (document_id, version) DO NOTHING`,
      [
        p.versionId,
        p.docId,
        p.version,
        p.content,
        p.note ?? null,
        p.savedBy.kind,
        p.savedBy.id,
        e.seq.toString(),
        e.createdAt,
      ],
    );
    await exec(
      tx,
      `UPDATE documents SET current_version = GREATEST(current_version, $2), title = COALESCE($3, title),
              source_thread_ids = COALESCE($4::uuid[], source_thread_ids), updated_at = $5
        WHERE id = $1`,
      [p.docId, p.version, p.title ?? null, p.sourceThreadIds ?? null, e.createdAt],
    );
    if (p.file)
      await exec(tx, `UPDATE documents SET file_size = $2, file_sha256 = $3 WHERE id = $1`, [
        p.docId,
        p.file.size,
        p.file.sha256,
      ]);
  },
  DocumentStatusChanged: async (tx, e) => {
    const p = ev<'DocumentStatusChanged'>(e).payload;
    // Approving owes the vault a copy of that version (`pending` until a `DocumentPublishQueued` says it was handed on).
    await exec(
      tx,
      `UPDATE documents SET status = $2,
              approved_version = CASE WHEN $2 = 'approved' THEN $3 WHEN $2 = 'draft' THEN NULL ELSE approved_version END,
              publish_state = CASE WHEN $2 = 'approved' THEN 'pending' ELSE publish_state END,
              publish_version = CASE WHEN $2 = 'approved' THEN $3 ELSE publish_version END,
              updated_at = $4
        WHERE id = $1`,
      [p.docId, p.to, p.version, e.createdAt],
    );
  },
  DocumentPublishQueued: async (tx, e) => {
    const p = ev<'DocumentPublishQueued'>(e).payload;
    // A newer approval (publish_version moved on) keeps the document pending.
    await exec(
      tx,
      `UPDATE documents SET published_version = $2, vault_id = $3, vault_path = $4,
              publish_state = CASE WHEN publish_version = $2 THEN 'queued' ELSE publish_state END,
              updated_at = $5
        WHERE id = $1`,
      [p.docId, p.version, p.vaultId, p.vaultPath, e.createdAt],
    );
  },
};
