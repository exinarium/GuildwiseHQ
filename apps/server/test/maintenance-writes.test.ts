import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAINTENANCE_NOT_ON, maintenanceVaultFileBegin } from '../src/commands/maintenance-documents.ts';
import { applyDevopsAudit } from '../src/commands/runner-telemetry.ts';
import type { Tx } from '../src/db/tx.ts';
import { deployRpc } from '../src/delivery/rpc.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { hireDevopsEngineer } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The maintenance permission (GW2-07): DevOps writes a document at a fixed path of this organization's project vault, and
 * saves delivery files outside a recipe request, only while this computer reports the permission on for the
 * organization. With it off everything is refused as before.
 */
let w: World;
let orgId: string;
let projectKey: string;
let devops: { id: string; name: string };
let otherOrg: string;

const RECIPE_REFUSAL =
  'trials and recipe saves belong to a recipe request the CEO filed from a conversation with the Owner';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const setMaintenance = (state: Record<string, boolean> | null) =>
  q(`UPDATE workstations SET safety_state=$2::jsonb WHERE id=$1`, [
    w.workstationId,
    state ? JSON.stringify({ maintenance: state }) : null,
  ]);
const shift = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  kind: 'devops',
  status: 'running',
  org_id: orgId,
  agent_id: devops.id,
  workstation_id: w.workstationId,
  ...over,
});
interface Ticket {
  uploadId: string;
  path: string;
  documentId?: string;
}
const begin = (
  s: Record<string, unknown>,
  bytes: Buffer,
  extra: Record<string, unknown> = {},
): Promise<[boolean, Ticket, string | undefined]> =>
  maintenanceVaultFileBegin(w.t.app.ctx, s, {
    project: projectKey,
    to: 'docs/GW2-07.md',
    name: 'GW2-07.md',
    size: bytes.byteLength,
    sha256: sha(bytes),
    title: 'GW2-07 involvement levels',
    tags: [],
    ...extra,
  }) as Promise<[boolean, Ticket, string | undefined]>;
const put = (uploadId: string, body: Buffer) =>
  w.t.app.inject({
    method: 'PUT',
    url: `/api/runner/document-uploads/${uploadId}`,
    headers: { authorization: `Bearer ${w.runnerToken}`, 'content-type': 'application/octet-stream' },
    payload: body,
  });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const p = (await q('SELECT org_id, key FROM projects WHERE id=$1', [w.projectId]))[0] as {
    org_id: string;
    key: string;
  };
  orgId = p.org_id;
  projectKey = p.key;
  await ok(
    w.t.req('POST', '/api/vaults', {
      cookie: w.owner.cookie,
      body: { kind: 'project', projectId: w.projectId, remoteUrl: 'git@example.test:me/toy-docs.git' },
    }),
    201,
  );
  devops = await hireDevopsEngineer(w);
  otherOrg = (await w.t.userSession(uniqueEmail('mnt-other'))).id;
  const otherOrgId = (
    (await q(`SELECT org_id FROM org_members WHERE user_id=$1 LIMIT 1`, [otherOrg]))[0] as { org_id: string }
  ).org_id;
  otherOrg = otherOrgId;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('maintenance.vault_file.begin', () => {
  const md = Buffer.from('# Involvement levels\n\nThe design.\n');

  it('with the permission off (or never reported) refuses, and stores no ticket', async () => {
    for (const state of [null, { [orgId]: false }]) {
      await setMaintenance(state);
      const [okk, , error] = await begin(shift(), md);
      expect(okk).toBe(false);
      expect(error).toBe(MAINTENANCE_NOT_ON);
    }
    expect(await q(`SELECT 1 FROM document_uploads WHERE purpose='maintenance_file'`)).toHaveLength(0);
  });

  it('only the DevOps engineer of a running DevOps shift', async () => {
    await setMaintenance({ [orgId]: true });
    for (const s of [shift({ kind: 'card' }), shift({ status: 'ended' }), shift({ org_id: null })]) {
      const [okk, , error] = await begin(s, md);
      expect(okk).toBe(false);
      expect(error).toBe('only the DevOps engineer uses the maintenance permission');
    }
  });

  it('another organization: its shift does not find this project, even with the permission on for both', async () => {
    await setMaintenance({ [orgId]: true, [otherOrg]: true });
    const [okk, , error] = await begin(shift({ org_id: otherOrg }), md);
    expect(okk).toBe(false);
    expect(error).toBe(`project ${projectKey} not found`);
    // the permission on only for the other organization is not this one's
    await setMaintenance({ [otherOrg]: true });
    expect((await begin(shift(), md))[2]).toBe(MAINTENANCE_NOT_ON);
  });

  it.each([
    '../x.md',
    '/etc/x.md',
    'docs/../../x.md',
    'docs/.claude/x.md',
    '.claude/settings.json',
    '.mcp.json',
    'docs/.env',
    'delivery/recipe.yaml',
  ])('refuses the target %s', async (to) => {
    await setMaintenance({ [orgId]: true });
    const [okk, , error] = await begin(shift(), md, { to });
    expect(okk).toBe(false);
    expect(String(error)).toMatch(/refusing the path|must have the same type/);
  });

  it('refuses a target of another type than the file', async () => {
    await setMaintenance({ [orgId]: true });
    const [okk, , error] = await begin(shift(), md, { to: 'docs/GW2-07.html' });
    expect(okk).toBe(false);
    expect(String(error)).toContain('must have the same type');
  });
});

