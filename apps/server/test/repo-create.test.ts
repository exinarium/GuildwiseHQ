import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { devopsHireEvent } from '../src/commands/devops.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, connectMemberRunner, hireFor } from './helpers/members.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

const post = (url: string, body: unknown, status = 200, cookie = w.owner.cookie) =>
  ok<any>(w.t.req('POST', url, { cookie, body }), status);

async function hangUp(runner: FakeRunner | undefined, workstationId = w.workstationId) {
  if (!runner) return;
  runner.close();
  await until(async () => !w.t.app.ctx.services.runners.isOnline(workstationId), 3000, 'runner offline');
  await until(
    async () => !(await q('SELECT connected FROM workstations WHERE id=$1', [workstationId]))[0]?.connected,
    3000,
    'disconnect recorded',
  );
}

async function setup() {
  await hangUp(r);
  await freshState();
  await q('TRUNCATE repo_requests CASCADE');
  await q("DELETE FROM project_repos WHERE name <> 'toy'");
  r = await w.connectRunner();
}

/** A desk chat with an agent; returns the runner's `chat.start` (its chat id is the shift id of the rpcs). */
async function openChat(runner: FakeRunner, agentId: string, userId: string, cookie: string) {
  const chat = (await post('/api/chats', { agentId }, 201, cookie)).chat;
  const from = runner.received.length;
  w.t.app.ctx.services.chat.send(userId, {
    threadId: chat.threadId,
    body: 'hello',
    clientMsgId: randomUUID(),
  });
  const start = (await runner.waitFor(
    'chat.start',
    (f) => f.threadId === chat.threadId,
    15_000,
    from,
  )) as any;
  return { chat, start };
}
async function rpc(runner: FakeRunner, shiftId: string, method: string, params: Record<string, unknown>) {
  const rpcId = randomUUID();
  const from = runner.received.length;
  runner.send('rpc.request', { rpcId, shiftId, method, params });
  return (await runner.waitFor('rpc.response', (f) => f.rpcId === rpcId, 15_000, from)) as {
    ok: boolean;
    result?: any;
    error?: string;
  };
}
const request = (runner: FakeRunner, shiftId: string, over: Record<string, unknown> = {}) =>
  rpc(runner, shiftId, 'repo.create', {
    name: 'acme/newrepo',
    visibility: 'private',
    project: 'TOY',
    description: 'A new repo',
    ...over,
  });
const deskItems = async () =>
  (await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }))).items.filter(
    (i: any) => i.subkind === 'repo_create' || i.subkind === 'repo_create_failed',
  ) as any[];
const resolve = (id: string, body: Record<string, unknown>, cookie = w.owner.cookie) =>
  w.t.req('POST', `/api/desk/${id}/resolve`, { cookie, body });
const nextCommand = (runner: FakeRunner, from: number) =>
  runner.waitFor('command', (f: any) => f.command === 'repo.create', 15_000, from) as Promise<any>;
const threadBodies = async (threadId: string) =>
  (
    await q(`SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at, event_seq`, [threadId])
  ).map((m: any) => m.body as string);
const projectRepos = async () =>
  (await q(
    `SELECT name, remote_url, working_branch FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name`,
    [w.projectId],
  )) as any[];

