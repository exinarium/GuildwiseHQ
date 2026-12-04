import { randomUUID } from 'node:crypto';
import {
  CI_CHECKS_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/tx.ts';
import { applyCiWriteResult, ciGuardReason, observeCi } from '../src/delivery/ci-checks.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { PROJECTION_TABLES } from '../src/projections/index.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';
import type { Session } from './helpers/world.ts';

/**
 * CI checks per repository: one file per repository in the project vault (`delivery/ci/<slug>.yml`), observed by the
 * workstation, approved by the Owner on its sha256. Nothing runs here.
 */
let d: DeliveryWorld;
let admin: Session;
let member: Session;
let coreId: string;
let coreName: string;
let hostId: string;
const hostName = 'acme/hosting';

beforeAll(async () => {
  d = await deliveryWorld();
  await keepOnline(d.w);
  await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY]);
  coreId = d.w.repoId;
  coreName = (await q('SELECT name FROM project_repos WHERE id=$1', [coreId]))[0]!.name as string;
  hostId = randomUUID();
  await q(
    `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
     VALUES ($1,$2,$3,'git@github.com:acme/hosting.git','github.com/acme/hosting','main','github')`,
    [hostId, d.w.projectId, hostName],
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
const dto = async (cookie?: string) => (await req('GET', base(), undefined, cookie)).body as any;
const repoDto = async (name: string, cookie?: string) =>
  (await dto(cookie)).repos.find((r: any) => r.repoName === name);
const row = async (name: string) =>
  (
    await q('SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2', [d.w.projectId, ciFilePath(name)])
  )[0]!;
const events = (type: string) => q('SELECT payload FROM events WHERE type=$1 ORDER BY seq', [type]);
const approve = (repoId: string, sha256: string | null, cookie?: string) =>
  req('POST', `${base()}/${repoId}/approve`, { sha256 }, cookie);
const grant = (repoId: string, body: { job: string; secret: string; granted: boolean }, cookie?: string) =>
  req('POST', `${base()}/${repoId}/grants`, body, cookie);

const definition = (repo: string, over: { run?: string; secrets?: string[] } = {}): CiDefinition => ({
  version: 1,
  repo,
  jobs: [
    {
      name: 'test',
      services: [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }],
      secrets: over.secrets ?? [],
      steps: [
        { name: 'Install', run: 'pnpm install --frozen-lockfile' },
        { name: 'Unit tests', run: over.run ?? 'pnpm test' },
      ],
    },
  ],
});

/** The workstation read `delivery/ci/` and found these files; returns the sha256 of a repository's file. */
async function observe(
  files: Array<{ repo: string; def?: CiDefinition | null; parseError?: string; secret?: string }>,
  commit: string | null = null,
): Promise<(repo: string) => string> {
  const hashes: Record<string, string> = {};
  const result: CiInspectResult = {
    ok: true,
    vaultCommit: commit,
    files: files.map((f) => {
      const text = f.def ? serializeCiDefinition(f.def) : `broken ${f.parseError ?? ''}`;
      hashes[f.repo] = ciFileHash(text);
      return {
        path: ciFilePath(f.repo),
        sha256: hashes[f.repo]!,
        definition: f.def ?? null,
        ...(f.parseError ? { parseError: f.parseError } : {}),
        secret: f.secret ?? null,
      };
    }),
  };
  await observeCi(d.w.t.app.ctx, d.w.projectId, result, d.w.workstationId);
  return (repo) => hashes[repo]!;
}

describe('the CI checks block', () => {
  it('has one section per repository, and a repository without a file is not checked', async () => {
    const s = await dto();
    expect(s.repos.map((r: any) => r.repoName).sort()).toEqual([coreName, hostName].sort());
    for (const r of s.repos) expect(r).toMatchObject({ status: 'none', covered: false, definition: null });
    expect(s.canEdit).toBe(true);
    expect(s.canApprove).toBe(true);
    expect(s.workstationProblem).toBeNull();
  });

  it('an Admin edits but does not approve; a member outside the project does not see it', async () => {
    expect(await dto(admin.cookie)).toMatchObject({ canEdit: true, canApprove: false });
    expect((await req('GET', base(), undefined, member.cookie)).status).toBeGreaterThanOrEqual(403);
  });
});

describe('saving a definition', () => {
  const put = (repoId: string, body: unknown, cookie?: string) =>
    req('PUT', `${base()}/${repoId}`, body, cookie);

  it('sends exactly one file, delivery/ci/<slug>.yml, serialized on the server, to the workstation', async () => {
    const r = await put(hostId, { definition: definition('ignored/by-server'), baseSha256: null });
    expect(r.status).toBe(202);
    const cmds = await q(
      `SELECT payload FROM runner_commands WHERE type='ci.write' AND status IN ('pending','sent')`,
    );
    expect(cmds).toHaveLength(1);
    const p = cmds[0]!.payload;
    expect(p.path).toBe('ci/acme__hosting.yml');
    expect(p.repo).toBe(hostName);
    // the repository of the file is the one in the URL, whatever the body says
    const expected = serializeCiDefinition(definition(hostName));
    expect(p.content).toBe(expected);
    expect(p.expectedSha256).toBe(ciFileHash(expected));
    expect(r.body.sha256).toBe(ciFileHash(expected));
    expect((await row(hostName)).pending_command).toBe(r.body.commandId);
    // a newer save supersedes the one not delivered yet
    await put(hostId, { definition: definition(hostName, { run: 'pnpm test --run' }), baseSha256: null });
    expect(
      await q(`SELECT 1 FROM runner_commands WHERE type='ci.write' AND status IN ('pending','sent')`),
    ).toHaveLength(1);
  });

  it('refuses a literal secret with the recipe secret scan', async () => {
    const r = await put(hostId, {
      definition: definition(hostName, {
        run: 'curl -H "Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123456789"',
      }),
      baseSha256: null,
    });
    expect(r.status).toBe(422);
    expect(r.body.error?.code ?? r.body.code).toBe('ci_secret');
  });

  it('refuses an empty step command and a duplicate job name with a plain message', async () => {
    const empty = await put(hostId, { definition: definition(hostName, { run: '   ' }), baseSha256: null });
    expect(empty.status).toBe(422);
    expect(empty.body.error?.code ?? empty.body.code).toBe('ci_invalid');
    expect(JSON.stringify(empty.body)).toContain('the command is empty');
    const def = definition(hostName);
    const dup = await put(hostId, {
      definition: { ...def, jobs: [def.jobs[0], def.jobs[0]] },
      baseSha256: null,
    });
    expect(dup.status).toBe(422);
    expect(JSON.stringify(dup.body)).toMatch(/test/);
    const svc = definition(hostName) as any;
    svc.jobs[0].services = [{ kind: 'redis' }];
    expect((await put(hostId, { definition: svc, baseSha256: null })).status).toBe(422);
  });

  it('refuses a save over a file that changed since it was opened', async () => {
    const r = await put(hostId, { definition: definition(hostName), baseSha256: 'e'.repeat(64) });
    expect(r.status).toBe(409);
    expect(r.body.error?.code ?? r.body.code).toBe('ci_changed');
  });

  it('a member cannot save', async () => {
    expect(
      (await put(hostId, { definition: definition(hostName), baseSha256: null }, member.cookie)).status,
    ).toBeGreaterThanOrEqual(403);
  });

  it('the write result records what the workstation now holds: a new file awaits approval', async () => {
    const [cmd] = await q(
      `SELECT id, payload FROM runner_commands WHERE type='ci.write' AND status IN ('pending','sent')`,
    );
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
          files: [
            {
              path: cmd!.payload.path,
              sha256: sha,
              definition: definition(hostName, { run: 'pnpm test --run' }),
              secret: null,
            },
          ],
        },
      },
      cmd!.id,
    );
    expect(await row(hostName)).toMatchObject({
      status: 'awaiting_approval',
      observed_sha256: sha,
      pending_command: null,
      approved_sha256: null,
    });
    const r = await repoDto(hostName);
    expect(r).toMatchObject({ status: 'awaiting_approval', covered: false, observedSha256: sha });
    expect(r.definition.jobs[0].services).toEqual([
      { kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' },
    ]);
  });
});

