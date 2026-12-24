import { randomUUID } from 'node:crypto';
import { OWNER_ONLY_LABEL } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevOpsRequestIn } from '../src/commands/devops.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { act, appoint, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * p3 card 4 (T4b): `aom ceo devops --again <earlier request id>`. The server checks the earlier request X (this
 * organization, filed by this CEO, same workstation, card, project and kind, done or failed, under 24 h old), gives the
 * new request X's job reference (`job_ref`, carried to the runner as `devops.jobRef`), and posts a system line naming the
 * repeat (S1). B1: a reworded repeat of a destructive or owner-reserved job is still owner-reserved: for a wake it is
 * refused as always the owner's (the GWP-600 owner-only floor), never executed and no request is filed.
 */
let w: World;
let r: FakeRunner;
let ceoId: string;
let wsName: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  ceoId = await appoint(w);
  wsName = (await q('SELECT name FROM workstations WHERE id=$1', [w.workstationId]))[0]!.name;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const orgOf = async () => (await q(`SELECT org_id FROM agents WHERE id=$1`, [ceoId]))[0]!.org_id as string;

/** An earlier request the CEO filed (as `createDevOpsRequestIn` files it for the CEO action), then finished. */
async function earlier(
  summary: string,
  over: { status?: string; byUser?: boolean; origin?: 'ceo' | 'chat' } = {},
): Promise<string> {
  const orgId = await orgOf();
  const { requestId } = await withAppendTx(w.t.app.ctx.pool, (tx) =>
    createDevOpsRequestIn(w.t.app.ctx, tx, {
      workstationId: w.workstationId,
      orgId,
      strictOrg: true,
      summary,
      requestedBy: over.byUser
        ? { kind: 'user', id: w.owner.id, name: 'Owner' }
        : { kind: 'agent', id: ceoId, name: 'Ada Prime' },
      origin: over.origin ?? 'ceo',
    }),
  );
  await q(`UPDATE devops_requests SET status=$2 WHERE id=$1`, [requestId, over.status ?? 'done']);
  return requestId;
}

