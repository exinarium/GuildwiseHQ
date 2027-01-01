import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyDevopsRejection, devopsParkBackoffMs, parkedText } from '../src/commands/devops-park.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

const SHIFT = {
  org_id: '11111111-1111-4111-8111-111111111111',
  agent_id: '22222222-2222-4222-8222-222222222222',
};
const CMD =
  'guildwise-runner devops grant 11111111-1111-4111-8111-111111111111 --agent 22222222-2222-4222-8222-222222222222';
const GRANT_DETAIL = `DevOps is not granted to this agent on this workstation. The grant is a one-time step: run \`${CMD}\` in a terminal`;

describe('classifyDevopsRejection', () => {
  it('takes the structured field of a new runner', () => {
    const b = classifyDevopsRejection(
      {
        reason: 'devops_blocked',
        devopsBlocked: {
          cause: 'grant',
          ...{ orgId: SHIFT.org_id, agentId: SHIFT.agent_id },
          missing: 'the grant',
          command: CMD,
        },
      },
      SHIFT,
    );
    expect(b).toMatchObject({ cause: 'grant', missing: 'the grant', command: CMD });
  });
  it('ignores a field for another organisation or agent, and an unknown cause', () => {
    const base = { orgId: SHIFT.org_id, agentId: SHIFT.agent_id, missing: 'x' };
    expect(
      classifyDevopsRejection(
        { reason: 'internal', devopsBlocked: { ...base, cause: 'grant', orgId: SHIFT.agent_id } },
        SHIFT,
      ),
    ).toBeNull();
    expect(
      classifyDevopsRejection({ reason: 'internal', devopsBlocked: { ...base, cause: 'future' } }, SHIFT),
    ).toBeNull();
  });
  it('recognises the text of an older runner', () => {
    expect(classifyDevopsRejection({ reason: 'internal', detail: GRANT_DETAIL }, SHIFT)).toMatchObject({
      cause: 'grant',
      orgId: SHIFT.org_id,
      agentId: SHIFT.agent_id,
      command: CMD,
    });
    // The same refusal in the words of a newer Guildwise app, still without the structured field.
    const newer = GRANT_DETAIL.replace('on this workstation', 'on this computer');
    expect(classifyDevopsRejection({ reason: 'internal', detail: newer }, SHIFT)).toMatchObject({
      cause: 'grant',
      command: CMD,
    });
    const box = classifyDevopsRejection(
      {
        reason: 'internal',
        detail:
          'DevOps cannot work on this computer yet: bubblewrap is missing. Nothing was run. Fix it on the computer, then run `guildwise-runner setup` again.',
      },
      SHIFT,
    );
    expect(box).toMatchObject({
      cause: 'box',
      missing: 'bubblewrap is missing',
      command: 'guildwise-runner setup',
    });
  });
  it('leaves a local no and any other rejection alone', () => {
    expect(
      classifyDevopsRejection({ reason: 'internal', detail: GRANT_DETAIL, refusedLocally: true }, SHIFT),
    ).toBeNull();
    expect(classifyDevopsRejection({ reason: 'internal', detail: 'something else broke' }, SHIFT)).toBeNull();
    expect(classifyDevopsRejection({ reason: 'busy', detail: GRANT_DETAIL }, SHIFT)).toBeNull();
  });
});

describe('devopsParkBackoffMs', () => {
  const min = (n: number, push: boolean) => devopsParkBackoffMs(n, push) / 60_000;
  it('doubles and caps (push: 4 to 30 min, older runner: 3 to 15 min)', () => {
    expect([1, 2, 3, 4, 5, 50].map((n) => min(n, true))).toEqual([4, 8, 16, 30, 30, 30]);
    expect([1, 2, 3, 4, 5, 50].map((n) => min(n, false))).toEqual([3, 6, 12, 15, 15, 15]);
  });
  it('allows at most 6 refusals in the first hour', () => {
    for (const push of [true, false]) {
      let t = 0;
      let n = 1; // the refusal that began the park
      for (let i = 1; ; i++) {
        t += devopsParkBackoffMs(i, push);
        if (t > 60 * 60_000) break;
        n++;
      }
      expect(n).toBeLessThanOrEqual(6);
    }
  });
});

