import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { makeEnvelope, RUNNER_LEAVE_PATH } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { saveConfig } from '../src/config.ts';
import { leaveServer } from '../src/connection/leave.ts';
import type { InstanceCa } from '../src/health/instance-ca.ts';
import { leaveCommand } from '../src/leave-command.ts';
import { cleanupTmp, makeConfig, tmp } from './helpers.ts';
import { hasOpenssl, pki } from './private-ca.ts';

cleanupTmp();

const HELLO = { purpose: 'leave' };
let open: Server | undefined;
afterEach(() => {
  open?.closeAllConnections();
  open?.close();
  open = undefined;
});

/** An https server with a certificate signed by a private CA that answers the leave socket with `left`. */
async function server(p: { key: string; cert: string }): Promise<string> {
  const wss = new WebSocketServer({ noServer: true });
  const s = createServer({ key: readFileSync(p.key), cert: readFileSync(p.cert) });
  s.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (d) => {
        if (JSON.parse(d.toString()).type === 'workstation.leave')
          ws.send(JSON.stringify(makeEnvelope('workstation.left', { ok: true })));
      });
    });
  });
  open = s;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `wss://127.0.0.1:${(s.address() as AddressInfo).port}${RUNNER_LEAVE_PATH}`;
}

describe('leaveServer with a server that has its own certificate authority', () => {
  it.skipIf(!hasOpenssl)(
    'leaves with the CA given, and fails with a certificate error without it',
    async () => {
      const p = pki();
      const url = await server(p);
      const ca = readFileSync(p.ca, 'utf8');
      const ok = await leaveServer({ url, token: 'aomr_t', hello: HELLO, timeoutMs: 5000, ca });
      expect(ok.outcome).toBe('left');
      const bad = await leaveServer({ url, token: 'aomr_t', hello: HELLO, timeoutMs: 5000 });
      expect(bad.outcome).toBe('unreachable');
      expect(bad.detail).toMatch(/certificate|issuer/i);
    },
  );
});

describe('leaveCommand passes the instance CA', () => {
  const run = async (instanceCa?: () => InstanceCa) => {
    const dir = tmp();
    saveConfig(join(dir, 'config.json'), makeConfig('https://gw.example.com'));
    const calls: Array<Parameters<typeof leaveServer>[0]> = [];
    await leaveCommand(
      'primary',
      { dataDir: dir, json: true },
      {
        leave: async (o) => {
          calls.push(o);
          return { outcome: 'left', detail: '' };
        },
        proof: () => ({ manifest: '{}', minisig: 'sig' }),
        print: () => undefined,
        ...(instanceCa ? { instanceCa } : {}),
      },
    );
    return calls[0] as Parameters<typeof leaveServer>[0];
  };

  it('gives the PEM of a safe CA copy', async () => {
    const c = await run(() => ({ kind: 'ok', path: '/etc/x/ca.pem', pem: 'PEM' }));
    expect(c.ca).toBe('PEM');
  });

  it.each<InstanceCa>([
    { kind: 'missing', path: '/p' },
    { kind: 'env', path: '/p' },
    { kind: 'refused', path: '/p', reason: 'unsafe' },
  ])('gives no CA for $kind', async (ca) => {
    expect('ca' in (await run(() => ca))).toBe(false);
  });

  it('gives no CA key when there is no CA source', async () => {
    expect('ca' in (await run())).toBe(false);
  });
});
