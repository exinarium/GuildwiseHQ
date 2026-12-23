import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, IN_AGENT_SESSION, LOCAL_APPROVAL_REASON, paths } from '../support/env.ts';
import {
  approveHeld,
  grantDevops,
  killRunner,
  maintenanceSwitch,
  ownerSetupBeforeStart,
  pairRunner,
  startRunner,
} from '../support/runner.ts';
import { approveVaultsBeforeStart, makeVault, registeredVaults } from '../support/vault.ts';

// Replacing a stored file document under the maintenance permission: the DevOps engineer replaces the file of a filed
// document with `aom maintenance vault-file`. With the permission on, the replacement is stored as a new version of the same
// document and the earlier version stays readable; with it off (the default) the replacement is refused and no version
// appears. The permission is switched only on the computer, a project vault is cloned only after the owner's local yes and
// the mock DevOps engineer's request is held for it, so this spec is left out of agent sessions (see e2e/README.md).
test.describe.configure({ mode: 'serial' });
test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);

const OWNER = {
  email: 'maint-vault-file@e2e.test',
  name: 'E2E Maintainer',
  password: 'maint-vault-file-password-12345',
};
const HOME = paths.runnerHome('maint-vault-file');
const FIRST = '<html>first</html>';

let api: APIRequestContext;
let orgId = '';
let workstationId = '';
let docId = '';
let docSlug = '';

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
});

test.afterAll(() => {
  killRunner('SIGTERM', HOME);
});

/** The mock runtime has no safety box: every DevOps request is held on the workstation for the owner's local yes. */
async function sendAndApprove(summary: string): Promise<void> {
  const sent = await api.post('/api/devops/requests', { data: { workstationId, summary } });
  expect(sent.status(), await sent.text()).toBeLessThan(300);
  const hold = await waitFor(
    `the hold of "${summary}"`,
    () =>
      q<{ hold_id: string }>(
        `SELECT h.hold_id FROM workstation_holds h JOIN devops_requests r ON r.id=h.devops_request_id
         WHERE r.workstation_id=$1 AND r.summary=$2 AND h.closed_at IS NULL`,
        [workstationId, summary],
      ),
    (r) => r.length === 1,
    60_000,
  );
  approveHeld(HOME, hold[0]!.hold_id);
  await waitFor(
    `"${summary}" to be done`,
    () =>
      q<{ status: string }>('SELECT status FROM devops_requests WHERE workstation_id=$1 AND summary=$2', [
        workstationId,
        summary,
      ]),
    (r) => r[0]?.status === 'done',
    60_000,
  );
}

const versions = (id: string) =>
  q<{ n: number }>('SELECT count(*)::int AS n FROM document_file_data WHERE document_id=$1', [id]);
const currentVersion = async (id: string): Promise<number> =>
  (await (await api.get(`/api/documents/${id}`)).json()).document.currentVersion;
const fileOf = async (id: string, version: number): Promise<string> => {
  const r = await api.get(`/api/documents/${id}/versions/${version}/file`);
  expect(r.status(), await r.text()).toBe(200);
  return r.text();
};

test('setup: a project vault, a paired mock workstation with its DevOps grant, and a filed document', async () => {
  const proj = await api.post('/api/projects', {
    data: { key: 'MVF', name: 'Maintenance files', vaultFolder: 'projects/mvf' },
  });
  expect(proj.status(), await proj.text()).toBe(201);
  const projectId = (await proj.json()).project.id as string;
  const vault = makeVault('mvf', { 'projects/mvf/PROJECT.md': 'maintenance files\n' });
  const reg = await api.post('/api/vaults', {
    data: { kind: 'project', projectId, remoteUrl: vault.origin, syncIntervalSec: 2 },
  });
  expect(reg.status(), await reg.text()).toBe(201);
  approveVaultsBeforeStart(HOME, await registeredVaults([vault.origin]));

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Maintenance PC', HOME);
  const ops = await waitFor(
    'its DevOps engineer',
    () =>
      q<{ id: string; org_id: string }>(
        `SELECT a.id, a.org_id FROM agents a JOIN workstations w ON w.id=a.workstation_id
         WHERE a.is_devops AND a.status='active' AND w.name='Maintenance PC'`,
      ),
    (r) => r.length === 1,
    30_000,
  );
  orgId = ops[0]!.org_id;
  ownerSetupBeforeStart(HOME, { setupDone: true });
  grantDevops(HOME, { orgId, agentId: ops[0]!.id });
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  await waitFor(
    'the DevOps engineer uses the mock runtime',
    async () => (await (await api.get('/api/agents')).json()).agents.find((a: any) => a.isDevops),
    (a) => a?.runtime === 'mock',
    30_000,
  );

  // an owner upload is stored approved, with no fixed path; its derived path is docs/files/<slug>.html
  const up = await api.post(
    `/api/documents/upload?name=handbook.html&projectId=${projectId}&kind=file&title=Handbook`,
    { data: FIRST, headers: { 'content-type': 'text/html' } },
  );
  expect(up.status(), await up.text()).toBe(201);
  const doc = (await up.json()).document as { id: string; slug: string };
  docId = doc.id;
  docSlug = doc.slug;
  expect(await currentVersion(docId)).toBe(1);
  expect(await fileOf(docId, 1)).toBe(FIRST);
});

test('without the maintenance permission the replacement is refused and no version is added', async () => {
  await sendAndApprove(`replace the handbook [vault_file:MVF:docs/files/${docSlug}.html]`);
  const refused = await waitFor(
    'the refusal in the DevOps log',
    async () =>
      (await (await api.get('/api/org/devops-audit?refused=true')).json()).entries as Array<{
        kind: string;
        maintenance?: { action?: string; result?: string };
      }>,
    (e) => e.some((x) => x.kind === 'maintenance' && x.maintenance?.action === 'vault.document.write'),
    30_000,
  );
  expect(refused.some((x) => x.maintenance?.result === 'refused')).toBe(true);
  expect(await currentVersion(docId)).toBe(1);
  expect((await versions(docId))[0]?.n).toBe(1);
  const tickets = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM document_uploads WHERE purpose='maintenance_file'`,
  );
  expect(tickets[0]?.n).toBe(0);
});

test('with the permission on, the replacement is a new version of the same document and the earlier one stays readable', async () => {
  maintenanceSwitch(HOME, 'on', orgId);
  await waitFor(
    'the server to know the permission is on',
    async () =>
      (await (await api.get('/api/org/maintenance')).json()).computers as Array<{ on: boolean | null }>,
    (c) => c.some((x) => x.on === true),
    30_000,
  );
  await sendAndApprove(`replace the handbook [vault_file:MVF:docs/files/${docSlug}.html] (second try)`);
  await waitFor(
    'the document to reach version 2',
    () => currentVersion(docId),
    (v) => v === 2,
    30_000,
  );
  const same = await q<{ n: number }>(`SELECT count(*)::int AS n FROM documents WHERE id=$1 AND slug=$2`, [
    docId,
    docSlug,
  ]);
  expect(same[0]?.n).toBe(1);
  expect(await fileOf(docId, 1)).toBe(FIRST);
  expect(await fileOf(docId, 2)).toContain('Replaced by the DevOps engineer');
  const current = await api.get(`/api/documents/${docId}/file`);
  expect(await current.text()).toContain('Replaced by the DevOps engineer');
  expect((await versions(docId))[0]?.n).toBe(2);
});
