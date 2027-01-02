import {
  type ApproveDocParams,
  ApproveDocParamsSchema,
  type CeoActionName,
  type FileDocParams,
  FileDocParamsSchema,
  normalizeDocumentTags,
  streamId,
} from '@aom/shared';
import { orgScope, projectScope } from '../commands/common.ts';
import { documentUrl, fileAgentDocumentIn } from '../commands/document-filing.ts';
import { decideDocumentApproval } from '../commands/documents.ts';
import { exec, one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { refuse, truncate } from './actions.ts';
import type { ActionDef, ActionEnv } from './types.ts';

const sameTags = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * `file-doc`: Ada files a document she staged (`aom ceo act file-doc --file ...`: the runner read and checked the file,
 * the server checked and staged its bytes). It enters Documents awaiting approval, like a shift's filed document.
 * No inverse: the owner rejects an unwanted filing in Documents.
 */
const fileDoc: ActionDef<FileDocParams> = {
  cls: 'document.file',
  schema: FileDocParamsSchema,
  auditRefusals: true,
  describe: (p, pr) => `File "${truncate(p.title, 80)}" in ${pr.data?.projectKey ?? 'the project'} documents`,
  async prepare(env, p) {
    const up = await one(
      env.ctx.pool,
      `SELECT u.*, s.expires_at AS staged_until, s.used_at, pr.key AS project_key, c.ref AS card_ref
         FROM document_uploads u
         LEFT JOIN document_staged_files s ON s.upload_id = u.id
         LEFT JOIN projects pr ON pr.id = u.project_id
         LEFT JOIN cards c ON c.id = u.card_id
        WHERE u.id = $1`,
      [p.staged],
    );
    if (!up || up.org_id !== env.orgId || up.purpose !== 'ceo_file' || up.agent_id !== env.agentId)
      return refuse('the staged file was not found: file it again with aom ceo act file-doc --file ...');
    const base = {
      subjectKind: 'project',
      subjectId: up.project_id as string,
      subjectLabel: `${truncate(up.title, 80)} (${up.project_key})`,
      data: { projectKey: up.project_key as string },
    };
    if (up.status === 'done' || up.used_at) return { ...base, refuse: 'this staged file was already filed' };
    if (up.status !== 'staged' || !up.staged_until)
      return { ...base, refuse: 'the staged file has no bytes: file it again' };
    if (new Date(up.staged_until) < env.now)
      return { ...base, refuse: 'the file expired; ask Ada to file it again' };
    // The ticket is what gets filed: params that disagree with it would describe something else.
    if (p.title.trim() !== up.title) return { ...base, refuse: 'the title differs from the staged file' };
    if (!sameTags(normalizeDocumentTags(p.tags), up.tags ?? []))
      return { ...base, refuse: 'the tags differ from the staged file' };
    if (p.card && String(p.card).toUpperCase() !== String(up.card_ref ?? '').toUpperCase())
      return { ...base, refuse: 'the card differs from the staged file' };
    if (p.project && String(p.project).toUpperCase() !== String(up.project_key).toUpperCase())
      return { ...base, refuse: 'the project differs from the staged file' };
    return base;
  },
  async execute(env, p) {
    const via = env.chatThreadId ? ('ceo_chat' as const) : ('ceo_shift' as const);
    const out = await withAppendTx(env.ctx.pool, async (tx) => {
      const up = await one(tx, 'SELECT * FROM document_uploads WHERE id=$1 FOR UPDATE', [p.staged]);
      if (!up || up.status !== 'staged') throw conflict('not_staged', 'this staged file was already filed');
      const staged = await one(tx, 'SELECT data FROM document_staged_files WHERE upload_id=$1', [up.id]);
      if (!staged) throw conflict('not_staged', 'the staged file has no bytes: file it again');
      const r = await fileAgentDocumentIn(env.ctx, tx, up, Buffer.from(staged.data), { via });
      // The bytes now live in the document: the staged copy goes (the ticket is done, so it cannot be filed again).
      await exec(tx, 'DELETE FROM document_staged_files WHERE upload_id=$1', [up.id]);
      return r;
    });
    const url = documentUrl(env.ctx, out.id);
    return {
      message:
        `Filed "${out.title}" in Documents, awaiting approval: ${url}. Now give your verdict: aom ceo act approve-doc ` +
        `--doc ${out.id} --verdict approve|reject --why "<one line>" --reason "..." --confidence 0.9`,
      result: { docId: out.id, state: 'awaiting', url, ...(out.existing ? { existing: true } : {}) },
    };
  },
};

function recommendedEvent(
  env: ActionEnv,
  d: { id: string; scope: AppendInput['scope'] },
  p: ApproveDocParams,
  confidence: number,
): AppendInput {
  return {
    streamId: streamId.document(d.id),
    event: {
      type: 'DocumentCeoRecommended',
      payload: {
        docId: d.id,
        verdict: p.verdict,
        why: p.why,
        confidence,
        agentId: env.agentId,
        actionId: env.actionId,
      },
    },
    actor: { kind: 'agent', id: env.agentId },
    scope: d.scope,
  };
}

/**
 * `approve-doc`: Ada's verdict on a document a shift (or she) filed. Under the policy `recommend` (the default) the
 * `recommend` hook records it on the document and the owner decides; under `decide` she approves or rejects it through
 * the owner's own path (`decideDocumentApproval`, then `publishDocument`) and the report offers Undo.
 */
const approveDoc: ActionDef<ApproveDocParams> = {
  cls: 'document.approve',
  undoable: true,
  schema: ApproveDocParamsSchema,
  auditRefusals: true,
  describe: (p, pr) => `${p.verdict === 'approve' ? 'Approve' : 'Reject'} document ${pr.subjectLabel}`,
  async prepare(env, p) {
    const d = await one(
      env.ctx.pool,
      `SELECT d.*, pr.key AS project_key FROM documents d LEFT JOIN projects pr ON pr.id = d.project_id
        WHERE d.id=$1 AND d.org_id=$2`,
      [p.doc, env.orgId],
    );
    if (!d) return refuse(`document ${p.doc} not found in this organization`);
    const base = {
      subjectKind: 'document',
      subjectId: d.id as string,
      subjectLabel: `"${truncate(d.title, 80)}" (${d.project_key ?? 'org'})`,
      data: { doc: d.id as string, projectId: d.project_id as string | null, orgId: d.org_id as string },
    };
    if (d.origin !== 'agent') return { ...base, refuse: 'documents you upload are never approved by Ada' };
    if (d.approval !== 'awaiting' || d.status !== 'in_review')
      return {
        ...base,
        refuse: `this document is not waiting for approval (it is ${d.approval ?? d.status})`,
      };
    if (d.owner_decides)
      return { ...base, refuse: 'the owner took this decision back; only the owner decides it now' };
    return base;
  },
  async recommend(env, p, prepared) {
    const scope = docScope(prepared.data);
    return {
      events: [recommendedEvent(env, { id: p.doc, scope }, p, recommendConfidence(env))],
      message:
        'Your recommendation is on the document; the owner approves or rejects it in Documents. This is a normal result; do not retry it another way.',
    };
  },
  async execute(env, p, prepared) {
    const decision = p.verdict === 'approve' ? 'approved' : 'rejected';
    const scope = docScope(prepared.data);
    const d = await decideDocumentApproval(
      env.ctx,
      { userId: env.owner.id, orgId: env.orgId, role: 'owner' },
      p.doc,
      decision,
      p.why,
      {
        by: { kind: 'agent', id: env.agentId },
        ceoActionId: env.actionId,
        extra: [recommendedEvent(env, { id: p.doc, scope }, p, recommendConfidence(env))],
      },
    );
    return {
      message: `${decision === 'approved' ? 'Approved' : 'Rejected'} "${d.title}"${decision === 'approved' ? ': it is being written to the vault' : ''}.`,
      result: { docId: p.doc, decision },
      inverse:
        decision === 'approved'
          ? {
              kind: 'inverse',
              action: 'unapprove-doc',
              params: { doc: p.doc, version: d.approvedVersion },
              preconditions: { approval: 'approved', version: d.approvedVersion },
              label: 'Take the approval back: remove it from the vault and put it back to awaiting approval',
            }
          : {
              kind: 'inverse',
              action: 'unreject-doc',
              params: { doc: p.doc },
              preconditions: { approval: 'rejected' },
              label: 'Put it back to awaiting approval',
            },
    };
  },
};

const recommendConfidence = (env: ActionEnv) => env.confidence ?? 1;

const docScope = (data: Record<string, any> | undefined): AppendInput['scope'] =>
  data?.projectId ? projectScope(data.orgId, data.projectId) : orgScope(data?.orgId);

export const ACTIONS9: Partial<Record<CeoActionName, ActionDef>> = {
  'file-doc': fileDoc,
  'approve-doc': approveDoc,
};
