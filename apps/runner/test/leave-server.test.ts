import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { makeEnvelope, RUNNER_LEAVE_PATH, UNPAIRED_CLOSE_REASON, WS_CLOSE } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { saveConfig } from '../src/config.ts';
import { toLeaveUrl } from '../src/connection/client.ts';
import { type LeaveResult, leaveServer } from '../src/connection/leave.ts';
import { leaveCommand, leaveHello } from '../src/leave-command.ts';
import { cleanupTmp, makeConfig, tmp } from './helpers.ts';

cleanupTmp();

type Behaviour =
  | { kind: 'http'; status: number }
  | { kind: 'socket'; onFrames: (ws: WebSocket, frames: Array<Record<string, unknown>>) => void };

interface Stub {
  url: string;
  frames: Array<Record<string, unknown>>;
  paths: string[];
  close(): Promise<void>;
}

/** A server that answers the leave socket the way a test says. */
async function stub(b: Behaviour): Promise<Stub> {
  const frames: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<Socket>();
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    paths.push(req.url ?? '');
    if (b.kind === 'http') {
      socket.end(`HTTP/1.1 ${b.status} Nope\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (d) => {
        frames.push(JSON.parse(d.toString()));
        b.onFrames(ws, frames);
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    frames,
    paths,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const reply = (ws: WebSocket, payload: Record<string, unknown>) =>
  ws.send(JSON.stringify(makeEnvelope('workstation.left', payload)));
const HELLO = leaveHello({ manifest: '{}', minisig: 'sig' });

let open: Stub | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function leaveVia(b: Behaviour, timeoutMs = 2000): Promise<{ r: LeaveResult; s: Stub; ms: number }> {
  open = await stub(b);
  const started = Date.now();
  const r = await leaveServer({ url: toLeaveUrl(open.url), token: 'aomr_t', hello: HELLO, timeoutMs });
  return { r, s: open, ms: Date.now() - started };
}

describe('leaveServer (the one-shot leave socket)', () => {
  it('sends a leave hello then workstation.leave on the leave path, and reports left', async () => {
    const { r, s } = await leaveVia({
      kind: 'socket',
      onFrames: (ws, f) => {
        if (f.length === 2) {
          // a server that sends other frames first: they are ignored, not run
          ws.send(JSON.stringify(makeEnvelope('shift.start', { shiftId: 'x' })));
          reply(ws, { ok: true });
          ws.close(1000);
        }
      },
    });
    expect(r.outcome).toBe('left');
    expect(s.paths).toEqual([RUNNER_LEAVE_PATH]);
    expect(s.frames.map((f) => f.type)).toEqual(['hello', 'workstation.leave']);
    expect(s.frames[0]).toMatchObject({ purpose: 'leave', release: { manifest: '{}', minisig: 'sig' } });
    expect(s.frames).toHaveLength(2); // nothing acked
  });

  it('reports already_unlinked from the reply or from the unpaired close', async () => {
    const a = await leaveVia({
      kind: 'socket',
      onFrames: (ws, f) => f.length === 2 && reply(ws, { ok: true, alreadyUnlinked: true }),
    });
    expect(a.r.outcome).toBe('already_unlinked');
    await open?.close();
    const b = await leaveVia({
      kind: 'socket',
      onFrames: (ws) => ws.close(WS_CLOSE.forbidden, UNPAIRED_CLOSE_REASON),
    });
    expect(b.r.outcome).toBe('already_unlinked');
  });

  it('reports refused with the reason, also for a rejected token', async () => {
    const a = await leaveVia({
      kind: 'socket',
      onFrames: (ws, f) => {
        if (f.length === 1) {
          reply(ws, { ok: false, reason: 'not_signed' });
          ws.close(WS_CLOSE.forbidden, 'leave refused: not_signed');
        }
      },
    });
    expect(a.r).toMatchObject({ outcome: 'refused' });
    expect(a.r.detail).toContain('not_signed');
    await open?.close();
    const http = (await leaveVia({ kind: 'http', status: 401 })).r;
    expect(http).toMatchObject({
      outcome: 'refused',
      detail: 'the server rejected the token of this computer (HTTP 401)',
    });
    await open?.close();
    expect(
      (await leaveVia({ kind: 'socket', onFrames: (ws) => ws.close(WS_CLOSE.unauthorized, 'unauthorized') }))
        .r.outcome,
    ).toBe('refused');
  });

  it('reports older_server for a 404 upgrade or a close without an answer', async () => {
    const a = await leaveVia({ kind: 'http', status: 404 });
    expect(a.r.outcome).toBe('older_server');
    expect(a.r.detail).toBe(
      'this server does not know how a computer leaves (an older version, or a proxy blocks /api/runner/leave; HTTP 404)',
    );
    await open?.close();
    const b = await leaveVia({ kind: 'socket', onFrames: (ws) => ws.close(1008, 'invalid') });
    expect(b.r).toMatchObject({
      outcome: 'older_server',
      detail:
        'the server closed the connection without an answer (1008): it may not know how a computer leaves',
    });
  });

  it('never hangs: a silent server ends as unreachable within the timeout', async () => {
    const { r, ms } = await leaveVia({ kind: 'socket', onFrames: () => undefined }, 200);
    expect(r.outcome).toBe('unreachable');
    expect(ms).toBeLessThan(2000);
  });

  it('reports unreachable for a closed port', async () => {
    open = await stub({ kind: 'http', status: 404 });
    const url = toLeaveUrl(open.url);
    await open.close();
    open = undefined;
    const r = await leaveServer({ url, token: 'aomr_t', hello: HELLO, timeoutMs: 2000 });
    expect(r.outcome).toBe('unreachable');
  });

  it('builds the leave URL from the server URL (ws and wss)', () => {
    expect(toLeaveUrl('https://gw.example.com')).toBe(`wss://gw.example.com${RUNNER_LEAVE_PATH}`);
    expect(toLeaveUrl('http://127.0.0.1:3000/')).toBe(`ws://127.0.0.1:3000${RUNNER_LEAVE_PATH}`);
  });
});

