import type { WorkstationDto } from '@aom/shared';
import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../mocks/db.ts';
import { waitHandlers } from '../mocks/handlers-waits.ts';

/** The mock paths are relative, so they match on the page's own origin. */
const BASE = globalThis.location.origin;
const ask = (path: string, body?: unknown) =>
  getResponse(
    waitHandlers,
    new Request(`${BASE}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
  );
const ws = (id: string, name: string) =>
  ({ id, name, git: { connections: [], checkedAt: null } }) as unknown as WorkstationDto;

describe('mock answers for the waiting screens', () => {
  let saved: WorkstationDto[];
  beforeEach(() => {
    vi.useFakeTimers();
    saved = db.workstations;
    db.workstations = [ws('w1', 'Sam’s PC'), ws('w2', 'Slow box')];
  });
  afterEach(() => {
    db.workstations = saved;
    vi.useRealTimers();
  });

  it('Check again reports a new git stamp after a few seconds; "Slow box" never answers', async () => {
    expect((await ask('/api/workstations/w1/git/recheck', {}))?.status).toBe(202);
    await ask('/api/workstations/w2/git/recheck', {});
    expect(db.workstations[0]?.git?.checkedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(db.workstations[0]?.git?.checkedAt).not.toBeNull();
    expect(db.workstations[1]?.git?.checkedAt).toBeNull();
  });

  it('SSH and GitHub access changes answer the same way', async () => {
    await ask('/api/workstations/w1/git/ssh', { provider: 'github', op: 'check' });
    await vi.advanceTimersByTimeAsync(3_000);
    const first = db.workstations[0]?.git?.checkedAt;
    expect(first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10);
    await ask('/api/workstations/w1/github-access', { limit: { mode: 'all' } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(db.workstations[0]?.git?.checkedAt).not.toBe(first);
  });

  it('the repository list answers after a moment; "never" stays pending', async () => {
    const listed = await (await ask('/api/workstations/w1/git/repos', { provider: 'github' }))?.json();
    const never = await (
      await ask('/api/workstations/w1/git/repos', { provider: 'github', search: 'never' })
    )?.json();
    expect(listed.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(60_000);
    const done = await (await ask(`/api/workstations/w1/git/repos/${listed.requestId}`))?.json();
    expect(done.state).toBe('done');
    expect(done.repos).toHaveLength(1);
    const still = await (await ask(`/api/workstations/w1/git/repos/${never.requestId}`))?.json();
    expect(still.state).toBe('pending');
  });
});
