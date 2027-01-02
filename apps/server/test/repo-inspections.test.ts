import { readFileSync } from 'node:fs';
import { REPO_INSPECT_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * Bring in existing code (2.0 B6): the server relays "read this repository" to the user's computer and stores the answer.
 * No model call, no sign-in accepted or stored.
 */

let w: World;
let r: FakeRunner;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const GIT = { kind: 'git', url: 'https://example.test/acme/shop.git' };

const good = {
  ok: true,
  repoName: 'shop',
  recognised: true,
  stacks: [{ id: 'node', name: 'Node.js', evidence: 'package.json', role: 'runtime' }],
  starter: { id: 'nextjs', name: 'Next.js web app', evidence: 'package.json, next.config.*' },
  tools: [{ id: 'node', name: 'Node.js', stack: 'node', state: 'present', version: '22.23.5' }],
};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [REPO_INSPECT_CAPABILITY] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const start = (source: unknown = GIT, extra: Record<string, unknown> = {}) =>
  owner('POST', '/api/repo-inspections', { workstationId: w.workstationId, source, ...extra });

async function nextCommand(from: number) {
  return (await r.waitFor('command', (c) => c.command === 'repo.inspect', 5000, from)) as unknown as {
    commandId: string;
    payload: { requestId: string; source: { kind: string; url?: string } };
  };
}

describe('repo inspections', () => {
  it('relays the request to the computer and stores the answer', async () => {
    const from = r.received.length;
    const res = await start();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ state: 'pending', source: 'git', repoName: 'shop' });
    const cmd = await nextCommand(from);
    expect(cmd.payload.source).toMatchObject({ kind: 'git', url: GIT.url });
    r.send('command.result', { commandId: cmd.commandId, ok: true, result: good });
    await r.barrier();
    const got = await owner('GET', `/api/repo-inspections/${res.body.id}`);
    expect(got.body).toMatchObject({
      state: 'done',
      result: { recognised: true, starter: { id: 'nextjs' } },
    });
    // the address that went to the computer is gone from the queue, and the row holds only the normalized address
    const [c] = await qa('SELECT payload FROM runner_commands WHERE id=$1', [cmd.commandId]);
    expect(JSON.stringify(c.payload)).not.toContain('example.test');
    const [row] = await qa('SELECT * FROM repo_inspections WHERE id=$1', [res.body.id]);
    expect(row.remote_url_normalized).toBe('example.test/acme/shop');
  });

  it('a projection rebuild keeps the inspections', async () => {
    const res = await start();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    const rows = await qa('SELECT id FROM repo_inspections WHERE id=$1', [res.body.id]);
    expect(rows).toHaveLength(1);
  });

  it('refuses a token or any extra field, and an address with a user name or password', async () => {
    expect((await start(GIT, { token: 'ghp_x' })).status).toBe(400);
    expect((await start({ ...GIT, token: 'ghp_x' })).status).toBe(400);
    expect((await start({ kind: 'git', url: 'https://user:pw@example.test/a/b.git' })).status).toBe(400);
    expect((await start({ kind: 'git', url: 'https://ghp_abc@example.test/a/b.git' })).status).toBe(400);
    const [n] = await qa(
      'SELECT count(*)::int AS n FROM repo_inspections WHERE remote_url_normalized LIKE $1',
      ['%ghp_%'],
    );
    expect(n.n).toBe(0);
  });

  it('a folder the computer did not report is refused; a reported one is relayed by key, not path', async () => {
    expect((await start({ kind: 'local', localKey: 'nope/none' })).status).toBe(422);
    await qa(
      `INSERT INTO workstation_repo_catalog (workstation_id, local_key, name, remote_url_normalized, reported_at)
       VALUES ($1,'acme/site','site',NULL,now()) ON CONFLICT DO NOTHING`,
      [w.workstationId],
    );
    const from = r.received.length;
    const res = await start({ kind: 'local', localKey: 'acme/site' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const cmd = await nextCommand(from);
    expect(cmd.payload.source).toEqual({ kind: 'local', localKey: 'acme/site' });
  });

  it('a malformed or credential-bearing answer is a failure, never stored', async () => {
    const from = r.received.length;
    const res = await start({ kind: 'git', url: 'https://example.test/acme/other.git' });
    const cmd = await nextCommand(from);
    r.send('command.result', { commandId: cmd.commandId, ok: true, result: { ...good, token: 'ghp_x' } });
    await r.barrier();
    const got = await owner('GET', `/api/repo-inspections/${res.body.id}`);
    expect(got.body).toMatchObject({ state: 'failed', failure: 'bad_answer', result: null });
  });

  it('a repository that cannot be read is a failure with its reason', async () => {
    const from = r.received.length;
    const res = await start({ kind: 'git', url: 'https://example.test/acme/gone.git' });
    const cmd = await nextCommand(from);
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: false, failure: 'not_found', repoName: 'gone', recognised: false },
    });
    await r.barrier();
    const got = await owner('GET', `/api/repo-inspections/${res.body.id}`);
    expect(got.body).toMatchObject({ state: 'failed', failure: 'not_found' });
  });

  it('a request nobody answers becomes a timeout', async () => {
    const res = await start({ kind: 'git', url: 'https://example.test/acme/slow.git' });
    w.t.clock.advance(7 * 60_000);
    const got = await owner('GET', `/api/repo-inspections/${res.body.id}`);
    expect(got.body).toMatchObject({ state: 'failed', failure: 'timeout' });
  });

  it('lists the clones the computer reported', async () => {
    const res = await owner('GET', '/api/workstation-repos');
    expect(res.status).toBe(200);
    expect(res.body.some((x: { localKey: string }) => x.localKey === 'acme/site')).toBe(true);
  });

  it('never calls a model: the path imports no model client', () => {
    const src = readFileSync(new URL('../src/commands/repo-inspections.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/anthropic|openai|ai-sdk|adapters\/|claude/i);
  });

  it('answers offline at once, with no command queued, when the computer is not connected', async () => {
    r.close();
    await new Promise((x) => setTimeout(x, 300));
    const before = (await qa(`SELECT count(*)::int AS n FROM runner_commands WHERE type='repo.inspect'`))[0]
      .n;
    const res = await start({ kind: 'git', url: 'https://example.test/acme/off.git' });
    expect(res.body).toMatchObject({ state: 'failed', failure: 'offline' });
    const after = (await qa(`SELECT count(*)::int AS n FROM runner_commands WHERE type='repo.inspect'`))[0].n;
    expect(after).toBe(before);
  });
});

describe('repo inspections without the capability', () => {
  it('an older app answers outdated and queues nothing', async () => {
    await qa(
      `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (workstation_id) DO UPDATE SET capabilities=$2`,
      [w.workstationId, ['something-else:1']],
    );
    // reconnect-free: the runner is gone, so make the offline check pass by looking at the capability first
    const res = await start({ kind: 'git', url: 'https://example.test/acme/old.git' });
    expect(res.body).toMatchObject({ state: 'failed', failure: 'outdated' });
  });
});
