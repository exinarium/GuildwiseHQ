import { describe, expect, it } from 'vitest';
import {
  ACTION_CLASSES,
  ApproveDocParamsSchema,
  CEO_ACTIONS,
  CeoRpcSchema,
  CLASS_LABEL,
  CommandPayloadSchemas,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  DocumentDtoSchema,
  DomainEventSchema,
  evaluatePolicy,
  FileDocParamsSchema,
  OWNER_RESERVED_KEYS,
  VAULT_REMOVE_CAPABILITY,
  VaultRemoveCommandSchema,
} from '../src/index.ts';

const P = DEFAULT_CEO_POLICY;
const ID = '3f0c6a4e-1b2d-4c5e-8f90-123456789abc';
const SHA = 'a'.repeat(64);
const ev = (type: string, payload: unknown) => DomainEventSchema.safeParse({ type, payload });

describe('the document policy classes', () => {
  it('lists both classes with labels and the card defaults: file decide, approve recommend', () => {
    expect(ACTION_CLASSES).toContain('document.file');
    expect(ACTION_CLASSES).toContain('document.approve');
    expect(CLASS_LABEL['document.approve']).toBe('Approve documents the team files');
    expect(P.classes['document.file']?.mode).toBe('decide');
    expect(P.classes['document.approve']?.mode).toBe('recommend');
    expect(CEO_ACTIONS).toContain('file-doc');
    expect(CEO_ACTIONS).toContain('approve-doc');
    expect(OWNER_RESERVED_KEYS as readonly string[]).not.toContain('document.approve');
  });

  it('approve recommends by default, also from a wake, and allows under decide', () => {
    expect(evaluatePolicy(P, 'document.approve', { confidence: 0.9 }).verdict).toBe('recommend');
    const decide = clonePolicy(P);
    decide.classes['document.approve'] = { mode: 'decide' };
    expect(evaluatePolicy(decide, 'document.approve', { confidence: 0.9 }).verdict).toBe('allow');
    // A filed document is outside text: under decide a wake still approves (the owner opted in).
    expect(
      evaluatePolicy(decide, 'document.approve', { confidence: 0.9, untrustedOrigin: true }).verdict,
    ).toBe('allow');
    // Below the minimum confidence it only recommends.
    expect(evaluatePolicy(decide, 'document.approve', { confidence: 0.1 }).verdict).toBe('recommend');
  });

  it('filing is decided by default', () => {
    expect(evaluatePolicy(P, 'document.file', { confidence: 0.9 }).verdict).toBe('allow');
  });
});

describe('document filing and approval schemas', () => {
  it('file_doc_begin carries no bytes and needs a sha256', () => {
    const ok = CeoRpcSchema.safeParse({
      op: 'file_doc_begin',
      name: 'a.md',
      size: 3,
      sha256: SHA,
      title: 'T',
      card: 'GWP-1',
    });
    expect(ok.success).toBe(true);
    expect(
      CeoRpcSchema.safeParse({ op: 'file_doc_begin', name: 'a.md', size: 3, sha256: 'x', title: 'T' })
        .success,
    ).toBe(false);
    expect(CeoRpcSchema.safeParse({ op: 'show', kind: 'document', ref: ID }).success).toBe(true);
  });

  it('file-doc and approve-doc params are strict', () => {
    expect(
      FileDocParamsSchema.parse({ staged: ID, title: 'T', tags: ['gw2'], project: 'GWP' }),
    ).toMatchObject({
      staged: ID,
      tags: ['gw2'],
    });
    expect(FileDocParamsSchema.safeParse({ staged: ID, title: 'T', contentBase64: 'AAAA' }).success).toBe(
      false,
    );
    expect(ApproveDocParamsSchema.parse({ doc: ID, why: 'clear design doc' }).verdict).toBe('approve');
    expect(ApproveDocParamsSchema.safeParse({ doc: ID, verdict: 'maybe', why: 'x x x' }).success).toBe(false);
    expect(ApproveDocParamsSchema.safeParse({ doc: ID, why: 'no' }).success).toBe(false);
  });

  it('vault.remove is a runner command with a capability and 1 to 10 paths', () => {
    expect(VAULT_REMOVE_CAPABILITY).toBe('vault-remove:1');
    const cmd = { vaultId: ID, paths: ['projects/gwp/docs/a.md'], commitMessage: 'docs: withdraw a' };
    expect(VaultRemoveCommandSchema.parse(cmd).push).toBe(true);
    expect(CommandPayloadSchemas['vault.remove'].safeParse(cmd).success).toBe(true);
    expect(VaultRemoveCommandSchema.safeParse({ ...cmd, paths: [] }).success).toBe(false);
  });

  it('events carry Ada provenance, the CEO action of a decision and the undo', () => {
    expect(
      ev('DocumentApprovalDecided', {
        docId: ID,
        decision: 'approved',
        by: { kind: 'agent', id: ID },
        ceoActionId: ID,
      }).success,
    ).toBe(true);
    expect(
      ev('DocumentCreated', {
        docId: ID,
        orgId: ID,
        kind: 'file',
        title: 'T',
        slug: 't',
        createdBy: null,
        filedBy: { kind: 'agent', agentId: ID, agentName: 'Ada', shiftId: ID, via: 'ceo_chat' },
        approval: 'awaiting',
      }).success,
    ).toBe(true);
    expect(
      ev('DocumentCeoRecommended', {
        docId: ID,
        verdict: 'reject',
        why: 'duplicate of the design doc',
        confidence: 0.8,
        agentId: ID,
        actionId: ID,
      }).success,
    ).toBe(true);
    expect(ev('DocumentCeoApprovalUndone', { docId: ID, actionId: ID, by: ID, version: 1 }).success).toBe(
      true,
    );
  });

  it('the DTO keeps the new fields optional (an owner upload has none of them)', () => {
    const base = {
      id: ID,
      orgId: ID,
      projectId: null,
      kind: 'file',
      title: 'T',
      slug: 't',
      status: 'approved',
      currentVersion: 1,
      approvedVersion: 1,
      sourceThreadIds: [],
      publishState: 'queued',
      publishedVersion: 1,
      vaultPath: null,
      createdBy: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    expect(DocumentDtoSchema.safeParse(base).success).toBe(true);
    expect(
      DocumentDtoSchema.safeParse({
        ...base,
        approval: { state: 'approved', ceoActionId: ID },
        ceoRecommendation: {
          verdict: 'approve',
          why: 'ok',
          confidence: 0.9,
          agentName: 'Ada',
          at: base.createdAt,
        },
        ownerDecides: true,
      }).success,
    ).toBe(true);
  });
});