async function clean() {
  await q(`TRUNCATE ceo_wakes, ceo_batches, ceo_flags`);
  // each case starts without an earlier recommendation on the desk (a second one would be answered "already there")
  await q(`DELETE FROM desk_items WHERE subkind='ceo_recommendation'`);
  await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE kind='ceo' AND status <> 'ended'`);
  await keepOnline(w);
}

/** A wake turn of the CEO (untrusted: triggered by outside text, when asked). */
async function turn(untrusted = false) {
  await clean();
  await wakeNow(w, 'desk_item', 'urgent');
  if (untrusted) await q(`UPDATE ceo_wakes SET untrusted=true`);
  return startCeoShift(w, r, r.received.length);
}

/** The CEO's devops calls the owner-only floor refused and recorded (GWP-600), newest last. */
const refusedRows = async () =>
  q(
    `SELECT * FROM ceo_actions WHERE action='devops' AND mode='refused' AND cause='owner_only' ORDER BY created_at`,
  );

const devops = async (shiftId: string, params: Record<string, unknown>) =>
  (await act(r, shiftId, 'devops', { workstation: wsName, ...params })).result as {
    status: string;
    message: string;
    result?: { requestId?: string };
  };

describe('p3 card 4: aom ceo devops --again', () => {
  it('refuses a repeat of a request it may not repeat, naming the reason', async () => {
    const start = await turn();
    const cases: Array<[string, () => Promise<string>, Record<string, unknown>]> = [
      ['not a DevOps request of this organization', async () => randomUUID(), {}],
      ['was not filed by you', () => earlier('look at the disk space', { byUser: true, origin: 'chat' }), {}],
      ['was not filed by you', () => earlier('look at the disk space', { origin: 'chat' }), {}],
      ['is still running', () => earlier('look at the disk space', { status: 'running' }), {}],
      ['is still queued', () => earlier('look at the disk space', { status: 'queued' }), {}],
      [
        'older than 24 hours',
        async () => {
          const id = await earlier('look at the disk space');
          await q(`UPDATE devops_requests SET created_at = created_at - interval '25 hours' WHERE id=$1`, [
            id,
          ]);
          return id;
        },
        {},
      ],
      [
        'was for another card',
        () => earlier('look at the disk space'),
        { card: (await w.card({ title: 'Another card' })).ref },
      ],
    ];
    for (const [why, make, extra] of cases) {
      const id = await make();
      const before = (await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n;
      const res = await devops(start.shiftId, { text: 'check the disk again', again: id, ...extra });
      expect(res.status, why).toBe('refused');
      expect(res.message, why).toContain(why);
      expect((await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n, why).toBe(before);
    }
  });

  it('a repeat inherits the job reference and posts a system line naming the earlier request', async () => {
    const start = await turn();
    const x = await earlier('Install Bun on the build machine');
    expect((await q(`SELECT job_ref FROM devops_requests WHERE id=$1`, [x]))[0]!.job_ref).toBe(x);
    const res = await devops(start.shiftId, { text: 'Please set up the Bun runtime for the team', again: x });
    expect(res.status, res.message).toBe('executed');
    const b = res.result?.requestId as string;
    expect((await q(`SELECT job_ref, summary FROM devops_requests WHERE id=$1`, [b]))[0]).toEqual({
      job_ref: x,
      summary: 'Please set up the Bun runtime for the team',
    });
    const lines = await q(
      `SELECT kind, body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at, event_seq`,
      [b],
    );
    // the CEO's own text first (the request comment), then the system line: out of the runner's remembered-yes key
    expect(lines[0]).toMatchObject({ kind: 'comment', body: 'Please set up the Bun runtime for the team' });
    const sys = lines.find((l) => l.kind === 'system');
    expect(sys?.body).toContain(
      `Declared a repeat of request ${x.slice(0, 8)}: Install Bun on the build machine.`,
    );
    expect(sys?.body).toContain('that approved job runs as approved');
    // a repeat of the repeat keeps the first job's reference
    await q(`UPDATE devops_requests SET status='done' WHERE id=$1`, [b]);
    const res2 = await devops(start.shiftId, { text: 'Bun again please', again: b });
    expect(res2.status, res2.message).toBe('executed');
    expect(
      (await q(`SELECT job_ref FROM devops_requests WHERE id=$1`, [res2.result?.requestId]))[0]!.job_ref,
    ).toBe(x);
    // without --again a CEO request is its own job; an owner request carries none
    const plain = await devops(start.shiftId, { text: 'look at the memory use' });
    const p = plain.result?.requestId as string;
    expect((await q(`SELECT job_ref FROM devops_requests WHERE id=$1`, [p]))[0]!.job_ref).toBe(p);
    const own = await earlier('look at the load', { byUser: true, origin: 'chat' });
    expect((await q(`SELECT job_ref FROM devops_requests WHERE id=$1`, [own]))[0]!.job_ref).toBeNull();
  });

  it('the brief carries devops.jobRef for a CEO request', async () => {
    const { buildDevopsShiftStart } = await import('../src/runner-gateway/brief.ts');
    const x = await earlier('Install Bun on the build machine');
    const start = (await buildDevopsShiftStart(w.t.app.ctx, x, randomUUID())) as {
      devops?: { jobRef?: string };
    } | null;
    expect(start?.devops?.jobRef).toBe(x);
    const own = await earlier('look at the load', { byUser: true, origin: 'chat' });
    const ownStart = (await buildDevopsShiftStart(w.t.app.ctx, own, randomUUID())) as {
      devops?: { jobRef?: string };
    } | null;
    expect(ownStart?.devops && 'jobRef' in ownStart.devops).toBe(false);
  });

  it("B1: a reworded repeat of a destructive job, from an untrusted wake, is refused as always the owner's, not executed", async () => {
    const start = await turn(true);
    const x = await earlier('deploy the production release of the web app');
    const before = (await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n;
    const refusedBefore = (await refusedRows()).length;
    const res = await devops(start.shiftId, { text: "run yesterday's job again", again: x });
    expect(res.status, res.message).toBe('refused');
    expect(res.message).toContain("always the owner's");
    // the repeated job's own wording names production: that is the reason, not deletion
    expect(res.message).toContain(OWNER_ONLY_LABEL.production_devops);
    expect(res.message).not.toContain(OWNER_ONLY_LABEL.deletion);
    expect((await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n).toBe(before);
    const refused = await refusedRows();
    expect(refused).toHaveLength(refusedBefore + 1);
    expect(refused.at(-1)!.result).toEqual({ ownerOnly: 'production_devops' });
  });

  it("B1: a repeat of a job the owner accepted as owner-reserved stays the owner's (refused for a wake), whatever both texts say", async () => {
    const start = await turn(true);
    const x = await earlier('tidy the build cache');
    const orgId = await orgOf();
    // the CEO's recommendation (owner-reserved) and the decided action the owner's Accept made, which filed X
    const rec = randomUUID();
    const row = (id: string, mode: string, status: string, extra: string, vals: unknown[]) =>
      q(
        `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, created_at, event_seq${extra})
         VALUES ($1, $2, 'devops.request', 'devops', $3, $4, 0.9, $5, now(), 0${vals.map((_v, i) => `, $${i + 6}`).join('')})`,
        [id, orgId, mode, status, randomUUID(), ...vals],
      );
    await row(rec, 'recommended', 'recommended', ', cause', ['reserved']);
    await row(randomUUID(), 'decided', 'done', ', accepted_from, result', [
      rec,
      JSON.stringify({ requestId: x }),
    ]);
    const before = (await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n;
    const refusedBefore = (await refusedRows()).length;
    const res = await devops(start.shiftId, { text: 'tidy it again', again: x });
    expect(res.status, res.message).toBe('refused');
    expect(res.message).toContain("always the owner's");
    // nothing names production: the work keeps its own reason
    expect(res.message).toContain(OWNER_ONLY_LABEL.deletion);
    expect(res.message).not.toContain(OWNER_ONLY_LABEL.production_devops);
    expect((await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n).toBe(before);
    const refused = await refusedRows();
    expect(refused).toHaveLength(refusedBefore + 1);
    expect(refused.at(-1)!.result).toEqual({ ownerOnly: 'deletion' });
  });
});
