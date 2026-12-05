import { randomUUID } from 'node:crypto';
import {
  CI_CHECKS_CAPABILITY,
  CI_IMPORT_CAPABILITY,
  type CiDefinition,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyCiWriteResult, observeCi } from '../src/delivery/ci-checks.ts';
import { type CiReadAnswer, CiSourceReadHub } from '../src/delivery/ci-import.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';
import type { Session } from './helpers/world.ts';

/** Import of CI checks from GitHub Actions: a proposal that writes nothing; saving it is the normal save. */
let d: DeliveryWorld;
let admin: Session;
let member: Session;
let hostId: string;
const hostName = 'acme/hosting';

const WORKFLOW = `on: push
jobs:
  test:
    name: Tests
    services:
      db:
        image: postgres:17
        env: { POSTGRES_DB: app_test }
    env:
      APP_DB_URL: postgres://u:p@localhost:5432/app_test
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: pnpm install
      - name: Test
        run: pnpm test
`;

beforeAll(async () => {
  d = await deliveryWorld();
  await keepOnline(d.w);
  await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_IMPORT_CAPABILITY]);
  hostId = randomUUID();
  await q(
    `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
     VALUES ($1,$2,$3,'git@github.com:acme/hosting.git','github.com/acme/hosting','main','github')`,
    [hostId, d.w.projectId, hostName],
  );
  await q(
    `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at) VALUES ($1,$2,'/tmp/x',now())`,
    [d.w.workstationId, hostId],
  );
  admin = await d.admin();
  member = await d.member();
});
afterAll(async () => {
  await d.w.t.close();
  await closeAdminPool();
});

const setCaps = (caps: string[]) =>
  q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    caps,
  ]);
const req = (method: string, url: string, body?: unknown, cookie = d.w.owner.cookie) =>
  d.w.t.req(method, url, { cookie, ...(body === undefined ? {} : { body }) });
const base = () => `/api/projects/${d.w.projectId}/ci-checks`;
const doImport = (cookie?: string) =>
  req('POST', `${base()}/${hostId}/import`, { source: 'github-actions' }, cookie);
const SHA = 'a'.repeat(40);
const answer = (a: CiReadAnswer) => {
  const hub = d.w.t.app.ctx.services.ciSourceRead;
  return vi.spyOn(hub, 'read').mockResolvedValue(a);
};
const counts = async () => ({
  commands: (await q('SELECT count(*)::int AS n FROM runner_commands'))[0]!.n,
  events: (await q('SELECT count(*)::int AS n FROM events'))[0]!.n,
  ci: (await q('SELECT count(*)::int AS n FROM ci_definitions'))[0]!.n,
});

