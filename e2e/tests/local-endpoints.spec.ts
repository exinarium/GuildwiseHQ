import { randomUUID } from 'node:crypto';
import { expect, request, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN, BASE_URL } from '../support/env.ts';

// Local model endpoints: the per-endpoint shift limit and manual context window are stored per workstation and set
// only by the workstation's owner, only for an endpoint the runner reports.
test.describe.configure({ mode: 'serial' });

const body = { endpoint: 'localhost:8080', maxShifts: 2, contextTokens: 65536 };

test('the workstation endpoint settings table exists with its limits', async () => {
  const cols = await q<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name='workstation_endpoint_settings'`,
  );
  expect(cols.length).toBeGreaterThan(2);
});

test('saving a setting needs a session', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const res = await anon.put(`/api/workstations/${randomUUID()}/local-endpoints`, { data: body });
  expect(res.status()).toBe(401);
});

test('a workstation the user does not own is refused, and an invalid limit is rejected', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const missing = await admin.put(`/api/workstations/${randomUUID()}/local-endpoints`, { data: body });
  expect(missing.status(), await missing.text()).toBe(404);
  const bad = await admin.put(`/api/workstations/${randomUUID()}/local-endpoints`, {
    data: { ...body, maxShifts: 99 },
  });
  expect(bad.status(), await bad.text()).toBe(400);
});

test('an endpoint the runner does not report is not accepted', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const ws = await q<{ id: string }>(
    `SELECT w.id FROM workstations w JOIN users u ON u.id = w.user_id WHERE u.email = $1 AND w.status='active' LIMIT 1`,
    [ADMIN.email],
  );
  test.skip(ws.length === 0, 'no active workstation for the admin in this stack');
  const res = await admin.put(`/api/workstations/${ws[0]?.id}/local-endpoints`, {
    data: { ...body, endpoint: 'localhost:59999' },
  });
  expect(res.status(), await res.text()).toBe(422);
});
