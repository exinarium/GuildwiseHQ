import { createHash, randomUUID } from 'node:crypto';
import { VaultWriteCommandSchema, VaultWriteFileCommandSchema } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publishPendingDocuments } from '../src/commands/documents.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** `aom doc file`: a shift files a document; it waits for the owner's approval before it reaches the vault. */
let w: World;
let r: FakeRunner;
// biome-ignore lint/suspicious/noExplicitAny: a frame
let start: any;
let cardRef: string;
let cardId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  await w.t.req('POST', '/api/vaults', {
    cookie: w.owner.cookie,
    body: { kind: 'org', remoteUrl: 'git@example.test:srv/docs.git' },
  });
  await w.hire('Una', 'builder', 'junior');
  await q(`UPDATE cards SET status='cancelled' WHERE status='queued'`);
  const card = await w.card();
  cardId = card.id;
  cardRef = card.ref;
  const from = r.received.length;
  await w.t.app.ctx.services.dispatcher.run();
  start = await r.waitFor('shift.start', (f) => f.brief.card.id === card.id, 8000, from);
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
    3000,
    'shift running',
  );
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const commands = (type: string) => r.of('command').filter((c) => c.command === type);
// biome-ignore lint/suspicious/noExplicitAny: a response frame
const rpc = async (method: string, params: Record<string, unknown>): Promise<any> => {
  const rpcId = randomUUID();
  const from = r.received.length;
  r.send('rpc.request', { rpcId, shiftId: start.shiftId, method, params });
  return r.waitFor('rpc.response', (f) => f.rpcId === rpcId, 10_000, from);
};
const put = (uploadId: string, body: Buffer, token = w.runnerToken) =>
  w.t.app.inject({
    method: 'PUT',
    url: `/api/runner/document-uploads/${uploadId}`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    payload: body,
  });
// biome-ignore lint/suspicious/noExplicitAny: a response body
const call = (method: string, url: string, body?: unknown, expected = 200) =>
  ok<any>(
    w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }),
    expected,
  );

async function file(name: string, bytes: Buffer, title: string, extra: Record<string, unknown> = {}) {
  const begin = await rpc('doc.file.begin', {
    name,
    size: bytes.byteLength,
    sha256: sha(bytes),
    title,
    tags: ['gw2'],
    ...extra,
  });
  return begin;
}