describe('parkedText', () => {
  it('names the workstation, what is missing, where to fix it and the parked requests', () => {
    const t = parkedText(
      'Studio',
      {
        cause: 'grant',
        orgId: 'o',
        agentId: 'a',
        missing: 'the DevOps grant for this organisation',
        command: CMD,
      },
      [{ summary: 'one' }, { summary: 'two' }],
    );
    expect(t.title).toBe(
      `DevOps cannot work on Studio: the DevOps grant for this organisation. Fix: run \`${CMD}\` once in a terminal on Studio`,
    );
    expect(t.body).toContain('2 DevOps requests are parked');
    expect(t.body).toContain('- one');
  });
});

describe('parking DevOps work', () => {
  let w: World;
  let r: FakeRunner;
  beforeAll(async () => {
    w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
    r = await w.connectRunner({ hello: false });
    r.hello({ capabilities: ['devops-state:1'] });
    await r.waitFor('welcome');
  });
  afterAll(async () => {
    r.close();
    await w.t.close();
    await closeAdminPool();
  });

  const dispatcher = () => w.t.app.ctx.services.dispatcher;
  const request = (summary: string) =>
    ok<{ id?: string; requestId?: string }>(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary },
      }),
      201,
    );
  const statuses = async () =>
    (await q(`SELECT summary, status FROM devops_requests ORDER BY created_at, id`)).map(
      (x: any) => `${x.summary}:${x.status}`,
    );
  const items = async () => q(`SELECT * FROM desk_items WHERE subkind='devops_parked' ORDER BY created_at`);

  /** One dispatcher pass; returns the DevOps shifts the runner was offered. */
  async function pass() {
    r.heartbeat();
    // The heartbeat is handled (last_seen_at is at the moved clock) before the pass reads the queue.
    await r.barrier();
    const from = r.received.length;
    await dispatcher().run();
    // Every shift.start the pass sent has arrived: frames on one socket keep their order.
    await r.barrier();
    return r.received
      .slice(from)
      .filter((f: any) => f.type === 'shift.start' && f.kind === 'devops') as any[];
  }
  async function refuse(shiftId: string, how: 'new' | 'old') {
    const row = (await q('SELECT org_id, agent_id FROM shifts WHERE id=$1', [shiftId]))[0] as any;
    if (how === 'new')
      r.rejected(shiftId, 'devops_blocked', {
        detail: 'DevOps is not granted to this agent on this workstation.',
        devopsBlocked: {
          cause: 'grant',
          orgId: row.org_id,
          agentId: row.agent_id,
          missing: 'the DevOps grant for this organisation',
          command: 'guildwise-runner devops grant x',
        },
      });
    else r.rejected(shiftId, 'internal', { detail: GRANT_DETAIL });
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'ended']))[0],
      3000,
      'ended',
    );
  }

  it('parks on a missing grant: one Desk item, requests stay queued, few probes in an hour, resumes in order', async () => {
    await request('first');
    await request('second');
    const [s1] = await pass();
    expect(s1).toBeTruthy();
    await refuse(s1.shiftId, 'new');

    expect(await statuses()).toEqual(['first:queued', 'second:queued']);
    const created = await q(`SELECT created_at FROM devops_requests ORDER BY created_at, id`);
    expect(created).toHaveLength(2);
    const parks = await q('SELECT * FROM devops_parks WHERE resumed_at IS NULL');
    expect(parks).toHaveLength(1);
    expect(await items()).toHaveLength(1);

    // an hour with the grant still missing: a handful of offers, all refused again
    let offers = 1;
    for (let i = 0; i < 60; i++) {
      w.t.clock.advance(60_000);
      const started = await pass();
      for (const s of started) {
        offers++;
        await refuse(s.shiftId, 'new');
      }
    }
    expect(offers).toBeLessThanOrEqual(6);
    expect(offers).toBeGreaterThan(1);
    expect(await statuses()).toEqual(['first:queued', 'second:queued']);
    // still exactly one item (the repeats are counted on it), never a rejection-storm item
    const open = await items();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ status: 'open', kind: 'alert' });
    expect(Number((open[0] as any).repeat_count)).toBe(offers);
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='worktree_rejections'`)).toHaveLength(0);
    // the thread says it once
    const msgs = await q(`SELECT 1 FROM thread_messages WHERE body LIKE 'Parked:%'`);
    expect(msgs).toHaveLength(1);

    // the grant comes back: the next pass (after the agent's cooldown) offers the oldest request again
    const org = (parks[0] as any).org_id;
    const agent = (parks[0] as any).agent_id;
    r.send('devops.state', { grants: [{ orgId: org, agentId: agent }], boxes: [] });
    await until(
      async () => (await q('SELECT 1 FROM devops_parks WHERE resumed_at IS NOT NULL'))[0],
      3000,
      'resumed',
    );
    w.t.clock.advance(31_000);
    const resumed = await pass();
    expect(resumed).toHaveLength(1);
    const first = (
      await q(`SELECT summary FROM devops_requests WHERE shift_id=$1`, [resumed[0].shiftId])
    )[0] as any;
    expect(first.summary).toBe('first');
    const item = (await items())[0] as any;
    expect(item.status).not.toBe('open');
    expect(item.answer ?? '').toContain('can work on');
  });

  it('parks on the text of an older runner, resumes when a probe is accepted, and leaves other internal errors alone', async () => {
    // the shift offered after the last resume is still open: refuse it the old way
    const open = (await q(`SELECT id FROM shifts WHERE kind='devops' AND status <> 'ended'`)) as any[];
    expect(open).toHaveLength(1);
    await refuse(open[0].id, 'old');
    expect(await q('SELECT 1 FROM devops_parks WHERE resumed_at IS NULL')).toHaveLength(1);
    expect(await items()).toHaveLength(2); // the first (closed) and the new one
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='devops_parked' AND status='open'`)).toHaveLength(
      1,
    );

    // the first probe of this park is offered after its backoff; accepting it ends the park
    expect(await pass()).toHaveLength(0);
    w.t.clock.advance(31 * 60_000);
    const [probe] = await pass();
    expect(probe).toBeTruthy();
    r.accepted(probe.shiftId);
    await until(
      async () => (await q(`SELECT 1 FROM devops_parks WHERE resumed_how='shift_accepted'`))[0],
      3000,
      'resumed by the accepted probe',
    );
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='devops_parked' AND status='open'`)).toHaveLength(
      0,
    );

    // any other internal refusal keeps today's path: re-queued, no park
    r.rejected(probe.shiftId, 'internal', { detail: 'disk full' });
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [probe.shiftId, 'ended']))[0],
      3000,
      'ended',
    );
    expect(await q('SELECT 1 FROM devops_parks WHERE resumed_at IS NULL')).toHaveLength(0);
    expect((await statuses()).every((x) => x.endsWith(':queued'))).toBe(true);
  });

  it('box cause: parks on a broken box and resumes when devops.state reports that runtime working again', async () => {
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    w.t.clock.advance(31_000);
    const [s1] = await pass();
    expect(s1).toBeTruthy();
    const row = (await q('SELECT org_id, agent_id FROM shifts WHERE id=$1', [s1.shiftId]))[0] as any;
    r.rejected(s1.shiftId, 'devops_blocked', {
      detail: 'DevOps cannot work on this computer yet: bubblewrap is missing.',
      devopsBlocked: {
        cause: 'box',
        orgId: row.org_id,
        agentId: row.agent_id,
        missing: 'bubblewrap is missing',
        command: 'guildwise-runner setup',
      },
    });
    await until(
      async () => (await q(`SELECT 1 FROM devops_parks WHERE resumed_at IS NULL AND cause='box'`))[0],
      3000,
      'box park',
    );
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='devops_parked' AND status='open'`)).toHaveLength(
      1,
    );
    const runtime = ((await q('SELECT runtime FROM agents WHERE id=$1', [row.agent_id]))[0] as any).runtime;

    // another runtime reported working, or this one still broken: the park stays
    r.send('devops.state', {
      grants: [],
      boxes: [
        { runtime: `${runtime}-other`, missing: null },
        { runtime, missing: 'bubblewrap is missing' },
      ],
    });
    await r.barrier();
    expect(await q('SELECT 1 FROM devops_parks WHERE resumed_at IS NULL')).toHaveLength(1);

    r.send('devops.state', { grants: [], boxes: [{ runtime, missing: null }] });
    await until(
      async () => (await q(`SELECT 1 FROM devops_parks WHERE resumed_how='runner_state' AND cause='box'`))[0],
      3000,
      'box resumed',
    );
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='devops_parked' AND status='open'`)).toHaveLength(
      0,
    );
  });

  it('GWP-934: a Mac park with the bubblewrap reason resumes by itself once the runtime DevOps uses reports its box working; another runtime with no box neither parks nor holds it', async () => {
    await q(`UPDATE shifts SET status='ended' WHERE kind='devops' AND status <> 'ended'`);
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    w.t.clock.advance(31_000);
    const [s1] = await pass();
    expect(s1).toBeTruthy();
    const row = (await q('SELECT org_id, agent_id FROM shifts WHERE id=$1', [s1.shiftId]))[0] as any;
    const runtime = ((await q('SELECT runtime FROM agents WHERE id=$1', [row.agent_id]))[0] as any).runtime;
    const parks = async () => (await q('SELECT 1 FROM devops_parks WHERE resumed_at IS NULL')).length;
    const before = await parks();

    // an installed runtime DevOps does not use, with no box on this computer: reported, but nothing is parked
    r.send('devops.state', {
      grants: [],
      boxes: [
        { runtime, missing: null },
        {
          runtime: 'codex',
          missing: 'The DevOps engineer cannot run on Codex on a Mac yet. Use Claude Code.',
        },
      ],
    });
    await r.barrier();
    expect(await parks()).toBe(before);

    // the old runner on a Mac: refused with the bubblewrap reason and parked
    r.rejected(s1.shiftId, 'devops_blocked', {
      detail:
        'DevOps cannot work on this computer yet: bubblewrap is not installed (apt install bubblewrap).',
      devopsBlocked: {
        cause: 'box',
        orgId: row.org_id,
        agentId: row.agent_id,
        missing: 'bubblewrap is not installed (apt install bubblewrap)',
        command: 'guildwise-runner setup',
      },
    });
    await until(
      async () => (await q(`SELECT 1 FROM devops_parks WHERE resumed_at IS NULL AND cause='box'`))[0],
      3000,
      'box park',
    );

    // the updated runner reconnects and reports: its runtime's box works, the unused one still has none
    r.send('devops.state', {
      grants: [],
      boxes: [
        { runtime, missing: null },
        {
          runtime: 'codex',
          missing: 'The DevOps engineer cannot run on Codex on a Mac yet. Use Claude Code.',
        },
      ],
    });
    await until(
      async () =>
        (await q(`SELECT 1 FROM devops_parks WHERE resumed_at IS NULL AND cause='box'`)).length === 0,
      3000,
      'resumed with no manual step',
    );
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='devops_parked' AND status='open'`)).toHaveLength(
      0,
    );
  });

  it('isolation: a park of another key or workstation does not hold this one back', async () => {
    // end the open shift of the previous test
    await q(`UPDATE shifts SET status='ended' WHERE kind='devops' AND status <> 'ended'`);
    const org = ((await q('SELECT org_id FROM devops_requests LIMIT 1'))[0] as any).org_id;
    const agent = ((await q('SELECT devops_agent_id FROM devops_requests LIMIT 1'))[0] as any)
      .devops_agent_id;
    const other = '99999999-9999-4999-8999-999999999999';
    const ws2 = { workstationId: randomUUID() };
    await q(
      `INSERT INTO workstations (id, user_id, name, token_hash, status, paired_at, connected)
       SELECT $1, user_id, 'Other', $2, 'active', now(), false FROM workstations WHERE id=$3`,
      [ws2.workstationId, randomUUID(), w.workstationId],
    );
    const mk = (wsId: string, orgId: string, agentId: string) =>
      q(
        `INSERT INTO devops_parks (id, workstation_id, org_id, agent_id, cause, missing, next_probe_at, parked_at)
         VALUES (gen_random_uuid(), $1,$2,$3,'grant','x',$4,$4)`,
        [wsId, orgId, agentId, new Date(w.t.clock.now().getTime() + 3_600_000)],
      );
    await mk(w.workstationId, other, agent); // another organisation on W
    await mk(w.workstationId, org, other); // another DevOps engineer on W
    await mk(ws2.workstationId, org, agent); // another workstation
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    w.t.clock.advance(31_000);
    const started = await pass();
    expect(started).toHaveLength(1); // the unparked key on W still dispatches
  });
});
