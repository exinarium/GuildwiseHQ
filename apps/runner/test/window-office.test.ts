import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficeKeyAnswer, OfficeKeyInput } from '../src/direct/office-key.ts';
import { type ApprovalsWindow, startApprovalsWindow } from '../src/window/server.ts';
import { http, makeEnv, post } from './window-helpers.ts';

const open: ApprovalsWindow[] = [];
afterEach(async () => {
  while (open.length) await (open.pop() as ApprovalsWindow).close();
});

async function officeEnv() {
  const e = await makeEnv();
  const enterKey = vi.fn(
    async (input: OfficeKeyInput): Promise<OfficeKeyAnswer> =>
      input.key === 'good'
        ? { state: 'ok', provider: 'anthropic', models: ['claude-sonnet-5-5'] }
        : { state: 'rejected', message: 'Anthropic API refused this key.' },
  );
  e.deps.office = {
    enterKey,
    state: () => ({ pc: 'DESK-1', connected: true, keyStored: true, officeReason: 'no_admin' }),
  };
  open.push(await startApprovalsWindow(e.deps));
  const token = readFileSync(join(e.dir, 'office-token'), 'utf8');
  return { e, enterKey, token };
}

describe('office key page on 127.0.0.1', () => {
  it('serves the page and answers the state with the one-time token', async () => {
    const { e, token } = await officeEnv();
    const page = await http(e.port, '/office');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Paste key');
    const s = await http(e.port, '/api/office/state', { headers: { authorization: `Bearer ${token}` } });
    expect(s.status).toBe(200);
    expect(s.json()).toMatchObject({ pc: 'DESK-1', connected: true, keyStored: true });
  });

  it('refuses the calls without the token or with another one', async () => {
    const { e, enterKey } = await officeEnv();
    expect((await http(e.port, '/api/office/state')).status).toBe(401);
    const r = await post(
      e.port,
      '/api/office/key',
      { provider: 'anthropic', key: 'good' },
      {
        authorization: 'Bearer wrong-token',
      },
    );
    expect(r.status).toBe(401);
    expect(enterKey).not.toHaveBeenCalled();
  });

  it('passes the key to the runner and returns ok or rejected, never echoing the key', async () => {
    const { e, enterKey, token } = await officeEnv();
    const auth = { authorization: `Bearer ${token}` };
    const ok = await post(e.port, '/api/office/key', { provider: 'anthropic', key: 'good' }, auth);
    expect(ok.json()).toMatchObject({ state: 'ok' });
    const bad = await post(e.port, '/api/office/key', { provider: 'anthropic', key: 'sk-bad-secret' }, auth);
    expect(bad.json()).toEqual({ state: 'rejected', message: 'Anthropic API refused this key.' });
    expect(bad.text).not.toContain('sk-bad-secret');
    expect(enterKey).toHaveBeenCalledTimes(2);
  });

  it('refuses a cross-site POST even with the token', async () => {
    const { e, token } = await officeEnv();
    const r = await post(
      e.port,
      '/api/office/key',
      { provider: 'anthropic', key: 'good' },
      {
        authorization: `Bearer ${token}`,
        origin: 'https://evil.example.com',
      },
    );
    expect(r.status).toBe(403);
  });

  it('a full-mode runner serves no office calls and writes no token', async () => {
    const e = await makeEnv();
    open.push(await startApprovalsWindow(e.deps));
    expect(existsSync(join(e.dir, 'office-token'))).toBe(false);
    expect((await http(e.port, '/api/office/state', { headers: { authorization: 'Bearer x' } })).status).toBe(
      404,
    );
  });
});
