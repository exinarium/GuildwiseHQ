import { describe, expect, it } from 'vitest';
import { FILE_ROOTS_UNAVAILABLE } from '../src/aom/file-read.ts';
import type { ShiftIpcHandler } from '../src/ipc/server.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { CODEX_READ_BOX_NOTE, readBoxNote, ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { tmp } from './helpers.ts';

/** GWP-652: the runner names the folders of `aom file` only to the session that may read them in its box. */

const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c2';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';

function setup() {
  const forwarded: string[] = [];
  const sup = new ShiftSupervisor({
    paths: runnerPaths(tmp()),
    adapters: new Map(),
    ipc: new IpcServer(),
    rpc: async (_shiftId: string, method: string) => {
      forwarded.push(method);
      return { ok: true, result: {} };
    },
  } as never);
  const handler = (kind: string, roleKey: string, session?: object): ShiftIpcHandler =>
    (sup as unknown as { handlerFor(s: unknown): ShiftIpcHandler }).handlerFor({
      msg: {
        shiftId: SHIFT,
        kind,
        agent: { agentId: AGENT, isDevops: false, roleKey, permissions: {} },
        brief: { card: { ref: 'GWP-7' } },
      },
      ...(session ? { session } : {}),
    });
  return { handler, forwarded };
}

describe('file.roots at the supervisor (GWP-652)', () => {
  it('answers the folders of a session the adapter marked, never forwarding the call', async () => {
    const t = setup();
    const out = await t
      .handler('ceo', 'ceo', { inBoxReadRoots: ['/scratch', '/clone'] })
      .rpc({ method: 'file.roots', params: {} });
    expect(out).toEqual({ ok: true, result: { roots: ['/scratch', '/clone'] } });
    expect(t.forwarded).toEqual([]);
  });

  it('every other session gets the not-available answer (a builder, a restricted CEO, no session)', async () => {
    const t = setup();
    for (const [kind, role, session] of [
      ['card', 'builder', { otherBranchesFenced: true }],
      ['ceo', 'ceo', {}],
      ['ceo', 'ceo', { inBoxReadRoots: [] }],
      ['card', 'architect', undefined],
    ] as const) {
      const out = await t.handler(kind, role, session).rpc({ method: 'file.roots', params: {} });
      expect(out).toEqual({ ok: false, error: FILE_ROOTS_UNAVAILABLE });
    }
    expect(t.forwarded).toEqual([]);
  });

  it('a consult shift is refused by the consult gate first', async () => {
    const t = setup();
    const out = await t
      .handler('consult', 'architect', { inBoxReadRoots: ['/clone'] })
      .rpc({ method: 'file.roots', params: {} });
    expect(out).toMatchObject({ ok: false });
    expect((out as { error?: string }).error).not.toBe(FILE_ROOTS_UNAVAILABLE);
    expect(JSON.stringify(out)).not.toContain('/clone');
  });
});

describe('the read-box note by runtime (GWP-652)', () => {
  it('Codex reads through aom file; opencode and Gemini with their file tools; Claude Code gets none', () => {
    expect(readBoxNote('codex')).toBe(CODEX_READ_BOX_NOTE);
    expect(CODEX_READ_BOX_NOTE).toContain('aom file read <file> [--from <line>]');
    expect(CODEX_READ_BOX_NOTE).toContain('aom file list <folder>');
    for (const r of ['opencode', 'gemini']) {
      expect(readBoxNote(r)).toMatch(/with your file tools/);
      expect(readBoxNote(r)).not.toContain('aom file');
    }
    expect(readBoxNote('claude-code')).toBeNull();
    expect(readBoxNote(undefined)).toBeNull();
  });
});