describe('approval (the Owner of the organization only)', () => {
  let sha: string;
  beforeAll(async () => {
    // the vault holds both files: the hosting one saved above, and a core one added by hand
    sha = (
      await observe(
        [
          { repo: coreName, def: definition(coreName) },
          { repo: hostName, def: definition(hostName, { run: 'pnpm test --run' }) },
        ],
        'aaa1111bbb',
      )
    )(coreName);
  });

  it('an observed file awaits approval and is not covered', async () => {
    expect(await row(coreName)).toMatchObject({ status: 'awaiting_approval', observed_sha256: sha });
    expect(await repoDto(coreName)).toMatchObject({ status: 'awaiting_approval', covered: false });
  });

  it('an Admin and a member are refused with 403, and nothing changes', async () => {
    expect((await approve(coreId, sha, admin.cookie)).status).toBe(403);
    expect((await approve(coreId, sha, member.cookie)).status).toBeGreaterThanOrEqual(403);
    expect((await row(coreName)).status).toBe('awaiting_approval');
  });

  it('a stale sha256 is refused with 409 ci_changed', async () => {
    const r = await approve(coreId, 'f'.repeat(64));
    expect(r.status).toBe(409);
    expect(r.body.error?.code ?? r.body.code).toBe('ci_changed');
    expect((await row(coreName)).approved_sha256).toBeNull();
  });

  it('records the hash, the vault commit and who approved', async () => {
    const r = await approve(coreId, sha);
    expect(r.status).toBe(200);
    expect(r.body.repos.find((x: any) => x.repoName === coreName)).toMatchObject({
      status: 'approved',
      covered: true,
      approvedSha256: sha,
      approvedBy: d.w.owner.id,
    });
    expect(await row(coreName)).toMatchObject({ approved_sha256: sha, approved_commit: 'aaa1111bbb' });
    expect((await events('CiDefinitionApproved')).slice(-1)[0]!.payload).toMatchObject({
      sha256: sha,
      vaultCommit: 'aaa1111bbb',
      by: d.w.owner.id,
    });
    // approving again is a no-op
    await approve(coreId, sha);
    expect(await events('CiDefinitionApproved')).toHaveLength(1);
  });

  it('the same observation again records nothing', async () => {
    const before = (await events('CiDefinitionObserved')).length;
    await observe(
      [
        { repo: coreName, def: definition(coreName) },
        { repo: hostName, def: definition(hostName, { run: 'pnpm test --run' }) },
      ],
      'aaa1111bbb',
    );
    expect((await events('CiDefinitionObserved')).length).toBe(before);
  });

  it('one changed step moves an approved file to changed; the earlier approval stays what was approved', async () => {
    const next = (
      await observe(
        [
          { repo: coreName, def: definition(coreName, { run: 'pnpm test --coverage' }) },
          { repo: hostName, def: definition(hostName, { run: 'pnpm test --run' }) },
        ],
        'ccc2222ddd',
      )
    )(coreName);
    expect(next).not.toBe(sha);
    expect(await row(coreName)).toMatchObject({
      status: 'changed',
      approved_sha256: sha,
      observed_sha256: next,
    });
    const r = await repoDto(coreName);
    expect(r).toMatchObject({ status: 'changed', covered: false });
    expect(r.approvedDefinition.jobs[0].steps[1].run).toBe('pnpm test');
    expect(r.changes.length).toBeGreaterThan(0);
    // approving the new hash makes it approved again
    expect((await approve(coreId, next)).status).toBe(200);
    expect((await row(coreName)).status).toBe('approved');
  });

  it('a file with errors cannot be approved (422)', async () => {
    const bad = (
      await observe(
        [
          { repo: coreName, def: definition(coreName, { run: 'pnpm test --coverage' }) },
          { repo: hostName, def: null, parseError: 'line 3: bad indentation' },
        ],
        'ccc2222ddd',
      )
    )(hostName);
    expect((await row(hostName)).status).toBe('awaiting_approval');
    const r = await approve(hostId, bad);
    expect(r.status).toBe(422);
    expect(r.body.error?.code ?? r.body.code).toBe('ci_lint_errors');
    expect((await row(hostName)).approved_sha256).toBeNull();
  });

  it('a file that holds a literal secret cannot be approved (422)', async () => {
    const leaked = (
      await observe(
        [
          { repo: coreName, def: definition(coreName, { run: 'pnpm test --coverage' }) },
          { repo: hostName, def: definition(hostName), secret: 'a GitHub token' },
        ],
        'ccc2222ddd',
      )
    )(hostName);
    expect((await approve(hostId, leaked)).status).toBe(422);
  });

  it('a file removed from the vault shows as removed; the Owner approves the removal with a null hash', async () => {
    await observe([{ repo: hostName, def: definition(hostName) }], 'eee3333fff');
    expect((await row(coreName)).status).toBe('removed');
    expect(await repoDto(coreName)).toMatchObject({ status: 'removed', covered: false });
    expect((await approve(coreId, null, admin.cookie)).status).toBe(403);
    expect((await approve(coreId, null)).status).toBe(200);
    expect((await row(coreName)).status).toBe('none');
    expect(await repoDto(coreName)).toMatchObject({ status: 'none', covered: false });
  });
});

