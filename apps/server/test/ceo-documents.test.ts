import { createHash, randomUUID } from 'node:crypto';
import { streamId, VaultRemoveCommandSchema } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN } from './helpers/app.ts';
import { act, appoint, blockingQuestion, ceo, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** GWP-322: Ada files documents and decides the team's filed documents under the policy 'document approval'. */
let w: World;
let r: FakeRunner;
let shiftId: string;
let orgId: string;
let projectKey: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (
    await q(`SELECT id FROM organizations WHERE owner_user_id=$1 ORDER BY created_at LIMIT 1`, [w.owner.id])
  )[0]?.id as string;
  projectKey = (await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]?.key as string;
  r = await w.connectRunner({ capabilities: ['ceo:1', 'vault-remove:1'] });
  await w.t.req('POST', '/api/vaults', {
    cookie: w.owner.cookie,
    body: { kind: 'org', remoteUrl: 'git@example.test:srv/docs.git' },
  });
  await appoint(w);
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, 'vault-remove:1') WHERE workstation_id=$1
       AND NOT ('vault-remove:1' = ANY(capabilities))`,
    [w.workstationId],
  );
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
// biome-ignore lint/suspicious/noExplicitAny: response bodies
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) });
const put = (uploadId: string, body: Buffer) =>
  w.t.app.inject({
    method: 'PUT',
    url: `/api/runner/document-uploads/${uploadId}`,
    headers: { authorization: `Bearer ${w.runnerToken}`, 'content-type': 'application/octet-stream' },
    payload: body,
  });
const setMode = async (cls: string, mode: string) => {
  // biome-ignore lint/suspicious/noExplicitAny: the policy body
  const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
  pol.classes[cls].mode = mode;
  await ok(owner('PUT', '/api/ceo/policy', { policy: pol }));
};
// biome-ignore lint/suspicious/noExplicitAny: a document
const getDoc = async (id: string): Promise<any> =>
  (await ok<any>(owner('GET', `/api/documents/${id}`))).document;
const commands = (type: string) => r.of('command').filter((c) => c.command === type);

/** Ada files a Markdown text: begin, PUT (staged), then act file-doc. */
async function adaFiles(title: string, text: string) {
  const bytes = Buffer.from(text);
  const begin = await ceo(r, shiftId, {
    op: 'file_doc_begin',
    name: 'note.md',
    size: bytes.byteLength,
    sha256: sha(bytes),
    title,
    tags: ['gw2'],
    project: projectKey,
  });
  expect(begin.ok, JSON.stringify(begin)).toBe(true);
  const staged = await put(begin.result.uploadId, bytes);
  expect(staged.statusCode, staged.body).toBe(200);
  expect(staged.json()).toEqual({ staged: begin.result.uploadId });
  // Nothing is a document yet.
  expect((await q('SELECT count(*)::int AS n FROM documents WHERE title=$1', [title]))[0]!.n).toBe(0);
  const res = await act(r, shiftId, 'file-doc', {
    staged: begin.result.uploadId,
    title,
    tags: ['gw2'],
    project: projectKey,
  });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.result;
}

describe('the policy defaults', () => {
  it('document.file is decide and document.approve recommend, and reset restores them', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the policy body
    const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
    expect(pol.classes['document.file'].mode).toBe('decide');
    expect(pol.classes['document.approve'].mode).toBe('recommend');
  });
});

describe('Ada files and decides documents', () => {
  let docId: string;
  let decideActionId: string;

  it('files a document awaiting approval, provenance Ada, tags, nothing in the vault', async () => {
    const res = await adaFiles('Ada plan', '# Plan\n\nFile this.\n');
    expect(res.status).toBe('executed');
    docId = res.result.docId;
    const d = await getDoc(docId);
    expect(d).toMatchObject({
      status: 'in_review',
      origin: 'agent',
      tags: ['gw2'],
      approval: { state: 'awaiting' },
      filedBy: { name: 'Ada Prime' },
    });
    expect(d.filedBy.via).toBe('ceo_shift');
    expect(d.content).toBe('# Plan\n\nFile this.\n');
  });

  it('a staged file is filed once; a secret is refused at the PUT with nothing staged', async () => {
    const bytes = Buffer.from(`key AKIA${'A'.repeat(16)}\n`);
    const begin = await ceo(r, shiftId, {
      op: 'file_doc_begin',
      name: 'k.md',
      size: bytes.byteLength,
      sha256: sha(bytes),
      title: 'Keys',
      project: projectKey,
    });
    expect((await put(begin.result.uploadId, bytes)).statusCode).toBe(422);
    expect(
      (
        await q('SELECT count(*)::int AS n FROM document_staged_files WHERE upload_id=$1', [
          begin.result.uploadId,
        ])
      )[0]!.n,
    ).toBe(0);
  });

  it('under recommend her verdict is a recommendation on the document, no Desk item, no approval', async () => {
    const desk = (await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n;
    const res = await act(r, shiftId, 'approve-doc', { doc: docId, verdict: 'approve', why: 'a clear plan' });
    expect(res.result.status, JSON.stringify(res)).toBe('recommended');
    const d = await getDoc(docId);
    expect(d.approval.state).toBe('awaiting');
    expect(d.ceoRecommendation).toMatchObject({
      verdict: 'approve',
      why: 'a clear plan',
      agentName: 'Ada Prime',
    });
    expect((await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n).toBe(desk);
  });

  it('under decide she approves: published, approved by Ada, undoable in her report', async () => {
    await setMode('document.approve', 'decide');
    const before = commands('vault.write').length;
    const res = await act(
      r,
      shiftId,
      'approve-doc',
      { doc: docId, verdict: 'approve', why: 'a clear plan' },
      {
        key: 'approve-2',
      },
    );
    expect(res.result.status, JSON.stringify(res)).toBe('executed');
    decideActionId = res.result.actionId;
    const d = await getDoc(docId);
    expect(d.approval).toMatchObject({
      state: 'approved',
      by: { kind: 'agent', name: 'Ada Prime' },
      ceoActionId: decideActionId,
    });
    expect(commands('vault.write').length).toBe(before + 1);
    const a = (await q('SELECT inverse FROM ceo_actions WHERE id=$1', [decideActionId]))[0]!;
    expect(a.inverse).toMatchObject({ action: 'unapprove-doc' });
  });

  it('undo takes it out of the vault and back to awaiting; a second undo is rejected; only the owner decides now', async () => {
    const res = await owner('POST', `/api/ceo/actions/${decideActionId}/undo`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = await getDoc(docId);
    expect(d).toMatchObject({ status: 'in_review', approval: { state: 'awaiting' }, ownerDecides: true });
    expect(d.approval.by).toBeUndefined();
    const removes = commands('vault.remove');
    expect(removes.length).toBe(1);
    const cmd = VaultRemoveCommandSchema.parse(removes[0]!.payload);
    expect(cmd.paths.every((p) => p.includes('/docs/'))).toBe(true);
    const again = await owner('POST', `/api/ceo/actions/${decideActionId}/undo`);
    expect(again.status).toBe(409);
    const ada = await act(
      r,
      shiftId,
      'approve-doc',
      { doc: docId, verdict: 'approve', why: 'again please' },
      {
        key: 'approve-3',
      },
    );
    expect(ada.result.status).toBe('refused');
    expect(ada.result.message).toMatch(/only the owner decides/);
    await ok(owner('POST', `/api/documents/${docId}/approve`, {}));
    expect((await getDoc(docId)).approval.by.kind).toBe('user');
  });

  it('a rejection under decide can be undone back to awaiting', async () => {
    const res = await adaFiles('Ada draft', '# Draft\n');
    const id = res.result.docId;
    const rej = await act(r, shiftId, 'approve-doc', { doc: id, verdict: 'reject', why: 'not ready yet' });
    expect(rej.result.status).toBe('executed');
    expect((await getDoc(id)).approval.state).toBe('rejected');
    await ok(owner('POST', `/api/ceo/actions/${rej.result.actionId}/undo`));
    expect(await getDoc(id)).toMatchObject({ approval: { state: 'awaiting' }, ownerDecides: true });
  });

  it('owner uploads are never approved by Ada', async () => {
    const up = await w.t.app.inject({
      method: 'POST',
      url: `/api/documents/upload?name=mine.md&projectId=${w.projectId}`,
      headers: {
        origin: ORIGIN,
        cookie: w.owner.cookie,
        'x-aom-org': orgId,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('# Mine\n'),
    });
    expect(up.statusCode, up.body).toBeLessThan(300);
    const mine = up.json().document;
    expect(mine.approval).toBeUndefined();
    const res = await act(r, shiftId, 'approve-doc', { doc: mine.id, verdict: 'approve', why: 'looks fine' });
    expect(res.result.status).toBe('refused');
    expect(res.result.message).toMatch(/never approved by Ada/);
  });
});

describe('a filed document wakes Ada', () => {
  const docWakes = (docId: string) =>
    q(`SELECT * FROM ceo_wakes WHERE reason='document_filed' AND subject_id=$1`, [docId]);
  /** A DocumentCreated as a card shift (origin agent, awaiting) or an owner upload (neither) records it. */
  const created = (title: string, filed: boolean) => {
    const docId = randomUUID();
    return {
      docId,
      input: {
        streamId: streamId.document(docId),
        event: {
          type: 'DocumentCreated',
          payload: {
            docId,
            orgId,
            projectId: w.projectId,
            kind: 'prd',
            title,
            slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            createdBy: null,
            sourceThreadIds: [],
            ...(filed
              ? {
                  origin: 'agent',
                  filedBy: { kind: 'agent', agentId: randomUUID(), agentName: 'Una', shiftId: null },
                  approval: 'awaiting',
                }
              : {}),
          },
        },
        actor: { kind: 'system' as const, id: null },
        scope: { orgId, projectId: w.projectId, audience: 'project' as const },
      },
    };
  };

  it('queues a document_filed wake for a document a shift filed, and none for an owner upload', async () => {
    await setMode('document.approve', 'recommend');
    const mine = created('Owner notes', false);
    const filed = created('Shift design', true);
    await seed(w, [mine.input, filed.input]);
    await until(async () => (await docWakes(filed.docId)).length > 0, 4000, 'document_filed wake');
    const [wake] = await docWakes(filed.docId);
    expect(wake).toMatchObject({ subject_kind: 'document', subject_label: 'Shift design' });
    expect(await docWakes(mine.docId)).toHaveLength(0);
  });

  it('queues nothing while document approval is never', async () => {
    await setMode('document.approve', 'never');
    const filed = created('Shift notes', true);
    const count = async () => Number((await q(`SELECT count(*) AS n FROM ceo_wakes`))[0]!.n);
    const before = await count();
    await seed(w, [filed.input]);
    // The wake source handles events one at a time, in order: a later question's wake means the document was handled.
    await blockingQuestion(w, { title: 'Which queue?' });
    await until(async () => (await count()) > before, 4000, 'question wake');
    expect(await docWakes(filed.docId)).toHaveLength(0);
    await setMode('document.approve', 'recommend');
  });
});