describe('importing from GitHub Actions', () => {
  it('returns a proposal read on the workstation and writes nothing', async () => {
    const spy = answer({
      kind: 'files',
      sha: SHA,
      files: [{ path: '.github/workflows/ci.yml', text: WORKFLOW }],
      skipped: [{ path: '.github/workflows/link.yml', reason: 'symlink' }],
    });
    const before = await counts();
    const r = await doImport();
    expect(r.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(d.w.workstationId, {
      remoteUrlNormalized: 'github.com/acme/hosting',
      branch: 'main',
      spec: { dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }], files: [] },
    });
    expect(r.body).toMatchObject({
      status: 'proposal',
      sourceLabel: 'GitHub Actions',
      repoName: hostName,
      branch: 'main',
      commit: { sha: SHA, shortSha: 'aaaaaaa' },
      existing: null,
      totals: { workflowSteps: 3, importedSteps: 2, listedSteps: 1 },
      skippedFiles: [{ path: '.github/workflows/link.yml', reason: 'a symbolic link, not read' }],
    });
    expect(r.body.definition.jobs[0]).toMatchObject({
      name: 'Tests',
      services: [{ kind: 'postgres', version: '17', database: 'app_test', urlEnv: 'APP_DB_URL' }],
    });
    // the raw file text never reaches the browser
    expect(JSON.stringify(r.body)).not.toContain('POSTGRES_DB');
    expect(await counts()).toEqual(before);
    spy.mockRestore();
  });

  it('a repository without workflows gets a clear message, not an error', async () => {
    const spy = answer({ kind: 'files', sha: SHA, files: [], skipped: [] });
    const r = await doImport();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('no_workflows');
    expect(r.body.message).toBe(
      `No GitHub Actions workflows found in .github/workflows of ${hostName} on main (aaaaaaa).`,
    );
    spy.mockRestore();
  });

  it('workflow files that could not be read are named, not reported as no workflows at all', async () => {
    const spy = answer({
      kind: 'files',
      sha: SHA,
      files: [],
      skipped: [{ path: '.github/workflows/huge.yml', reason: 'too_large' }],
    });
    const r = await doImport();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('no_workflows');
    expect(r.body.message).toContain('No readable GitHub Actions workflows found');
    expect(r.body.message).toContain('1 file was not read');
    expect(r.body.skippedFiles).toEqual([
      { path: '.github/workflows/huge.yml', reason: expect.stringContaining('256') },
    ]);
    spy.mockRestore();
  });

  it('offline, timeout and a failed read are 409 with a plain message', async () => {
    for (const [a, code] of [
      [{ kind: 'offline' }, 'workstation_offline'],
      [{ kind: 'timeout' }, 'timeout'],
      [{ kind: 'failed', error: 'no_branch', message: 'the branch main is not on origin' }, 'no_branch'],
    ] as const) {
      const spy = answer(a as CiReadAnswer);
      const r = await doImport();
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).toContain(code);
      spy.mockRestore();
    }
  });

  it('an older runner is told to update; nobody with a clone is no_clone', async () => {
    await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY]);
    const r1 = await doImport();
    expect(r1.status).toBe(409);
    expect(JSON.stringify(r1.body)).toContain('needs an update to import CI');
    await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_IMPORT_CAPABILITY]);
    await q('DELETE FROM workstation_repos WHERE project_repo_id=$1', [hostId]);
    const r2 = await doImport();
    expect(r2.status).toBe(409);
    expect(JSON.stringify(r2.body)).toContain('no_clone');
    await q(
      `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at) VALUES ($1,$2,'/tmp/x',now())`,
      [d.w.workstationId, hostId],
    );
  });

  it('has the same permission as editing: an Admin may, a member may not (403/404)', async () => {
    const spy = answer({ kind: 'files', sha: SHA, files: [], skipped: [] });
    expect((await doImport(admin.cookie)).status).toBe(200);
    // a member outside the project does not even see it
    expect([403, 404]).toContain((await doImport(member.cookie)).status);
    spy.mockRestore();
  });

  it('saving the reviewed proposal leaves it awaiting approval, with the import in the commit message', async () => {
    const spy = answer({
      kind: 'files',
      sha: SHA,
      files: [{ path: '.github/workflows/ci.yml', text: WORKFLOW }],
      skipped: [],
    });
    const proposal = (await doImport()).body;
    spy.mockRestore();
    const put = await req('PUT', `${base()}/${hostId}`, {
      definition: proposal.definition,
      baseSha256: proposal.existing?.sha256 ?? null,
      importedFrom: { source: 'github-actions', commit: SHA },
    });
    expect(put.status).toBe(202);
    const [cmd] = await q(
      `SELECT id, payload FROM runner_commands WHERE type='ci.write' AND status IN ('pending','sent')`,
    );
    expect(cmd!.payload.commitMessage).toBe(
      `CI checks for ${hostName} imported from GitHub Actions (aaaaaaa)`,
    );
    const ev = await q(
      `SELECT payload FROM events WHERE type='CiDefinitionSaveRequested' ORDER BY seq DESC LIMIT 1`,
    );
    expect(ev[0]!.payload.importedFrom).toEqual({ source: 'github-actions', commit: SHA });
    const content = cmd!.payload.content as string;
    const sha = ciFileHash(content);
    await applyCiWriteResult(
      d.w.t.app.ctx,
      d.w.workstationId,
      cmd!.payload,
      true,
      {
        ok: true,
        committed: true,
        pushed: false,
        vaultCommit: null,
        inspected: {
          ok: true,
          vaultCommit: null,
          files: [{ path: cmd!.payload.path, sha256: sha, definition: proposal.definition, secret: null }],
        },
      },
      cmd!.id,
    );
    const row = (
      await q('SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2', [
        d.w.projectId,
        ciFilePath(hostName),
      ])
    )[0]!;
    expect(row).toMatchObject({ status: 'awaiting_approval', observed_sha256: sha, approved_sha256: null });
  });

  it('over an existing definition: shows it and what changes; a stale base is refused', async () => {
    const current: CiDefinition = {
      version: 1,
      repo: hostName,
      jobs: [{ name: 'Tests', services: [], secrets: [], steps: [{ name: 'Old', run: 'make test' }] }],
    };
    const text = serializeCiDefinition(current);
    await observeCi(
      d.w.t.app.ctx,
      d.w.projectId,
      {
        ok: true,
        vaultCommit: null,
        files: [{ path: ciFilePath(hostName), sha256: ciFileHash(text), definition: current, secret: null }],
      },
      d.w.workstationId,
    );
    const spy = answer({
      kind: 'files',
      sha: SHA,
      files: [{ path: '.github/workflows/ci.yml', text: WORKFLOW }],
      skipped: [],
    });
    const r = (await doImport()).body;
    spy.mockRestore();
    expect(r.existing).toMatchObject({ sha256: ciFileHash(text), definition: current });
    expect(r.changes).toContain('Job Tests: step 1 renamed to Install');
    const stale = await req('PUT', `${base()}/${hostId}`, { definition: r.definition, baseSha256: null });
    expect(stale.status).toBe(409);
  });
});

describe('CiSourceReadHub', () => {
  it('sends one frame, answers from the matching runner and ignores others', async () => {
    const sent: any[] = [];
    const conn = { workstationId: 'w1' } as any;
    const ctx = {
      services: {
        runners: { get: () => conn, send: (_w: string, _t: string, p: unknown) => sent.push(p) > 0 },
      },
      clock: { now: () => new Date() },
      log: { debug: () => undefined },
    } as any;
    const hub = new CiSourceReadHub(ctx);
    const req1 = { remoteUrlNormalized: 'r', branch: 'main', spec: { dirs: [], files: [] } };
    const a = hub.read('w1', req1);
    const b = hub.read('w1', req1);
    expect(sent).toHaveLength(1);
    hub.onResult({ workstationId: 'w2' } as any, {
      v: 1,
      id: 'x',
      ts: new Date().toISOString(),
      type: 'repo.ci.read.result',
      requestId: sent[0].requestId,
      ok: true,
      sha: SHA,
      files: [],
    });
    hub.onResult(conn, {
      v: 1,
      id: 'x',
      ts: new Date().toISOString(),
      type: 'repo.ci.read.result',
      requestId: sent[0].requestId,
      ok: true,
      sha: SHA,
      files: [],
    });
    expect(await a).toEqual({ kind: 'files', sha: SHA, files: [], skipped: [] });
    expect(await b).toEqual({ kind: 'files', sha: SHA, files: [], skipped: [] });
    const c = hub.read('w1', req1);
    hub.onDisconnect('w1');
    expect(await c).toEqual({ kind: 'offline' });
    expect(await hub.read('w1', req1, 5)).toEqual({ kind: 'timeout' });
  });
});