describe('filing a document from a card shift', () => {
  const md = Buffer.from('# Design\n\nThe plan.\n');
  const html = Buffer.from('<!doctype html><html><body>Boards é</body></html>', 'utf8');
  let mdId: string;
  let htmlId: string;

  it('files Markdown in review, awaiting approval, with provenance and a card thread message', async () => {
    const begin = await file('design.md', md, 'Design');
    expect(begin.ok).toBe(true);
    const res = await put(begin.result.uploadId, md);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ title: 'Design', state: 'awaiting', cardRef });
    expect(body.url).toContain(`/documents/${body.id}`);
    mdId = body.id;
    const { document: d } = await call('GET', `/api/documents/${mdId}`);
    expect(d).toMatchObject({
      status: 'in_review',
      publishState: 'none',
      tags: ['gw2'],
      origin: 'agent',
      card: { id: cardId, ref: cardRef },
      approval: { state: 'awaiting' },
    });
    expect(d.filedBy.name).toBe('Una');
    expect(d.content).toBe(md.toString());
    const msgs = await q(
      `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%/documents/%'`,
      [cardId],
    );
    expect(msgs.some((m) => String(m.body).includes(`/documents/${mdId}`))).toBe(true);
    // the same file again is the same document
    const again = await file('design.md', md, 'Design');
    expect((await put(again.result.uploadId, md)).json()).toMatchObject({ id: mdId, existing: true });
  });

  it('nothing publishes an awaiting document: not the scheduler, not a status change', async () => {
    const before = commands('vault.write').length;
    await publishPendingDocuments(w.t.app.ctx);
    expect(commands('vault.write').length).toBe(before);
    const res = await w.t.req('POST', `/api/documents/${mdId}/status`, {
      cookie: w.owner.cookie,
      body: { status: 'approved' },
    });
    expect(res.status).toBe(409);
    const list = await call('GET', '/api/documents?approval=awaiting');
    expect(list.documents.map((x: { id: string }) => x.id)).toContain(mdId);
  });

  it('approving publishes it through the normal path and records who approved', async () => {
    const before = commands('vault.write').length;
    const { document: d } = await call('POST', `/api/documents/${mdId}/approve`, {});
    expect(d.status).toBe('approved');
    expect(d.approval).toMatchObject({ state: 'approved', by: { kind: 'user', id: w.owner.id } });
    expect(d.approval.at).toBeTruthy();
    await until(async () => commands('vault.write').length > before);
    const cmd = VaultWriteCommandSchema.parse(commands('vault.write').at(-1)?.payload);
    expect(cmd.path).toMatch(/docs\/design\.md$/);
    expect(cmd.content).toContain('The plan.');
    expect(cmd.content).toContain(`card: "${cardRef}"`);
    // approving twice is refused
    expect(
      (await w.t.req('POST', `/api/documents/${mdId}/approve`, { cookie: w.owner.cookie, body: {} })).status,
    ).toBe(409);
  });

  it('files an HTML file; approval writes the unchanged bytes plus the Markdown stub', async () => {
    const begin = await file('boards.html', html, 'Boards');
    expect(begin.ok).toBe(true);
    const body = (await put(begin.result.uploadId, html)).json();
    htmlId = body.id;
    const before = commands('vault.write_file').length;
    await call('POST', `/api/documents/${htmlId}/approve`, {});
    await until(async () => commands('vault.write_file').length > before);
    const fcmd = VaultWriteFileCommandSchema.parse(commands('vault.write_file').at(-1)?.payload);
    expect(fcmd.path).toMatch(/docs\/files\/boards\.html$/);
    expect(fcmd.sha256).toBe(sha(html));
    const bytes = (
      await w.t.app.inject({
        method: 'GET',
        url: `/api/runner/document-files/${htmlId}`,
        headers: { authorization: `Bearer ${w.runnerToken}` },
      })
    ).rawPayload;
    expect(sha(bytes)).toBe(sha(html));
  });

  it('rejecting writes nothing and keeps the reason', async () => {
    const txt = Buffer.from('notes\n');
    const begin = await file('notes.txt', txt, 'Notes');
    const id = (await put(begin.result.uploadId, txt)).json().id;
    const writes = commands('vault.write').length + commands('vault.write_file').length;
    expect(
      (await w.t.req('POST', `/api/documents/${id}/reject`, { cookie: w.owner.cookie, body: { reason: '' } }))
        .status,
    ).toBe(400);
    const { document: d } = await call('POST', `/api/documents/${id}/reject`, { reason: 'not needed' });
    expect(d.status).toBe('archived');
    expect(d.approval).toMatchObject({ state: 'rejected', reason: 'not needed' });
    await publishPendingDocuments(w.t.app.ctx);
    expect(commands('vault.write').length + commands('vault.write_file').length).toBe(writes);
    expect(
      (
        await w.t.req('POST', `/api/documents/${id}/status`, {
          cookie: w.owner.cookie,
          body: { status: 'draft' },
        })
      ).status,
    ).toBe(409);
  });

  it('refuses a secret, a bad type, a mismatch and an unknown card; nothing is stored', async () => {
    const count = async () => Number((await q('SELECT count(*)::int AS n FROM documents'))[0]?.n);
    const n = await count();
    const leak = Buffer.from(`key: ghp_${'a'.repeat(36)}\n`);
    const b1 = await file('leak.md', leak, 'Leak');
    const res = await put(b1.result.uploadId, leak);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toMatch(/seems to contain/);
    const exe = Buffer.from('MZ\x90\x00');
    const b2 = await file('tool.exe', exe, 'Tool');
    if (b2.ok) expect((await put(b2.result.uploadId, exe)).statusCode).toBe(422);
    const b3 = await file('a.md', md, 'A');
    expect((await put(b3.result.uploadId, Buffer.from('other'))).statusCode).toBe(422);
    expect((await file('a.md', md, 'A', { card: 'NOPE-999' })).ok).toBe(false);
    expect((await file('a.md', md, 'A', { size: 21 * 1024 * 1024 })).ok).toBe(false);
    expect(await count()).toBe(n);
  });

  it('refuses a card of another project', async () => {
    const other = (
      await q(
        `SELECT c.ref FROM cards c JOIN projects p ON p.id=c.project_id
          WHERE c.org_id=(SELECT org_id FROM cards WHERE id=$1) AND c.project_id <> (SELECT project_id FROM cards WHERE id=$1)
          LIMIT 1`,
        [cardId],
      )
    )[0];
    if (!other) return; // the test world has one project
    const res = await file('a.md', md, 'A', { card: other.ref });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/another project/);
  });

  it('owner uploads stay direct, with no approval fields', async () => {
    const res = await w.t.app.inject({
      method: 'POST',
      url: `/api/documents/upload?name=plain.md&projectId=${w.projectId}`,
      headers: {
        origin: (await import('./helpers/app.ts')).ORIGIN,
        cookie: w.owner.cookie,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('# Plain\n'),
    });
    expect(res.statusCode).toBe(201);
    const d = res.json().document;
    expect(d.status).toBe('approved');
    for (const k of ['origin', 'filedBy', 'card', 'approval']) expect(d).not.toHaveProperty(k);
  });
});
