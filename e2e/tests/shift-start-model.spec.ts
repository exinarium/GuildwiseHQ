import { expect, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN } from '../support/env.ts';

// GWP-408: a shift records the model it was started with (shifts.start_model, next to the effort). The shift view and
// the builder benchmark use it and fall back to the agent's model for shifts started before.
test.describe.configure({ mode: 'serial' });

test('the shifts table has a nullable start_model column', async () => {
  const col = await q<{ is_nullable: string; column_default: string | null }>(
    `SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name='shifts' AND column_name='start_model'`,
  );
  expect(col).toHaveLength(1);
  expect(col[0]?.is_nullable).toBe('YES');
  expect(col[0]?.column_default).toBeNull();
});

test('dispatched shifts have their start model recorded and the shift view shows it', async () => {
  const recorded = await q<{ id: string; start_model: string; model: string }>(
    `SELECT id, start_model, model FROM shifts WHERE start_model IS NOT NULL ORDER BY started_at DESC LIMIT 20`,
  );
  expect(recorded.length).toBeGreaterThan(0);
  const events = await q<{ c: string }>(`SELECT count(*) AS c FROM events WHERE type = 'ShiftModelRecorded'`);
  expect(Number(events[0]?.c)).toBeGreaterThanOrEqual(recorded.length);

  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const res = await admin.get('/api/shifts');
  expect(res.status(), await res.text()).toBe(200);
  const shifts = (await res.json()).shifts as { id: string; model: string; startModel?: string | null }[];
  const byId = new Map(shifts.map((s) => [s.id, s]));
  let seen = 0;
  for (const r of recorded) {
    const s = byId.get(r.id);
    if (!s) continue;
    seen++;
    expect(s.model).toBe(r.start_model);
    expect(s.startModel).toBe(r.start_model);
  }
  expect(seen).toBeGreaterThan(0);
});

test('a shift without a start model still shows its model and the benchmark does not fail', async () => {
  const legacy = await q<{ id: string; model: string }>(
    `SELECT id, model FROM shifts WHERE start_model IS NULL AND model IS NOT NULL LIMIT 1`,
  );
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  if (legacy[0]) {
    const res = await admin.get(`/api/shifts/${legacy[0].id}`);
    expect(res.status()).toBe(200);
    const s = await res.json();
    expect(s.model).toBe(legacy[0].model);
    expect(s.startModel ?? null).toBeNull();
  }
  const bench = await admin.get('/api/costs/benchmark');
  expect(bench.status(), await bench.text()).toBe(200);
  const csv = await admin.get('/api/costs/benchmark/export.csv');
  expect(csv.status()).toBe(200);
});
