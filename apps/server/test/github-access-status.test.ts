import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, MOCK_RUNTIME, ok, REPO_SSH, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ hello: false });
  r.hello({
    repos: [{ remoteUrl: REPO_SSH, localPath: '/tmp/toy', headBranch: 'main' }],
    runtimes: MOCK_RUNTIME,
    sudoKey: { keyId: 'abcd1234abcd1234', publicKey: 'AAAA' },
  });
  await r.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const settle = async () => {
  await r.barrier();
  await w.t.app.ctx.notifier.flush();
};
const nextCommand = (type: string, from = 0) =>
  r
    .waitFor('command', (c) => c.command === type, 5000, from)
    .then(async (c) => {
      await r.barrier();
      return c;
    });
const ask = async (body: unknown) => {
  const from = r.received.length;
  const started = await ok<any>(
    owner('POST', `/api/workstations/${w.workstationId}/github-access`, body),
    202,
  );
  const cmd = await nextCommand('github.access', from);
  return { started, cmd };
};
const status = (commandId: string) =>
  owner('GET', `/api/workstations/${w.workstationId}/github-access/${commandId}`);
const commandRow = async (id: string) =>
  (await w.t.app.ctx.pool.query('SELECT status, attempts FROM runner_commands WHERE id=$1', [id]))
    .rows[0] as { status: string; attempts: number };

describe('the status of a GitHub access change', () => {
  it('the change returns the id of its command, which stays pending until the computer answers', async () => {
    const { started, cmd } = await ask({ defaultOwner: 'acme' });
    expect(started).toEqual({ ok: true, commandId: cmd.commandId });
    expect(await ok<any>(status(started.commandId))).toEqual({ state: 'pending', reason: null });
  });

  it('a refusal ends the command at once (no retry) and gives a reason code, never the runner text', async () => {
    const { started, cmd } = await ask({ defaultOwner: 'nobody' });
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: false,
      error: 'nobody is not an account or organisation this sign-in can see.',
    });
    await settle();
    const body = await ok<any>(status(started.commandId));
    expect(body).toEqual({ state: 'refused', reason: 'unknown_owner' });
    expect(JSON.stringify(body)).not.toMatch(/sign-in can see/);
    expect((await commandRow(cmd.commandId)).status).toBe('failed');
  });

  it('a runner that does not know the command is shown as needing a newer version', async () => {
    const { started, cmd } = await ask({ defaultOwner: 'acme' });
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: false,
      error: 'command github.access is not supported by this runner version',
    });
    await settle();
    expect(await ok<any>(status(started.commandId))).toEqual({ state: 'refused', reason: 'unsupported' });
  });

  it('a taken change is done', async () => {
    const { started, cmd } = await ask({ limit: { mode: 'all', repos: [] } });
    r.send('command.result', { commandId: cmd.commandId, ok: true, result: { ok: true } });
    await settle();
    expect(await ok<any>(status(started.commandId))).toEqual({ state: 'done', reason: null });
    expect((await commandRow(cmd.commandId)).status).toBe('done');
  });

  it('an unknown id, the id of another command and a visitor without a session are not answered', async () => {
    expect((await status('00000000-0000-4000-8000-000000000000')).status).toBe(404);
    const from = r.received.length;
    await ok<any>(
      owner('POST', `/api/workstations/${w.workstationId}/git/repos`, { provider: 'github' }),
      202,
    );
    const other = await nextCommand('forge.repos', from);
    expect((await status(other.commandId)).status).toBe(404);
    const { started } = await ask({ defaultOwner: 'acme' });
    const anon = await w.t.req(
      'GET',
      `/api/workstations/${w.workstationId}/github-access/${started.commandId}`,
    );
    expect([401, 403, 404]).toContain(anon.status);
  });
});