describe('removing a definition', () => {
  it('is the Owner only: an Admin gets 403', async () => {
    const r = await row(hostName);
    const url = `${base()}/${hostId}?baseSha256=${r.observed_sha256}`;
    expect((await req('DELETE', url, undefined, admin.cookie)).status).toBe(403);
    expect((await req('DELETE', url, undefined, member.cookie)).status).toBeGreaterThanOrEqual(403);
    const okr = await req('DELETE', url);
    expect(okr.status).toBe(202);
    const [cmd] = await q(`SELECT payload FROM runner_commands WHERE id=$1`, [okr.body.commandId]);
    expect(cmd!.payload).toMatchObject({ path: 'ci/acme__hosting.yml', content: null, expectedSha256: null });
  });
});

describe('secrets on a job', () => {
  beforeAll(async () => {
    await observe([{ repo: hostName, def: definition(hostName, { secrets: ['NPM_TOKEN'] }) }], 'ggg4444hhh');
  });

  it("a secret name is a request, shown as needing the Owner's grant", async () => {
    const r = await repoDto(hostName);
    expect(r.secrets).toEqual([{ job: 'test', name: 'NPM_TOKEN', granted: false }]);
    expect(await q('SELECT 1 FROM ci_secret_grants WHERE project_id=$1', [d.w.projectId])).toHaveLength(0);
  });

  it('an Admin and a member cannot grant (403)', async () => {
    const body = { job: 'test', secret: 'NPM_TOKEN', granted: true };
    expect((await grant(hostId, body, admin.cookie)).status).toBe(403);
    expect((await grant(hostId, body, member.cookie)).status).toBeGreaterThanOrEqual(403);
  });

  it('a secret the job does not ask for is refused', async () => {
    const r = await grant(hostId, { job: 'test', secret: 'AWS_SECRET', granted: true });
    expect(r.status).toBe(422);
    expect(r.body.error?.code ?? r.body.code).toBe('ci_secret_not_requested');
    const other = await grant(hostId, { job: 'lint', secret: 'NPM_TOKEN', granted: true });
    expect(other.status).toBe(422);
  });

  it('the Owner grants it for that job, and can take it back', async () => {
    const r = await grant(hostId, { job: 'test', secret: 'NPM_TOKEN', granted: true });
    expect(r.status).toBe(200);
    expect(r.body.repos.find((x: any) => x.repoName === hostName).secrets).toEqual([
      { job: 'test', name: 'NPM_TOKEN', granted: true },
    ]);
    expect((await events('CiSecretGranted')).slice(-1)[0]!.payload).toMatchObject({
      job: 'test',
      secret: 'NPM_TOKEN',
      by: d.w.owner.id,
    });
    await grant(hostId, { job: 'test', secret: 'NPM_TOKEN', granted: false });
    expect((await repoDto(hostName)).secrets[0].granted).toBe(false);
  });
});

