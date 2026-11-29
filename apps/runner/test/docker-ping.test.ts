import { chmodSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pingDockerDaemon } from '../src/policy/docker-env.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/** A pretend Docker daemon on a temporary unix socket. */
async function daemon(handler: RequestListener): Promise<string> {
  const socket = join(tmp('aom-dping-'), 'docker.sock');
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(socket, r));
  return socket;
}

describe('card 21 (T7): pingDockerDaemon, the runner asks the daemon itself', () => {
  it('200 with a Version: ok, with the socket; the request is GET /version with host docker', async () => {
    let seen = '';
    const socket = await daemon((req, res) => {
      seen = `${req.method} ${req.url} ${req.headers.host}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ Version: '27.3.1', ApiVersion: '1.47' }));
    });
    expect(await pingDockerDaemon(socket)).toEqual({ ok: true, version: '27.3.1', socket });
    expect(seen).toBe('GET /version docker');
  });

  it('an answer without a Version, or an error status, fails', async () => {
    const noVersion = await daemon((_req, res) => res.end('{}'));
    expect(await pingDockerDaemon(noVersion)).toEqual({
      ok: false,
      cause: `the Docker daemon at ${noVersion} gave no version (HTTP 200)`,
    });
    const err = await daemon((_req, res) => {
      res.statusCode = 500;
      res.end(JSON.stringify({ Version: '27.3.1' }));
    });
    expect(await pingDockerDaemon(err)).toMatchObject({
      ok: false,
      cause: expect.stringContaining('HTTP 500'),
    });
  });

  it('an answer over 64 KiB is cut off and fails', async () => {
    const socket = await daemon((_req, res) => res.end(`{"Version":"${'x'.repeat(70 * 1024)}"}`));
    expect(await pingDockerDaemon(socket)).toEqual({
      ok: false,
      cause: `the Docker daemon at ${socket} sent an answer larger than 64 KiB`,
    });
  });

  it('no socket: ENOENT says so', async () => {
    const socket = join(tmp('aom-dping-'), 'missing.sock');
    expect(await pingDockerDaemon(socket)).toEqual({ ok: false, cause: `no Docker socket at ${socket}` });
  });

  it('a daemon that never answers: a timeout cause, and the request is destroyed', async () => {
    let closed = false;
    const socket = await daemon((req) => {
      req.socket.on('close', () => {
        closed = true;
      });
    });
    expect(await pingDockerDaemon(socket, 200)).toEqual({
      ok: false,
      cause: `the Docker daemon at ${socket} did not answer within 200ms`,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    'a socket the runner may not open: the cause says permission denied',
    async () => {
      const socket = await daemon((_req, res) => res.end(JSON.stringify({ Version: '27.3.1' })));
      chmodSync(socket, 0o000);
      const r = await pingDockerDaemon(socket);
      expect(r).toEqual({ ok: false, cause: `permission denied on ${socket}` });
    },
  );

  it('the source says why the runner probes the socket itself (no unboxed docker CLI)', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'policy', 'docker-env.ts'), 'utf8');
    expect(src).toContain('a planted `docker` shim would run with the runner');
    expect(src).toContain('the box has no Docker plumbing');
    expect(src).toContain('refuses `/info`');
  });
});
