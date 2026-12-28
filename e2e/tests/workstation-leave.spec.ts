import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// `guildwise-runner leave <pairing>` tells the server this computer leaves. The test runner is a mock (simulated,
// unsigned) one, so the server must refuse and unlink nothing; the one-shot route must also refuse a socket without a
// runner token. Nothing here may change the workstation.
test.describe.configure({ mode: 'serial' });

const LEAVER = { email: 'leaver@e2e.test', name: 'E2E Leaver', password: 'leaver-password-12345' };

test('leave from an unsigned runner is refused and the workstation stays active; the route refuses a bare socket', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, LEAVER);
  const api = await apiAs(LEAVER.email, LEAVER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  const home = paths.runnerHome('leave-unsigned');
  pairRunner(BASE_URL, code, 'Leave Box', home);
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  const id = list.find((w) => w.name === 'Leave Box')?.id as string;
  expect(id).toBeTruthy();

  const run = spawnSync('node', [paths.runnerBin, 'leave', 'Leave Box', '--json', '--data-dir', home], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = JSON.parse(run.stdout.trim().split('\n').pop() as string);
  expect(run.status).toBe(1);
  expect(['refused', 'unreachable', 'older_server']).toContain(line.outcome);
  expect(line.outcome).not.toBe('left');

  const row = (await q<{ status: string }>('SELECT status FROM workstations WHERE id=$1', [id]))[0]!;
  expect(row.status).not.toBe('unlinked');
  const events = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM events WHERE type='WorkstationUnlinked' AND stream_id=$1`,
    [id],
  );
  expect(events[0]!.n).toBe(0);

  // a bare socket on the one-shot route (no runner token) is closed, never accepted
  const url = `${BASE_URL.replace(/^http/, 'ws')}/api/runner/leave`;
  const outcome = await new Promise<string>((resolve) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => resolve('open-timeout'), 10_000);
    ws.onclose = (e) => {
      clearTimeout(t);
      resolve(`closed ${e.code}`);
    };
    ws.onerror = () => {};
  });
  expect(outcome).not.toBe('open-timeout');
  await pool.end();
});