describe('approved repository setup', () => {
  it('the BA asks in a desk chat, the owner approves, the owner runner creates it and the project gets the repo', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const { chat, start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    const asked = await request(r, start.chatId);
    expect(asked.ok, asked.error).toBe(true);
    expect(asked.result).toMatchObject({ status: 'pending' });

    const [item] = await deskItems();
    expect(item).toMatchObject({
      kind: 'approval',
      subkind: 'repo_create',
      title: 'Create repository acme/newrepo',
      status: 'open',
    });
    for (const text of ['acme/newrepo', 'private', 'TOY', 'Desk', 'GitHub login'])
      expect(item.body).toContain(text);
    const from = r.received.length;
    expect(r.received.filter((f: any) => f.command === 'repo.create')).toHaveLength(0);

    expect((await resolve(item.id, { resolution: 'approved' })).status).toBe(200);
    const cmd = await nextCommand(r, from);
    expect(cmd.payload).toMatchObject({
      name: 'acme/newrepo',
      visibility: 'private',
      description: 'A new repo',
      projectKey: 'TOY',
      branch: 'main',
    });
    expect(await projectRepos()).toHaveLength(1); // only the toy repo so far
    const reply = (extra: Record<string, unknown> = {}) =>
      r.send('command.result', {
        commandId: cmd.commandId ?? cmd.id,
        ok: true,
        result: {
          ok: true,
          remoteUrl: 'https://github.com/acme/newrepo.git',
          localPath: '/home/me/src/newrepo',
          ...extra,
        },
      });
    reply();
    await until(async () => (await projectRepos()).length === 2, 5000, 'repo added');
    const repos = await projectRepos();
    expect(repos.find((x) => x.name === 'newrepo')).toMatchObject({
      remote_url: 'https://github.com/acme/newrepo.git',
      working_branch: 'main',
    });
    const reqRow = (await q('SELECT status, remote_url, local_path FROM repo_requests'))[0]!;
    expect(reqRow).toMatchObject({ status: 'created', local_path: '/home/me/src/newrepo' });
    const notes = await threadBodies(chat.threadId);
    expect(notes.join('\n')).toMatch(/asked the project owner to create repository acme\/newrepo/);
    expect(notes.join('\n')).toMatch(
      /Repository acme\/newrepo is ready \(https:\/\/github.com\/acme\/newrepo.git\)/,
    );

    // idempotent: a repeated result adds nothing, and asking again reports it as already created
    reply();
    await new Promise((x) => setTimeout(x, 300));
    expect(await projectRepos()).toHaveLength(2);
    expect((await q('SELECT 1 FROM events WHERE type=$1', ['RepoCreateCompleted'])).length).toBe(1);
    const again = await request(r, start.chatId);
    expect(again.ok).toBe(true);
    expect(again.result).toMatchObject({ duplicate: true, status: 'created' });
    expect(await deskItems()).toHaveLength(0); // nothing new is open
    // the repo is usable: the BA's card verbs can name it (mapped project TOY)
    expect((await rpc(r, start.chatId, 'intake.map', { project: 'TOY' })).ok).toBe(true);

    // the projection survives a rebuild
    const before = await q('SELECT id, status, remote_url FROM repo_requests');
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    expect(await q('SELECT id, status, remote_url FROM repo_requests')).toEqual(before);
  });

  it('a duplicate request while one is pending reuses it (one desk item); the owner can reject it', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const { chat, start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    expect((await request(r, start.chatId)).ok).toBe(true);
    const dup = await request(r, start.chatId, { name: 'ACME/NewRepo' });
    expect(dup.result).toMatchObject({ duplicate: true, status: 'pending' });
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect((await resolve(items[0].id, { resolution: 'rejected', note: 'not now' })).status).toBe(200);
    expect((await q('SELECT status FROM repo_requests'))[0]).toMatchObject({ status: 'rejected' });
    expect((await threadBodies(chat.threadId)).join('\n')).toMatch(
      /declined creating repository acme\/newrepo: not now/,
    );
    // a rejected request does not block a new one
    expect((await request(r, start.chatId)).result).toMatchObject({ status: 'pending' });
  });

  it('validates the request: names, visibility, project, who may ask', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const builder = await w.hire('Una', 'builder', 'senior');
    const { start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    for (const name of [
      'noslash',
      'a/b/c',
      'acme/../x',
      'acme/x y',
      'acme/-x',
      'acme/x.git',
      '-acme/x',
      'acme/$(rm)',
      'acme/',
    ])
      expect((await request(r, start.chatId, { name })).ok, name).toBe(false);
    expect((await request(r, start.chatId, { visibility: 'secret' })).ok).toBe(false);
    expect((await request(r, start.chatId, { description: 'two\nlines' })).ok).toBe(false);
    const nope = await request(r, start.chatId, { project: 'NOPE' });
    expect(nope.error).toMatch(/unknown project/);
    expect(await deskItems()).toHaveLength(0);
    const other = await openChat(r, builder.id, w.owner.id, w.owner.cookie);
    const denied = await request(r, other.start.chatId);
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/only the BA and the DevOps engineer/);
  });

  // Real use: the DevOps engineer is asked for a repository. Its chat is retired (it works through the CEO now), so the
  // request reaches `aom repo create` from its shift; the chat itself is refused.
  it('the DevOps engineer can request a repository from its shift; its chat is retired', async () => {
    await setup();
    // freshState() clears agents: hire the workstation's DevOps engineer the way pairing does, on the mock runtime.
    const ctx = w.t.app.ctx;
    const devopsId = await withAppendTx(ctx.pool, async (tx) => {
      const hire = await devopsHireEvent(tx, w.owner.id, w.owner.id, w.workstationId);
      if (!hire) throw new Error('no devops role');
      (hire.event.payload as { runtime: string }).runtime = 'mock';
      await ctx.store.append([hire], { tx });
      return (hire.event.payload as { agentId: string }).agentId;
    });
    expect(
      (await w.t.req('POST', '/api/chats', { cookie: w.owner.cookie, body: { agentId: devopsId } })).status,
    ).toBe(409);
    const from = r.received.length;
    await ok(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary: 'Create the repository acme/newrepo' },
      }),
      201,
    );
    await ctx.services.dispatcher.run();
    const start = (await r.waitFor('shift.start', (f: any) => f.kind === 'devops', 8000, from)) as any;
    r.accepted(start.shiftId);
    r.started(start.shiftId);
    const res = await request(r, start.shiftId);
    expect(res.ok, res.error).toBe(true);
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0].subkind).toBe('repo_create');
  });

  it('only the project owner approves; approving needs the owner workstation connected', async () => {
    await setup();
    const m = await addMember(w, 'repomgr');
    const mr = await connectMemberRunner(w, m);
    const ba = await hireFor(w, m, 'Gina', 'ba', 'senior');
    const { start } = await openChat(mr, ba.id, m.id, m.cookie);
    const asked = await request(mr, start.chatId);
    expect(asked.ok, asked.error).toBe(true);
    const items = await deskItems();
    expect(items).toHaveLength(1);
    // the manager sees it but cannot approve (it uses the owner's GitHub login)
    expect((await resolve(items[0].id, { resolution: 'approved' }, m.cookie)).status).toBe(403);
    expect((await q('SELECT status FROM repo_requests'))[0]).toMatchObject({ status: 'pending' });
    // the owner's workstation is offline: approval is refused and the request stays pending
    await hangUp(r);
    const refused = await resolve(items[0].id, { resolution: 'approved' });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code ?? refused.body.code).toBe('no_workstation');
    expect((await q('SELECT status FROM repo_requests'))[0]).toMatchObject({ status: 'pending' });
    r = await w.connectRunner();
    const from = r.received.length;
    expect((await resolve(items[0].id, { resolution: 'approved' })).status).toBe(200);
    const cmd = await nextCommand(r, from);
    expect(cmd.payload.name).toBe('acme/newrepo');
    // the command went to the owner's workstation only
    expect(
      (await q('SELECT workstation_id FROM runner_commands WHERE type=$1', ['repo.create']))[0],
    ).toMatchObject({
      workstation_id: w.workstationId,
    });
    mr.close();
  });

  it('a failure goes back to the desk and the thread; the repo is not added and the request can be repeated', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const { chat, start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    await request(r, start.chatId);
    const from = r.received.length;
    await resolve((await deskItems())[0].id, { resolution: 'approved' });
    const cmd = await nextCommand(r, from);
    r.send('command.result', {
      commandId: cmd.commandId ?? cmd.id,
      ok: true,
      result: {
        ok: false,
        error: 'acme/newrepo already exists on GitHub and is not an empty repository of me',
      },
    });
    await until(
      async () => (await deskItems()).some((i: any) => i.subkind === 'repo_create_failed'),
      5000,
      'alert',
    );
    const alert = (await deskItems()).find((i: any) => i.subkind === 'repo_create_failed');
    expect(alert.title).toBe('Could not create repository acme/newrepo');
    expect(alert.body).toContain('already exists');
    expect(alert.body).toContain('Nothing was added to project TOY');
    expect(alert.body).not.toContain('Retry is safe');
    expect((await q('SELECT status, error FROM repo_requests'))[0]).toMatchObject({ status: 'failed' });
    expect(await projectRepos()).toHaveLength(1);
    expect((await threadBodies(chat.threadId)).join('\n')).toMatch(
      /Creating repository acme\/newrepo failed: acme\/newrepo already exists/,
    );
    expect((await request(r, start.chatId)).result).toMatchObject({ status: 'pending' });
  });

  describe('retrying a failed request from its alert', () => {
    /** Asks, approves and fails once; returns what the retry tests need. */
    async function failedRequest(runner = r, over: { oldAlert?: boolean } = {}) {
      const ba = await w.hire('Grace', 'ba', 'senior');
      const { chat, start } = await openChat(runner, ba.id, w.owner.id, w.owner.cookie);
      await request(runner, start.chatId);
      const from = runner.received.length;
      await resolve((await deskItems())[0].id, { resolution: 'approved' });
      const cmd = await nextCommand(runner, from);
      runner.send('command.result', {
        commandId: cmd.commandId ?? cmd.id,
        ok: true,
        result: { ok: false, error: 'gh repo create failed: HTTP 502' },
      });
      await until(
        async () => (await deskItems()).some((i: any) => i.subkind === 'repo_create_failed'),
        5000,
        'alert',
      );
      const alert = (await deskItems()).find((i: any) => i.subkind === 'repo_create_failed');
      if (over.oldAlert) await q(`UPDATE desk_items SET options='[]'::jsonb WHERE id=$1`, [alert.id]);
      return { chat, start, cmd, alert };
    }
    const status = async () => (await q('SELECT status, workstation_id, error FROM repo_requests'))[0] as any;

    it('offers Retry and Dismiss; retry re-queues the same command and success adds the repo', async () => {
      await setup();
      const { chat, cmd, alert } = await failedRequest();
      expect(alert.options.map((o: any) => o.label)).toEqual(['Retry', 'Dismiss']);
      expect(alert.body).toContain('retry here');
      const from = r.received.length;
      expect((await resolve(alert.id, { resolution: 'approved' })).status).toBe(200);
      const again = await nextCommand(r, from);
      expect(again.payload).toEqual(cmd.payload);
      expect(await status()).toMatchObject({
        status: 'approved',
        workstation_id: w.workstationId,
        error: null,
      });
      expect((await deskItems()).some((i: any) => i.id === alert.id)).toBe(false);
      expect((await threadBodies(chat.threadId)).join('\n')).toMatch(
        /The project owner retried creating repository acme\/newrepo; .* is creating it now\./,
      );
      r.send('command.result', {
        commandId: again.commandId ?? again.id,
        ok: true,
        result: {
          ok: true,
          remoteUrl: 'https://github.com/acme/newrepo.git',
          localPath: '/home/me/src/newrepo',
        },
      });
      await until(async () => (await projectRepos()).length === 2, 5000, 'repo added');
      expect(await status()).toMatchObject({ status: 'created' });
      expect((await q('SELECT 1 FROM events WHERE type=$1', ['RepoCreateRetried'])).length).toBe(1);
    });

    it('an alert stored by the old code (no options) is retryable too', async () => {
      await setup();
      const { cmd, alert } = await failedRequest(r, { oldAlert: true });
      expect((await deskItems()).find((i: any) => i.id === alert.id).options).toEqual([]);
      const from = r.received.length;
      expect((await resolve(alert.id, { resolution: 'approved' })).status).toBe(200);
      expect((await nextCommand(r, from)).payload).toEqual(cmd.payload);
      expect(await status()).toMatchObject({ status: 'approved' });
    });

    // Real use: the owner acknowledged the failure alert straight away, then wanted to retry the request.
    it('an alert that was already acknowledged can still retry a request that is failed', async () => {
      await setup();
      const { cmd, alert } = await failedRequest();
      expect((await resolve(alert.id, { resolution: 'acknowledged' })).status).toBe(200);
      const from = r.received.length;
      expect((await resolve(alert.id, { resolution: 'approved' })).status).toBe(200);
      expect((await nextCommand(r, from)).payload).toEqual(cmd.payload);
      expect(await status()).toMatchObject({ status: 'approved' });
      expect(
        (
          await q(
            `SELECT count(*)::int AS n FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
            [alert.id],
          )
        )[0]!.n,
      ).toBe(1);
      // any other resolution of a closed alert is still refused
      expect((await resolve(alert.id, { resolution: 'acknowledged' })).status).toBe(409);
    });

    it('only the project owner can retry', async () => {
      await setup();
      const m = await addMember(w, 'retrymgr');
      const { alert } = await failedRequest();
      expect((await resolve(alert.id, { resolution: 'approved' }, m.cookie)).status).toBeGreaterThanOrEqual(
        403,
      );
      expect(await status()).toMatchObject({ status: 'failed' });
    });

    it('a request that is not failed cannot be retried; a second retry of the same alert is refused', async () => {
      await setup();
      const { alert } = await failedRequest();
      expect((await resolve(alert.id, { resolution: 'approved' })).status).toBe(200);
      const second = await resolve(alert.id, { resolution: 'approved' });
      expect(second.status).toBe(409);
      // the alert is open again but the request moved on (here: forced back to pending)
      await q("UPDATE desk_items SET status='open' WHERE id=$1", [alert.id]);
      const notFailed = await resolve(alert.id, { resolution: 'approved' });
      expect(notFailed.status).toBe(409);
      expect(notFailed.body.error?.code ?? notFailed.body.code).toBe('not_failed');
    });

    it('needs a connected workstation; the alert stays open and the request failed', async () => {
      await setup();
      const { alert } = await failedRequest();
      await hangUp(r);
      const refused = await resolve(alert.id, { resolution: 'approved' });
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code ?? refused.body.code).toBe('no_workstation');
      expect(await status()).toMatchObject({ status: 'failed' });
      expect((await deskItems()).some((i: any) => i.id === alert.id)).toBe(true);
      r = await w.connectRunner();
    });

    it('dismissing leaves the request failed and queues nothing', async () => {
      await setup();
      const { alert } = await failedRequest();
      const n = (await q('SELECT 1 FROM runner_commands WHERE type=$1', ['repo.create'])).length;
      expect((await post(`/api/desk/${alert.id}/dismiss`, {})).ok ?? true).toBeTruthy();
      expect(await status()).toMatchObject({ status: 'failed' });
      expect((await q('SELECT 1 FROM runner_commands WHERE type=$1', ['repo.create'])).length).toBe(n);
      expect((await deskItems()).some((i: any) => i.id === alert.id)).toBe(false);
    });
  });

  // The runner made the repository, but adding it to the project failed: only the add is undone, the failure is
  // recorded with true words, and Retry adds the existing repository on the server without asking the runner again.
  describe('a repository that exists but could not be added to the project', () => {
    const URL = 'https://github.com/acme/newrepo.git';
    const FAULT = 'forced fault secret_table_detail';
    /** The last event before the test: events of earlier tests stay in the store. */
    let since = 0;
    async function start() {
      await setup();
      since = Number((await q('SELECT coalesce(max(seq), 0) AS s FROM events'))[0]!.s);
    }

    async function withTrigger(on: 'project_repos' | 'events', when: string): Promise<() => Promise<void>> {
      await q(`CREATE OR REPLACE FUNCTION repo_create_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION '${FAULT}'; END $$`);
      await q(`CREATE TRIGGER repo_create_test_refuse BEFORE INSERT ON ${on}
        FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION repo_create_test_refuse()`);
      return async () => {
        await q(`DROP TRIGGER IF EXISTS repo_create_test_refuse ON ${on}`);
        await q('DROP FUNCTION IF EXISTS repo_create_test_refuse()');
      };
    }

    /** Asks, approves and answers "created" while the add is made to fail; returns the alert. */
    async function createdNotAdded() {
      const ba = await w.hire('Grace', 'ba', 'senior');
      const { chat, start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
      await request(r, start.chatId);
      const from = r.received.length;
      await resolve((await deskItems())[0].id, { resolution: 'approved' });
      const cmd = await nextCommand(r, from);
      r.send('command.result', {
        commandId: cmd.commandId ?? cmd.id,
        ok: true,
        result: { ok: true, remoteUrl: URL, localPath: '/home/me/src/newrepo' },
      });
      await until(
        async () => (await deskItems()).some((i: any) => i.subkind === 'repo_create_failed'),
        5000,
        'alert',
      );
      const alert = (await deskItems()).find((i: any) => i.subkind === 'repo_create_failed');
      return { chat, alert };
    }

    const countEvents = async (type: string) =>
      (
        await q(
          `SELECT count(*)::int AS n FROM events WHERE type=$1 AND payload->>'remoteUrl'=$2 AND seq > $3`,
          [type, URL, since],
        )
      )[0]!.n as number;
    const createCommands = async () =>
      (await q('SELECT 1 FROM runner_commands WHERE type=$1', ['repo.create'])).length;
    const reqStatus = async () => (await q('SELECT status FROM repo_requests'))[0]!.status as string;

    async function expectRecordedNotAdded(chat: any, alert: any) {
      expect(await reqStatus()).toBe('failed');
      expect(alert.title).toBe('acme/newrepo exists, but Guildwise could not add it to the project');
      expect(alert.options.map((o: any) => o.label)).toEqual(['Retry', 'Dismiss']);
      expect(alert.body).toContain(`acme/newrepo exists (${URL})`);
      expect(alert.body).toContain('could not add it to project TOY');
      expect(alert.body).toContain('Retry is safe');
      expect(alert.body).not.toMatch(/Could not create|Nothing was added|Atlas/);
      expect(alert.body).not.toContain('secret_table_detail'); // the SQL error stays in the log
      const notes = (await threadBodies(chat.threadId)).join('\n');
      expect(notes).toMatch(/Repository acme\/newrepo exists .* could not add it to project TOY/);
      expect(notes).not.toContain('secret_table_detail');
      // only the add was undone: no repository row, no add or completion event
      expect(await projectRepos()).toHaveLength(1);
      expect(await countEvents('ProjectRepoAdded')).toBe(0);
      expect(await countEvents('RepoCreateCompleted')).toBe(0);
      const failed = (await q(`SELECT payload FROM events WHERE type='RepoCreateFailed' AND seq > $1`, [
        since,
      ])) as any[];
      expect(failed).toHaveLength(1);
      expect(failed[0].payload).toMatchObject({
        alertDeskItemId: alert.id,
        remoteUrl: URL,
        localPath: '/home/me/src/newrepo',
        existing: false,
      });
      expect(failed[0].payload.error).not.toContain('secret_table_detail');
    }

    async function expectRetryAddsOnce(chat: any, alert: any) {
      const commands = await createCommands();
      const from = r.received.length;
      expect((await resolve(alert.id, { resolution: 'approved' })).status).toBe(200);
      expect(await reqStatus()).toBe('created');
      expect(await createCommands()).toBe(commands);
      await new Promise((x) => setTimeout(x, 200));
      expect(r.received.slice(from).filter((f: any) => f.command === 'repo.create')).toHaveLength(0);
      const repos = (await projectRepos()).filter((x) => x.remote_url === URL);
      expect(repos).toHaveLength(1);
      expect(await countEvents('ProjectRepoAdded')).toBe(1);
      expect(await countEvents('RepoCreateCompleted')).toBe(1);
      expect(
        (await q(`SELECT 1 FROM events WHERE type='RepoCreateRetried' AND seq > $1`, [since])).length,
      ).toBe(1);
      expect((await deskItems()).some((i: any) => i.id === alert.id)).toBe(false);
      expect((await threadBodies(chat.threadId)).join('\n')).toMatch(
        /Repository acme\/newrepo is ready .* was added to project TOY/,
      );
      // the request is created now: a second Retry of the same alert is refused and adds nothing
      await q("UPDATE desk_items SET status='open' WHERE id=$1", [alert.id]);
      const again = await resolve(alert.id, { resolution: 'approved' });
      expect(again.status).toBe(409);
      expect(again.body.error?.code ?? again.body.code).toBe('not_failed');
      expect(await countEvents('ProjectRepoAdded')).toBe(1);
    }

    it('a SQL error inside the add undoes only the add and records the failure; Retry adds it once', async () => {
      await start();
      const drop = await withTrigger('project_repos', `NEW.remote_url = '${URL}'`);
      let made: Awaited<ReturnType<typeof createdNotAdded>>;
      try {
        made = await createdNotAdded();
        await expectRecordedNotAdded(made.chat, made.alert);
      } finally {
        await drop();
      }
      await expectRetryAddsOnce(made.chat, made.alert);
    });

    it('an error after ProjectRepoAdded was appended leaves no half add; Retry adds it once', async () => {
      await start();
      const drop = await withTrigger('events', `NEW.type = 'RepoCreateCompleted'`);
      let made: Awaited<ReturnType<typeof createdNotAdded>>;
      try {
        made = await createdNotAdded();
        await expectRecordedNotAdded(made.chat, made.alert);
      } finally {
        await drop();
      }
      await expectRetryAddsOnce(made.chat, made.alert);
    });

    it('Retry needs no connected computer: the server adds the existing repository', async () => {
      await start();
      const drop = await withTrigger('project_repos', `NEW.remote_url = '${URL}'`);
      let made: Awaited<ReturnType<typeof createdNotAdded>>;
      try {
        made = await createdNotAdded();
      } finally {
        await drop();
      }
      await hangUp(r);
      const commands = await createCommands();
      expect((await resolve(made.alert.id, { resolution: 'approved' })).status).toBe(200);
      expect(await reqStatus()).toBe('created');
      expect(await createCommands()).toBe(commands);
      expect((await projectRepos()).filter((x) => x.remote_url === URL)).toHaveLength(1);
      r = await w.connectRunner();
    });
  });

  it('a result for a request that was not approved, or from another workstation, changes nothing', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const { start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    await request(r, start.chatId);
    const { applyRepoCreateResult } = await import('../src/commands/repo-create.ts');
    const id = (await q('SELECT id FROM repo_requests'))[0]!.id as string;
    await applyRepoCreateResult(
      w.t.app.ctx,
      w.workstationId,
      id,
      true,
      { ok: true, remoteUrl: 'https://github.com/acme/newrepo.git' },
      undefined,
    );
    expect((await q('SELECT status FROM repo_requests'))[0]).toMatchObject({ status: 'pending' });
    expect(await projectRepos()).toHaveLength(1);
  });

  it('agents can ask for a repository on GitLab, Azure DevOps and Bitbucket Cloud, with that provider name shape', async () => {
    await setup();
    const ba = await w.hire('Grace', 'ba', 'senior');
    const { start } = await openChat(r, ba.id, w.owner.id, w.owner.cookie);
    // wrong shapes are refused and name the shape
    const bad = [
      ['github', 'acme/mobile/app'],
      ['gitlab', 'app'],
      ['azure-devops', 'acme/app'],
      ['bitbucket-cloud', 'acme/team/app'],
      ['bitbucket-cloud', 'acme/app.git'],
    ] as const;
    for (const [provider, name] of bad) {
      const res = await request(r, start.chatId, { provider, name });
      expect(res.ok, `${provider} ${name}`).toBe(false);
    }
    const shape = await request(r, start.chatId, { provider: 'azure-devops', name: 'acme/app' });
    expect(shape.error).toMatch(/organization>\/<project>\/<repo>/);
    expect((await request(r, start.chatId, { provider: 'svn', name: 'acme/app' })).ok).toBe(false);
    expect(await deskItems()).toHaveLength(0);

    const cases = [
      {
        provider: 'gitlab',
        name: 'acme/mobile/barcode',
        label: 'GitLab',
        url: 'https://gitlab.com/acme/mobile/barcode.git',
        repo: 'barcode',
        host: undefined,
      },
      {
        provider: 'azure-devops',
        name: 'acme/Shop/web',
        label: 'Azure DevOps',
        url: 'https://dev.azure.com/acme/Shop/_git/web',
        repo: 'web',
        host: undefined,
      },
      {
        provider: 'bitbucket-cloud',
        name: 'acme/api',
        label: 'Bitbucket Cloud',
        url: 'https://bitbucket.org/acme/api.git',
        repo: 'api',
        host: undefined,
      },
      {
        provider: 'gitlab',
        name: 'team/tools',
        label: 'GitLab',
        url: 'https://git.example.com/team/tools.git',
        repo: 'tools',
        host: 'git.example.com',
      },
    ];
    for (const c of cases) {
      const asked = await request(r, start.chatId, {
        provider: c.provider,
        name: c.name,
        ...(c.host ? { host: c.host } : {}),
      });
      expect(asked.ok, asked.error).toBe(true);
      const item = (await deskItems()).find((i: any) => i.title === `Create repository ${c.name}`);
      expect(item.body).toContain(`Git host: ${c.label}`);
      expect(item.body).not.toContain('GitHub login');
      const from = r.received.length;
      expect((await resolve(item.id, { resolution: 'approved' })).status).toBe(200);
      const cmd = await nextCommand(r, from);
      expect(cmd.payload).toMatchObject({ provider: c.provider, name: c.name, projectKey: 'TOY' });
      if (c.host) expect(cmd.payload.host).toBe(c.host);
      r.send('command.result', {
        commandId: cmd.commandId ?? cmd.id,
        ok: true,
        result: { ok: true, remoteUrl: c.url, localPath: `/home/me/src/${c.repo}` },
      });
      await until(async () => (await projectRepos()).some((x) => x.name === c.repo), 5000, `${c.name} added`);
      const forge = (
        await q(`SELECT forge_kind FROM project_repos WHERE project_id=$1 AND name=$2`, [w.projectId, c.repo])
      )[0]!.forge_kind;
      expect(forge).toBe(c.provider);
    }
    // a GitHub request still sends no provider and keeps the old behaviour
    expect((await request(r, start.chatId, { name: 'acme/plain' })).ok).toBe(true);
    const gh = (await deskItems()).find((i: any) => i.title === 'Create repository acme/plain');
    const from = r.received.length;
    await resolve(gh.id, { resolution: 'approved' });
    expect((await nextCommand(r, from)).payload.provider).toBeUndefined();
  });
});
