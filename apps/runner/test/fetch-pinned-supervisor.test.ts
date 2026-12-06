import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ShiftIpcHandler } from '../src/ipc/server.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import type { FetchBody } from '../src/toolchain/pinned-fetch.ts';
import { tmp } from './helpers.ts';

/** `aom fetch-pinned` at the supervisor: the role check, the log line and the card note of every call. */

const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c2';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';
const HASH = 'b'.repeat(64);

const FAILED: FetchBody = {
  ok: false,
  status: 'verification_failed',
  exitCode: 3,
  reason: 'the signature does not match the file (tampered or the wrong file)',
  file: { name: 'f.tar.xz', url: 'https://ffmpeg.org/releases/f.tar.xz' },
  key: { name: 'ffmpeg-release', fingerprint: 'FCF986EA15E6E293A5644F10B4322F04D67658D8' },
};
const OK: FetchBody = {
  ok: true,
  status: 'verified',
  exitCode: 0,
  file: { name: 'f.tar.xz', url: 'https://ffmpeg.org/releases/f.tar.xz', size: 12, sha256: HASH },
  verification: {
    mode: 'signature',
    format: 'openpgp',
    result: 'signature verified',
    key: { name: 'ffmpeg-release', fingerprint: 'FCF986EA15E6E293A5644F10B4322F04D67658D8' },
    signatureUrl: 'https://ffmpeg.org/releases/f.tar.xz.asc',
  },
};

