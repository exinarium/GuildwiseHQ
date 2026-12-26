import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_COPY_DOMAIN: 'copy.localhost', AOM_COPY_SCHEME: 'http', AOM_FIRST_RUN_HIRE_CAP: 'false' },
  });
  await w.connectRunner();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const wsUrl = (dialId: string) => `${w.baseUrl.replace('http', 'ws')}/api/runner/copy-dial/${dialId}`;

/** Starts a dial and returns its id, read from the copy.dial message the server sends the runner. */
function startDial() {
  const runners = w.t.app.ctx.services.runners;
  const original = runners.send.bind(runners);
  let dialId = '';
  runners.send = ((ws: string, type: string, payload: { dialId?: string }, now: Date) => {
    if (type === 'copy.dial') dialId = payload.dialId ?? '';
    return original(ws, type as never, payload as never, now);
  }) as typeof runners.send;
  const dialing = w.t.app.ctx.services.copyDial.dial({
    workstationId: w.workstationId,
    envId: 'env-1',
    port: 4000,
    addressId: 'addr-1',
  });
  runners.send = original;
  return { dialing, dialId };
}

describe('the runner dial-back socket on the real app', () => {
  it('accepts the runner token for a pending dial and carries bytes', async () => {
    const { dialing, dialId } = startDial();
    expect(dialId).not.toBe('');
    const ws = new WebSocket(wsUrl(dialId), { headers: { authorization: `Bearer ${w.runnerToken}` } });
    await once(ws, 'open');
    const stream = await dialing;
    const got = new Promise<string>((r) => stream.once('data', (d) => r(String(d))));
    ws.send('hello');
    expect(await got).toBe('hello');
    stream.destroy();
    ws.terminate();
  });

  it('closes an unknown dial id with 4404', async () => {
    const ws = new WebSocket(wsUrl('00000000-0000-4000-8000-000000000000'), {
      headers: { authorization: `Bearer ${w.runnerToken}` },
    });
    const [code] = (await once(ws, 'close')) as [number];
    expect(code).toBe(4404);
  });

  it('closes a pending dial opened without the runner token with 4404', async () => {
    const { dialing, dialId } = startDial();
    dialing.catch(() => undefined);
    const ws = new WebSocket(wsUrl(dialId));
    const [code] = (await once(ws, 'close')) as [number];
    expect(code).toBe(4404);
    w.t.app.ctx.services.copyDial.disconnected(w.workstationId);
  });
});