describe('the upload under the maintenance permission', () => {
  const md = Buffer.from('# Involvement levels\n\nThe design.\n');
  const md2 = Buffer.from('# Involvement levels\n\nThe design, revised.\n');
  const html = Buffer.from('<!doctype html><html><body>Boards</body></html>');
  const html2 = Buffer.from('<!doctype html><html><body>Boards, revised</body></html>');
  let docId: string;

  it('creates an approved document at the fixed path, origin maintenance', async () => {
    await setMaintenance({ [orgId]: true });
    const [okk, t] = await begin(shift(), md);
    expect(okk).toBe(true);
    expect(t.path).toMatch(/^projects\/.+\/docs\/GW2-07\.md$/);
    const res = await put(t.uploadId, md);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'approved', result: 'created' });
    docId = res.json().id;
    const d = (await q('SELECT * FROM documents WHERE id=$1', [docId]))[0] as Record<string, unknown>;
    expect(d).toMatchObject({ status: 'approved', origin: 'maintenance', vault_path_fixed: t.path });
  });

  it('the same bytes again change nothing', async () => {
    const [, t] = await begin(shift(), md);
    expect(t.documentId).toBe(docId);
    const res = await put(t.uploadId, md);
    expect(res.json()).toMatchObject({ id: docId, result: 'unchanged' });
    expect((await q('SELECT current_version FROM documents WHERE id=$1', [docId]))[0]).toMatchObject({
      current_version: 1,
    });
  });

  it('different text: a new approved version, history kept', async () => {
    const [, t] = await begin(shift(), md2);
    const res = await put(t.uploadId, md2);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: docId, result: 'updated', state: 'approved' });
    const d = (await q('SELECT status, current_version FROM documents WHERE id=$1', [docId]))[0];
    expect(d).toMatchObject({ status: 'approved', current_version: 2 });
    const v = await q(
      'SELECT version, content FROM document_versions WHERE document_id=$1 ORDER BY version',
      [docId],
    );
    expect(v.map((x: any) => x.version)).toEqual([1, 2]);
    expect((v[1] as any).content).toContain('revised');
  });

  it('a document the owner archived is left to the owner', async () => {
    await q(`UPDATE documents SET status='archived' WHERE id=$1`, [docId]);
    const md3 = Buffer.from('# Involvement levels\n\nAnother text.\n');
    const [, t] = await begin(shift(), md3);
    const res = await put(t.uploadId, md3);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('is a document that is archived: the owner decides it');
    await q(`UPDATE documents SET status='approved' WHERE id=$1`, [docId]);
  });

  it('a stored file: created once, a changed file is left to the owner', async () => {
    const target = { to: 'docs/boards.html', name: 'boards.html', title: 'Involvement boards' };
    const [, t] = await begin(shift(), html, target);
    expect((await put(t.uploadId, html)).json()).toMatchObject({ result: 'created' });
    const [, t2] = await begin(shift(), html2, target);
    const res = await put(t2.uploadId, html2);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('is a stored file: changing it needs the owner');
  });

  it('switched off between the ticket and the bytes: nothing stored', async () => {
    const bytes = Buffer.from('# Late\n\nText.\n');
    const [, t] = await begin(shift(), bytes, { to: 'docs/late.md', name: 'late.md', title: 'Late' });
    await setMaintenance({ [orgId]: false });
    const res = await put(t.uploadId, bytes);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain(MAINTENANCE_NOT_ON);
    expect(await q(`SELECT 1 FROM documents WHERE title='Late'`)).toHaveLength(0);
  });
});

