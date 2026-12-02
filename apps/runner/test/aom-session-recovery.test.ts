import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';
import {
  isLiveSessionEnv,
  issueShiftCredential,
  liveSessionState,
  resolveShiftEnv,
  SHIFT_ENV_POINTER,
  sweepSessionEnvFiles,
} from '../src/session/shift-credential.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();
const servers: IpcServer[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

let seq = 0;
async function setup(name = 'chat') {
  const sessionId = `${name}-${++seq}`;
  const root = mkdtempSync(join(tmpdir(), 'aom-recovery-'));
  roots.push(root);
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const created: unknown[] = [];
  const cred = issueShiftCredential(
    { ipc, runnerRoot: root },
    {
      sessionId,
      handler: {
        report: async () => ({ accepted: true, message: 'ok' }),
        rpc: async (req) => {
          created.push(req.params);
          return {
            ok: true,
            result: { ref: `GWP-${created.length}`, stage: 'investigate', status: 'ready' },
          };
        },
      },
    },
  );
  // what the agent's Bash child sees: the token is scrubbed, the pointer and the ids survive
  const { AOM_SHIFT_TOKEN: _t, ...scrubbed } = cred.env;
  const out: string[] = [];
  const err: string[] = [];
  const fetches: string[] = [];
  const raw = scrubbed as Record<string, string | undefined>;
  const ctxFor = (): AomContext => {
    const r = resolveShiftEnv(raw);
    return {
      env: r.env,
      shiftEnvAttempts: r.attempts,
      rawEnv: raw,
      io: { out: (s) => out.push(s), err: (s) => err.push(s) },
      fetch: ((u: string, init?: RequestInit) => {
        fetches.push(u);
        return fetch(u, init);
      }) as typeof fetch,
      readFile: () => {
        throw new Error('no files');
      },
      sleep: async () => undefined,
    };
  };
  return { sid: sessionId, root, ipc, cred, created, out, err, fetches, ctxFor, raw };
}

describe('aom recovers from a lost session env file', () => {
  it('24 calls with env.json deleted midway: all succeed, one restore line, each create handled once', async () => {
    const s = await setup();
    let ctx = s.ctxFor();
    for (let i = 0; i < 24; i++) {
      if (i === 10) rmSync(s.cred.file as string);
      // each aom call is its own process: it reads the env anew
      ctx = s.ctxFor();
      expect(await runAom(['card', 'specify', `GWP-${i}`], ctx)).toBe(0);
    }
    expect(s.created).toHaveLength(24);
    expect(s.err.filter((l) => l.includes('restored it for the live session'))).toHaveLength(1);
    expect(existsSync(s.cred.file as string)).toBe(true);
    expect(statSync(s.cred.file as string).mode & 0o777).toBe(0o600);
    expect([...s.out, ...s.err].join('')).not.toContain(s.cred.token);
  });

  it('a first 401 with the file token is retried once and handled once', async () => {
    const s = await setup();
    s.ipc.revoke(s.cred.token);
    const fresh = s.ipc.registerShift({
      report: async () => ({ accepted: true, message: 'ok' }),
      rpc: async () => ({ ok: true, result: { ref: 'GWP-9', stage: 's', status: 'ok' } }),
    });
    // the env still carries the old token (a scrub-free shell); the live session now holds the fresh one in its file
    const ctx = s.ctxFor();
    ctx.env = { ...ctx.env, AOM_SHIFT_TOKEN: s.cred.token };
    ctx.resolveEnv = (e) => ({ env: { ...e, AOM_SHIFT_TOKEN: fresh }, attempts: [] });
    expect(await runAom(['card', 'specify', 'GWP-9'], ctx)).toBe(0);
    expect(s.created).toHaveLength(0);
  });

  it('an ended session: the clear message, at most one retry, no token in the output', async () => {
    const s = await setup();
    const ctx = s.ctxFor();
    s.cred.revoke();
    const code = await runAom(['card', 'specify', 'GWP-1'], ctx);
    expect(code).not.toBe(0);
    const text = s.err.join('');
    expect(text).toContain('the session has ended');
    expect(text).toContain('cannot be renewed');
    expect(text).not.toContain('restored it');
    expect(text).not.toContain(s.cred.token);
    expect(s.fetches.filter((u) => u.endsWith('/v1/rpc'))).toHaveLength(1);
    expect(s.fetches.filter((u) => u.endsWith('/v1/session'))).toHaveLength(1);
    expect(s.created).toHaveLength(0);
  });

  it('a file that stays unreadable while the session is live says so, not that it ended', async () => {
    const s = await setup();
    const ctx = s.ctxFor();
    ctx.resolveEnv = (e) =>
      resolveShiftEnv(e, () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
    ctx.env = { ...s.raw };
    const code = await runAom(['card', 'specify', 'GWP-1'], ctx);
    expect(code).not.toBe(0);
    const text = s.err.join('');
    expect(text).toContain('the session is still running');
    expect(text).toContain('workstation fault');
    expect(text).not.toContain('has ended');
    expect(text).not.toContain(s.cred.token);
  });

  it("no pointer: today's message and no retry", async () => {
    const s = await setup();
    const ctx = s.ctxFor();
    ctx.env = { AOM_IPC_URL: s.ipc.url };
    const code = await runAom(['card', 'specify', 'GWP-1'], ctx);
    expect(code).not.toBe(0);
    expect(s.err.join('')).toContain('only works inside an agent shift');
    expect(s.fetches).toHaveLength(0);
  });
});

describe('live session registry', () => {
  it('restore rewrites a deleted env file with the same token; after revoke it is refused', async () => {
    const s = await setup('restore');
    expect(liveSessionState(s.sid)).toBe('live');
    rmSync(s.cred.file as string);
    expect(liveSessionState(s.sid, false)).toBe('live');
    expect(existsSync(s.cred.file as string)).toBe(false);
    expect(liveSessionState(s.sid, true)).toBe('restored');
    expect(resolveShiftEnv(s.raw).env.AOM_SHIFT_TOKEN).toBe(s.cred.token);
    expect(statSync(s.cred.file as string).mode & 0o777).toBe(0o600);
    s.cred.revoke();
    expect(liveSessionState(s.sid, true)).toBe('ended');
    expect(existsSync(s.cred.file as string)).toBe(false);
  });

  it('a sweep during a live turn keeps its env dir; after the turn it is removed', async () => {
    const s = await setup('sweep');
    const dirName = (s.cred.file as string).split('/').at(-2) as string;
    expect(isLiveSessionEnv(dirName)).toBe(true);
    expect(sweepSessionEnvFiles(s.root)).toBe(0);
    expect(existsSync(s.cred.file as string)).toBe(true);
    s.cred.revoke();
    expect(isLiveSessionEnv(dirName)).toBe(false);
  });

  it('GET-less /v1/session needs no bearer, answers only the state and rejects bad bodies', async () => {
    const s = await setup('http');
    const post = (body: unknown) =>
      fetch(`${s.ipc.url}/v1/session`, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const ok = await post({ sessionId: s.sid });
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(['state']);
    expect(JSON.stringify(json)).not.toContain(s.cred.token);
    expect(((await (await post({ sessionId: 'nope' })).json()) as { state: string }).state).toBe('ended');
    expect((await post({})).status).toBe(400);
    expect((await post('not json')).status).toBe(400);
    expect((await post({ sessionId: 'x', restore: 'yes' })).status).toBe(400);
    expect((await fetch(`${s.ipc.url}/v1/session`)).status).toBe(405);
    expect(SHIFT_ENV_POINTER).toBe('AOM_SHIFT_ENV_FILE');
  });
});