describe('older runners', () => {
  it('a runner without the CI capability is refused once the project has CI files', async () => {
    expect(await ciGuardReason(d.w.t.app.ctx.pool, d.w.projectId, d.w.workstationId)).toBeNull();
    await setCaps(['ceo:1', 'delivery:1']);
    try {
      expect(await ciGuardReason(d.w.t.app.ctx.pool, d.w.projectId, d.w.workstationId)).toMatch(
        /needs an update/,
      );
      // a deploy goes to the workstation only after the guard: it is refused with a plain reason
      const o = await d.observe();
      expect((await d.approve(o.hash)).status).toBe(200);
      expect(
        (await req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, { mode: 'recipe' })).status,
      ).toBe(200);
      const r = await requestDeployRun(d.w.t.app.ctx, {
        projectId: d.w.projectId,
        env: 'local',
        trigger: 'request',
        requester: { kind: 'owner', id: d.w.owner.id, provenance: 'session' },
      });
      expect(r.runs[0]).toMatchObject({ status: 'refused', refusal: 'runner_outdated' });
      expect(r.runs[0]!.detail).toMatch(/CI checks/);
      expect(await q(`SELECT 1 FROM runner_commands WHERE type='deploy.exec'`)).toHaveLength(0);
      // saving CI checks asks for the update too
      const s = await req('PUT', `${base()}/${hostId}`, {
        definition: definition(hostName),
        baseSha256: (await row(hostName)).observed_sha256,
      });
      expect(s.status).toBe(409);
      expect(s.body.error?.code ?? s.body.code).toBe('runner_outdated');
    } finally {
      await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY]);
    }
  });

  it('a project without CI files is never held back by the guard', async () => {
    await setCaps(['ceo:1', 'delivery:1']);
    try {
      expect(await ciGuardReason(d.w.t.app.ctx.pool, randomUUID(), d.w.workstationId)).toBeNull();
    } finally {
      await setCaps(['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY]);
    }
  });
});