function setup(body: FetchBody) {
  const paths = runnerPaths(tmp());
  mkdirSync(paths.logs, { recursive: true });
  const fetched: Record<string, unknown>[] = [];
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sup = new ShiftSupervisor({
    paths,
    adapters: new Map(),
    ipc: new IpcServer(),
    fetchPinned: async (_msg: unknown, params: Record<string, unknown>) => {
      fetched.push(params);
      return body;
    },
    rpc: async (_shiftId: string, method: string, params: Record<string, unknown>) => {
      rpcs.push({ method, params });
      return { ok: true, result: {} };
    },
  } as never);
  const submitted: Array<Record<string, unknown>> = [];
  (sup as unknown as { submit: (s: unknown, r: Record<string, unknown>) => Promise<unknown> }).submit =
    async (_s, r) => {
      submitted.push(r);
      return { ok: true };
    };
  const handler = (
    kind: string,
    roleKey: string,
    isDevops = false,
    devopsMode?: 'box' | 'outside',
  ): ShiftIpcHandler =>
    (sup as unknown as { handlerFor(s: unknown): ShiftIpcHandler }).handlerFor({
      msg: {
        shiftId: SHIFT,
        kind,
        agent: { agentId: AGENT, isDevops, roleKey, permissions: {} },
        brief: { card: { ref: 'GWP-7' } },
      },
      devopsMode,
    });
  const logLines = () =>
    readFileSync(join(paths.logs, 'fetch-pinned.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { sup, fetched, rpcs, submitted, handler, logLines, paths };
}

describe('fetch.pinned at the supervisor', () => {
  it('a shift that is not a builder or DevOps shift is refused before any download', async () => {
    const t = setup(OK);
    for (const role of ['tester', 'reviewer', 'architect']) {
      const out = await t.handler('card', role).rpc({ method: 'fetch.pinned', params: { url: OK.file.url } });
      expect(out).toMatchObject({ ok: false, error: '`aom fetch-pinned` is for builder and DevOps shifts' });
    }
    expect(t.fetched).toEqual([]);
    expect(t.submitted).toEqual([]);
  });

  it('a failure is logged and noted on the card with no sha256', async () => {
    const t = setup(FAILED);
    const out = await t
      .handler('card', 'builder')
      .rpc({ method: 'fetch.pinned', params: { url: FAILED.file.url } });
    expect(out).toEqual({ ok: true, result: FAILED });
    const [line, ...rest] = t.logLines();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      shiftId: SHIFT,
      card: 'GWP-7',
      url: FAILED.file.url,
      status: 'verification_failed',
      key: 'ffmpeg-release (FCF986EA15E6E293A5644F10B4322F04D67658D8)',
    });
    expect(line?.sha256).toBeUndefined();
    expect(JSON.stringify(line)).not.toMatch(/[0-9a-f]{64}/);
    expect(t.submitted).toHaveLength(1);
    expect(t.submitted[0]).toMatchObject({ kind: 'comment' });
    expect(String(t.submitted[0]?.note)).toMatch(/FAILED/);
    expect(String(t.submitted[0]?.note)).not.toMatch(/[0-9a-f]{64}/);
  });

  it('a DevOps shift in the box reaches it; success logs the sha256 and posts the note through card.comment', async () => {
    const t = setup(OK);
    const out = await t
      .handler('devops', 'devops', true, 'box')
      .rpc({ method: 'fetch.pinned', params: { url: OK.file.url } });
    expect(out).toEqual({ ok: true, result: OK });
    const [line] = t.logLines();
    expect(line).toMatchObject({ status: 'verified', sha256: HASH, size: 12, url: OK.file.url });
    expect(line && 'card' in line).toBe(false);
    expect(t.rpcs).toHaveLength(1);
    expect(t.rpcs[0]?.method).toBe('card.comment');
    expect(String(t.rpcs[0]?.params.note)).toContain(`sha256 ${HASH}`);
    expect(t.submitted).toEqual([]);
  });

  const A = 'https://cdn.example.test/builds/x.zip';
  const B = 'https://storage.example.test/pub/x.zip';
  const OTHER = 'c'.repeat(64);
  const AGREE: FetchBody = {
    ok: true,
    status: 'sources_agree',
    exitCode: 0,
    file: { name: 'x.zip', url: A, size: 7, sha256: HASH },
    twoSource: {
      outcome: 'match',
      sources: [
        { url: A, finalUrl: A, size: 7, sha256: HASH },
        { url: B, finalUrl: B, size: 7, sha256: HASH },
      ],
    },
  };
  const DIFFER: FetchBody = {
    ok: false,
    status: 'verification_failed',
    exitCode: 3,
    reason: 'the two sources differ; neither digest is usable',
    file: { name: 'x.zip', url: A },
    twoSource: {
      outcome: 'mismatch',
      sources: [
        { url: A, finalUrl: A, size: 7, sha256: HASH },
        { url: B, finalUrl: B, size: 8, sha256: OTHER },
      ],
    },
  };

  it('a two-source match is logged with the mirror and noted on the card with both URLs and the digest', async () => {
    const t = setup(AGREE);
    await t.handler('card', 'builder').rpc({ method: 'fetch.pinned', params: { url: A, mirror: B } });
    expect(t.fetched).toEqual([{ url: A, mirror: B }]);
    const [line, ...rest] = t.logLines();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      status: 'sources_agree',
      url: A,
      mirror: B,
      sha256: HASH,
      twoSource: AGREE.twoSource,
    });
    expect(line?.signature).toBeUndefined();
    expect(line?.key).toBeUndefined();
    expect(t.submitted).toHaveLength(1);
    const note = String(t.submitted[0]?.note);
    for (const s of [A, B, HASH]) expect(note).toContain(s);
    expect(note).toMatch(/agree/);
  });

  it('a two-source mismatch is logged with both digests and noted on the card with the outcome', async () => {
    const t = setup(DIFFER);
    await t.handler('card', 'builder').rpc({ method: 'fetch.pinned', params: { url: A, mirror: B } });
    const [line] = t.logLines();
    expect(line).toMatchObject({ status: 'verification_failed', mirror: B, twoSource: DIFFER.twoSource });
    expect(line?.sha256).toBeUndefined();
    const note = String(t.submitted[0]?.note);
    for (const s of [A, B, HASH, OTHER]) expect(note).toContain(s);
    expect(note).toMatch(/differ/);
  });
});
