import { describe, expect, it } from 'vitest';
import { commandOnPath, probeAvailability } from '../src/checks/regression-scope.ts';

const area = (o: Record<string, unknown>) =>
  ({ name: 'a', part: 'hosted', requires: [], ...o }) as Parameters<typeof probeAvailability>[0][number];

describe('probeAvailability', () => {
  it('a missing program means not available', async () => {
    const r = await probeAvailability([area({ requires: ['xvfb-run'] })], null, { onPath: () => false });
    expect(r.areas.a).toEqual({ ok: false, detail: 'xvfb-run not installed on this computer' });
  });
  it('refuses a health URL that is not loopback and never fetches it', async () => {
    let fetched = false;
    const r = await probeAvailability([area({ healthUrl: 'https://example.com/health' })], null, {
      fetchFn: async () => {
        fetched = true;
        return { ok: true, status: 200 };
      },
    });
    expect(r.areas.a).toEqual({ ok: false, detail: 'health URL must be loopback' });
    expect(fetched).toBe(false);
  });
  it('a loopback health URL that answers is available; one that fails or answers badly is not', async () => {
    const ok = await probeAvailability([area({ healthUrl: 'http://127.0.0.1:4710/health' })], null, {
      fetchFn: async () => ({ ok: true, status: 200 }),
    });
    expect(ok.areas.a).toEqual({ ok: true });
    const bad = await probeAvailability([area({ healthUrl: 'http://127.0.0.1:4710/health' })], null, {
      fetchFn: async () => ({ ok: false, status: 503 }),
    });
    expect(bad.areas.a?.ok).toBe(false);
    const down = await probeAvailability([area({ healthUrl: 'http://localhost:4710/health' })], null, {
      fetchFn: async () => {
        throw new Error('refused');
      },
    });
    expect(down.areas.a?.detail).toMatch(/did not answer/);
  });
  it('takes the Docker verdict from the job and ignores e2e and docker areas', async () => {
    const r = await probeAvailability(
      [area({ name: 'e', part: 'e2e' }), area({ name: 'd', part: 'docker' })],
      'not run: no Docker (this computer: ceiling)',
    );
    expect(r.docker).toEqual({ ok: false, detail: 'no Docker (this computer: ceiling)' });
    expect(r.areas).toEqual({});
  });
  it('finds a program on PATH', () => {
    expect(commandOnPath('node')).toBe(true);
    expect(commandOnPath('no-such-tool-xyz', '/nonexistent')).toBe(false);
  });
});