describe('guildwise-runner leave <pairing>', () => {
  const setup = () => {
    const dir = tmp();
    saveConfig(join(dir, 'config.json'), makeConfig('https://gw.example.com'));
    return dir;
  };

  it('--json prints one line with the outcome and exits 0 when the server unlinked it', async () => {
    const dir = setup();
    const lines: string[] = [];
    const calls: Array<Parameters<typeof leaveServer>[0]> = [];
    const code = await leaveCommand(
      'primary',
      { dataDir: dir, json: true },
      {
        leave: async (o) => {
          calls.push(o);
          return { outcome: 'left', detail: 'the server unlinked this computer' };
        },
        proof: () => ({ manifest: '{}', minisig: 'sig' }),
        print: (l) => lines.push(l),
      },
    );
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      outcome: 'left',
      detail: 'the server unlinked this computer',
      serverUrl: 'https://gw.example.com',
    });
    expect(calls[0]).toMatchObject({
      url: `wss://gw.example.com${RUNNER_LEAVE_PATH}`,
      token: 'aomr_testtoken',
      timeoutMs: 15_000,
      hello: { purpose: 'leave', release: { manifest: '{}', minisig: 'sig' } },
    });
  });

  it('exits 1 with the retire-by-hand text when the server could not be told; caps --timeout', async () => {
    const dir = setup();
    const lines: string[] = [];
    let timeoutMs = 0;
    const code = await leaveCommand(
      'primary',
      { dataDir: dir, timeout: '999' },
      {
        leave: async (o) => {
          timeoutMs = o.timeoutMs ?? 0;
          return { outcome: 'older_server', detail: 'HTTP 404' };
        },
        proof: () => ({ manifest: '{}', minisig: 'sig' }),
        print: (l) => lines.push(l),
      },
    );
    expect(code).toBe(1);
    expect(timeoutMs).toBe(60_000);
    expect(lines[0]).toContain('Could not tell https://gw.example.com (HTTP 404)');
    expect(lines[0]).toContain(
      'by hand under Settings > Computers (https://gw.example.com/settings/computers)',
    );
  });

  it('does not connect without a signed-release proof', async () => {
    const dir = setup();
    const lines: string[] = [];
    let called = false;
    const code = await leaveCommand(
      'primary',
      { dataDir: dir, json: true },
      {
        leave: async () => {
          called = true;
          return { outcome: 'left', detail: '' };
        },
        proof: () => null,
        print: (l) => lines.push(l),
      },
    );
    expect(code).toBe(1);
    expect(called).toBe(false);
    expect(JSON.parse(lines[0]!).outcome).toBe('refused');
  });
});