describe('projections', () => {
  it('ci_definitions and ci_secret_grants rebuild to the same rows from the events', async () => {
    await grant(hostId, { job: 'test', secret: 'NPM_TOKEN', granted: true });
    const snap = async () => ({
      defs: (
        await q(`SELECT (to_jsonb(t) - 'updated_at')::text AS j FROM ci_definitions t ORDER BY path`)
      ).map((r) => r.j),
      grants: (await q(`SELECT to_jsonb(t)::text AS j FROM ci_secret_grants t ORDER BY job, secret`)).map(
        (r) => r.j,
      ),
    });
    const before = await snap();
    expect(before.defs.length).toBeGreaterThan(0);
    expect(before.grants).toHaveLength(1);
    expect(PROJECTION_TABLES).toEqual(expect.arrayContaining(['ci_definitions', 'ci_secret_grants']));
    // replay the CI events alone, in order, into emptied tables: what a projection rebuild does for them
    const { store, pool } = d.w.t.app.ctx;
    await withTx(pool, async (tx) => {
      await tx.query('TRUNCATE ci_definitions, ci_secret_grants');
      let after = 0n;
      for (;;) {
        const batch = await store.readAll(after, 1000);
        if (!batch.length) break;
        for (const e of batch) {
          if (/^Ci(Definition|Secret)/.test(e.event.type)) await store.project(tx, e);
          after = e.seq;
        }
      }
    });
    expect(await snap()).toEqual(before);
  });
});
