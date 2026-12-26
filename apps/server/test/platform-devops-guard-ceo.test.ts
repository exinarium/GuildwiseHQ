import { randomUUID } from 'node:crypto';
import {
  type CeoPolicy,
  involvementPreset,
  OWNER_ONLY_LABEL,
  PLATFORM_DEVOPS_GUARD,
  streamId,
} from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { act, appoint, ledgerEntry, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { clearPlatformTeam, designatePlatformTeam } from './helpers/platform-team.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

// GWP-596: Ada is held to the same platform guard as the agents, on `ceo devops` and on her "Let DevOps fix it" answer.

let w: World;
let r: FakeRunner;
let org: string;
let shiftId: string;
let cardId: string;
let cardRef: string;
let projectKey: string;

const DEPLOY = PLATFORM_DEVOPS_GUARD.find((g) => g.id === 'hosted_deploy')!.name;

const handsOff = async () => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset('hands_off') },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const fileAda = async (text: string) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  return act(r, shiftId, 'devops', { text, card: cardRef, project: projectKey }, { key: randomUUID() });
};
const raiseEnv = async (question: string) => {
  const id = randomUUID();
  await w.t.app.ctx.store.append([
    {
      streamId: streamId.desk(id),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: id,
          cardId,
          askedBy: { kind: 'system' },
          doing: 'testing',
          question,
          subkind: 'environment_problem',
          options: [
            { id: 'env-devops', label: 'Let DevOps fix it' },
            { id: 'env-fixed', label: 'It is fixed' },
          ],
          blocking: true,
          routedTo: 'manager',
          chainLevel: 'desk',
          dedupLedgerIds: [],
          affectedCardIds: [cardId],
          pinned: false,
          data: { workstationId: w.workstationId },
        },
      } as never,
      actor: SYSTEM_ACTOR,
      scope: orgScope(org),
    },
  ]);
  return id;
};
const adaAnswers = async (id: string) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  const ev = await ledgerEntry(w, 'Fix a broken test environment through DevOps');
  return act(
    r,
    shiftId,
    'answer',
    { item: id, option: 'env-devops' },
    { key: randomUUID(), evidence: [`ledger:${ev}`] },
  );
};
const requestOf = async (deskItemId: string) =>
  (await q(`SELECT * FROM devops_requests WHERE context->>'deskItemId'=$1`, [deskItemId]))[0];

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  org = w.owner.id;
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r, r.received.length)).shiftId;
  const card = (
    await ok<any>(
      w.t.req('POST', '/api/cards', {
        cookie: w.owner.cookie,
        body: {
          projectId: w.projectId,
          title: 'Platform fix',
          cardType: 'feature',
          fields: {},
          specify: true,
        },
      }),
      201,
    )
  ).card;
  cardId = card.id;
  cardRef = card.ref;
  projectKey = String((await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]!.key);
  await handsOff();
});
afterEach(async () => {
  await clearPlatformTeam(w.t);
  await q(`UPDATE devops_requests SET status='done' WHERE status IN ('queued','running','needs_approval')`);
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

describe('Ada asks DevOps on the platform project', () => {
  it('ordinary work is filed', async () => {
    await designatePlatformTeam(w.t, org, w.projectId);
    const res = await fileAda('reinstall node_modules from the lockfile');
    expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
  });

  it('a request that touches the guard is refused, naming the guard', async () => {
    await designatePlatformTeam(w.t, org, w.projectId);
    const res = await fileAda('deploy this fix to production');
    expect(res.result.status, JSON.stringify(res.result)).toBe('refused');
    expect(JSON.stringify(res.result)).toContain(`platform guard \\"${DEPLOY}\\"`);
  });

  it("off the platform project the same text goes its usual way (the owner's, refused by the owner-only floor, no guard)", async () => {
    const before = (await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n;
    const res = await fileAda('deploy this fix to production');
    expect(res.result.status, JSON.stringify(res.result)).toBe('refused');
    expect(JSON.stringify(res.result)).not.toContain('platform guard');
    expect(JSON.stringify(res.result)).toContain("always the owner's");
    // the real reason: production DevOps work, not deletion
    expect(JSON.stringify(res.result)).toContain(OWNER_ONLY_LABEL.production_devops);
    expect(JSON.stringify(res.result)).not.toContain(OWNER_ONLY_LABEL.deletion);
    expect((await q(`SELECT count(*)::int AS n FROM devops_requests`))[0]!.n).toBe(before);
  });
});

describe('Ada answers "Let DevOps fix it" on the platform project', () => {
  it('a question that touches the guard files no request', async () => {
    await designatePlatformTeam(w.t, org, w.projectId);
    const id = await raiseEnv('restart the hosted server so the tests can reach it');
    const res = await adaAnswers(id);
    expect(res.result.status, JSON.stringify(res.result)).not.toBe('executed');
    expect(JSON.stringify(res)).toContain(DEPLOY);
    expect(await requestOf(id)).toBeUndefined();
  });

  it('an ordinary question is filed as hers', async () => {
    await designatePlatformTeam(w.t, org, w.projectId);
    const id = await raiseEnv('The test database is down');
    const res = await adaAnswers(id);
    expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
    expect(await requestOf(id)).toMatchObject({ origin: 'ceo', requested_by_kind: 'agent' });
  });
});
