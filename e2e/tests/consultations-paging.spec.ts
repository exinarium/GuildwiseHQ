import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN, DATABASE_URL, ROOT, runEmail } from '../support/env.ts';

// The consultations list pages through the shared keyset helper: walking it page by page returns every consultation once,
// in the order opened_at (newest first) then id, and a cursor that is damaged or made for other filters is refused.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: runEmail('cpage-owner'), name: 'Paging Owner', password: 'paging-password-12345' };

let api: APIRequestContext;
let asker = '';
let orgId = '';
const made: string[] = [];

const list = async (query: string) => {
  const r = await api.get(`/api/consultations?${query}`);
  return { status: r.status(), body: await r.json() };
};

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  const [a] = await q<{ id: string }>('SELECT id FROM agents WHERE org_id=$1 LIMIT 1', [orgId]);
  if (!a) throw new Error('the organization has no agent to ask from');
  asker = a.id;
  for (let i = 0; i < 7; i++) {
    const id = randomUUID();
    made.push(id);
    await q(
      `INSERT INTO consultations (id, org_id, asker_kind, asker_agent_id, status, outcome, end_reason, end_detail,
                                  max_rounds, deadline_at, opened_at, ended_at, updated_at)
       VALUES ($1,$2,'agent',$3,'ended','answer','answered',$4,3, now(), $5::timestamptz, now(), now())`,
      // three of them opened at the same moment: the id decides their order
      [
        id,
        orgId,
        asker,
        `pagingmarker ${i}`,
        i >= 1 && i <= 3 ? '2026-01-01T10:00:00Z' : `2026-01-0${i + 1}T09:00:00Z`,
      ],
    );
  }
});

test.afterAll(async () => {
  await api?.dispose();
});

test('walking the list page by page returns each consultation once, in opened_at then id order', async () => {
  const expected = (
    await q<{ id: string }>(
      'SELECT id FROM consultations WHERE id = ANY($1::uuid[]) ORDER BY opened_at DESC, id DESC',
      [made],
    )
  ).map((r) => r.id);
  const walked: string[] = [];
  const sizes: number[] = [];
  let cursor = '';
  for (let pages = 0; pages < 10; pages++) {
    const { status, body } = await list(
      `agentId=${asker}&q=pagingmarker&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    expect(status, JSON.stringify(body)).toBe(200);
    walked.push(...body.rows.map((r: { id: string }) => r.id));
    sizes.push(body.rows.length);
    if (!body.next) break;
    cursor = body.next;
  }
  expect(sizes).toEqual([2, 2, 2, 1]);
  expect(new Set(walked).size).toBe(7);
  expect(walked).toEqual(expected);
});

test('a cursor made for other filters, a garbage cursor and a tampered one are refused with invalid_cursor', async () => {
  const first = await list(`agentId=${asker}&q=pagingmarker&limit=2`);
  expect(first.status).toBe(200);
  const next = first.body.next as string;
  expect(next).toBeTruthy();
  const parts = JSON.parse(Buffer.from(next, 'base64url').toString('utf8')) as string[];
  parts[1] = 'not-a-uuid';
  const tampered = Buffer.from(JSON.stringify(parts)).toString('base64url');
  for (const query of [
    `agentId=${asker}&q=otherword&limit=2&cursor=${encodeURIComponent(next)}`,
    `agentId=${asker}&q=pagingmarker&kind=group&limit=2&cursor=${encodeURIComponent(next)}`,
    `agentId=${asker}&q=pagingmarker&limit=2&cursor=bogus`,
    `agentId=${asker}&q=pagingmarker&limit=2&cursor=${encodeURIComponent(tampered)}`,
  ]) {
    const r = await list(query);
    expect(r.status, query).toBe(400);
    expect(r.body.error.code, query).toBe('invalid_cursor');
  }
});