describe('aom recipe save under the maintenance permission', () => {
  const rpc = (s: Record<string, unknown>, method: string, params: Record<string, unknown>) =>
    deployRpc(w.t.app.ctx, s, method, params);

  it('with the permission off, the flag changes nothing: the same refusal text', async () => {
    for (const state of [null, { [orgId]: false }, { [otherOrg]: true }]) {
      await setMaintenance(state);
      for (const params of [{ maintenance: true }, {}]) {
        const [okk, , error] = await rpc(shift(), 'recipe.save', params);
        expect(okk).toBe(false);
        expect(error).toBe(RECIPE_REFUSAL);
      }
    }
  });

  it('with the permission on: the flag lets a save past the recipe-request rule; without the flag it does not', async () => {
    await setMaintenance({ [orgId]: true });
    const [okk, , error] = await rpc(shift(), 'recipe.save', { maintenance: true });
    // past the rule: the save's own parameter checks answer now
    expect(error).not.toBe(RECIPE_REFUSAL);
    expect(okk).toBe(false);
    expect((await rpc(shift(), 'recipe.save', {}))[2]).toBe(RECIPE_REFUSAL);
  });

  it('a trial never goes through the permission', async () => {
    await setMaintenance({ [orgId]: true });
    expect((await rpc(shift(), 'deploy.trial', { maintenance: true }))[2]).toBe(RECIPE_REFUSAL);
  });
});

describe('DevOps log rows of actions done under the permission', () => {
  it('stores the maintenance object of a maintenance row, and only of one', async () => {
    const at = new Date().toISOString();
    const maintenance = {
      action: 'vault.document.write',
      target: 'vault toy-docs (TOY)',
      path: 'projects/toy/docs/x.md',
      size: 12,
      source: { card: 'TOY-1', branch: 'b', commit: 'abc' },
      result: 'queued',
    };
    await applyDevopsAudit(w.t.app.ctx.pool as unknown as Tx, { id: w.workstationId, userId: w.owner.id }, {
      type: 'devops.audit',
      entries: [
        {
          at,
          sessionRef: 's-mnt',
          kind: 'maintenance',
          orgId,
          decision: 'allowed',
          rule: 'maintenance:vault.document.write',
          command: 'Maintenance permission: stored projects/toy/docs/x.md',
          maintenance,
        },
        {
          at,
          sessionRef: 's-mnt',
          kind: 'shift',
          shiftKind: 'devops',
          decision: 'allowed',
          rule: 'shift',
          command: 'ls',
          maintenance,
        },
      ],
    } as never);
    const r = await q(`SELECT kind, maintenance FROM devops_audit WHERE session_ref='s-mnt' ORDER BY kind`);
    expect(r).toEqual([
      { kind: 'maintenance', maintenance },
      { kind: 'shift', maintenance: null },
    ]);
    const log = await ok<any>(
      w.t.req('GET', `/api/workstations/${w.workstationId}/devops-audit`, { cookie: w.owner.cookie }),
    );
    const entries = (log.entries ?? log.items ?? log) as any[];
    const row = entries.find(
      (e) =>
        e.kind === 'maintenance' && e.command === 'Maintenance permission: stored projects/toy/docs/x.md',
    );
    expect(row?.maintenance).toEqual(maintenance);
    expect(row?.orgId).toBe(orgId);
  });
});
