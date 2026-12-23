import { describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { RuntimeAdapter } from '../src/adapters/types.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { PathLimitedEnforcement } from '../src/sandbox/path-limited.ts';
import { WriteLimitReport, writeLimitFact } from '../src/sandbox/write-limit-report.ts';

const adapter = (id: string, answer: () => Promise<PathLimitedEnforcement>) =>
  ({ id, pathLimitedEnforcement: answer }) as unknown as RuntimeAdapter;

describe('writeLimitFact', () => {
  it('runner-box and seatbelt are proven, refused is not working with the refusal text', () => {
    expect(writeLimitFact({ kind: 'runner-box' })).toEqual({ writeLimit: 'proven' });
    expect(writeLimitFact({ kind: 'seatbelt' })).toEqual({ writeLimit: 'proven' });
    expect(writeLimitFact({ kind: 'refused', reason: 'path-limited edit cannot be enforced: x' })).toEqual({
      writeLimit: 'not_working',
      writeLimitReason: 'path-limited edit cannot be enforced: x',
    });
  });

  it('caps the reason at 500 characters (the report schema limit)', () => {
    const f = writeLimitFact({ kind: 'refused', reason: 'r'.repeat(900) });
    expect(f.writeLimitReason).toHaveLength(500);
  });
});

describe('WriteLimitReport', () => {
  it('keeps one fact per runtime; a thrown check is unknown, a refusal is not working', async () => {
    const r = new WriteLimitReport();
    expect(r.get('codex')).toBeUndefined();
    await r.refresh(
      [
        adapter('claude-code', async () => ({ kind: 'runner-box' })),
        adapter('codex', async () => ({ kind: 'refused', reason: 'no box' })),
        adapter('gemini', async () => {
          throw new Error('spawn failed');
        }),
        { id: 'mock' } as unknown as RuntimeAdapter,
      ],
      { fresh: false },
    );
    expect(r.get('claude-code')).toEqual({ writeLimit: 'proven' });
    expect(r.get('codex')).toEqual({ writeLimit: 'not_working', writeLimitReason: 'no box' });
    expect(r.get('gemini')).toMatchObject({ writeLimit: 'unknown' });
    expect(r.get('gemini')?.writeLimitReason).toContain('spawn failed');
    expect(r.get('mock')).toBeUndefined();
  });

  it('a second refresh replaces the earlier answer (rescan, runtime install)', async () => {
    const r = new WriteLimitReport();
    let ok = false;
    const a = adapter('claude-code', async () =>
      ok ? { kind: 'seatbelt' } : { kind: 'refused', reason: 'profile rejected' },
    );
    await r.refresh([a], { fresh: true });
    expect(r.get('claude-code')?.writeLimit).toBe('not_working');
    ok = true;
    await r.refresh([a], { fresh: true });
    expect(r.get('claude-code')).toEqual({ writeLimit: 'proven' });
  });

  it('a refresh that is running is shared: one probe, not two', async () => {
    const r = new WriteLimitReport();
    const probe = vi.fn(async (): Promise<PathLimitedEnforcement> => ({ kind: 'runner-box' }));
    const a = adapter('claude-code', probe);
    await Promise.all([r.refresh([a], { fresh: false }), r.refresh([a], { fresh: false })]);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('the report and the shift start use the same check', () => {
  const claude = (seatbeltOk: boolean) =>
    new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ sandbox: 'required' }),
      {} as never,
      {
        platform: 'darwin',
        seatbeltProbe: () =>
          seatbeltOk ? { ok: true, reason: '' } : { ok: false, reason: 'profile rejected' },
      } as never,
    );

  it('a Mac whose Seatbelt probe fails is not working, with the reason a shift start refuses with', async () => {
    const a = claude(false);
    const e = await a.pathLimitedEnforcement();
    expect(e).toMatchObject({ kind: 'refused' });
    const fact = writeLimitFact(e);
    expect(fact.writeLimit).toBe('not_working');
    expect(fact.writeLimitReason).toContain('profile rejected');
    // the shift start throws with that same text
    expect(() =>
      a.pathLimitedScope({
        agent: { isDevops: false, permissions: { allowedTools: ['edit'], writableGlobs: ['docs/**'] } },
        cwd: '/tmp',
        kind: 'card',
      } as never),
    ).toThrow(`runtime_role_refused: ${(e as { reason: string }).reason}`);
  });

  it('a Mac whose Seatbelt probe passes is proven', async () => {
    expect(writeLimitFact(await claude(true).pathLimitedEnforcement())).toEqual({ writeLimit: 'proven' });
  });
});

describe('WriteLimitReport fresh refresh while one is running', () => {
  it('a fresh refresh asked during a running one probes again and ends with the newer answer', async () => {
    const r = new WriteLimitReport();
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let calls = 0;
    const a = adapter('claude-code', async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return { kind: 'refused', reason: 'stale probe' };
      }
      return { kind: 'seatbelt' };
    });
    const first = r.refresh([a], { fresh: false });
    const second = r.refresh([a], { fresh: true });
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(2);
    expect(r.get('claude-code')).toEqual({ writeLimit: 'proven' });
  });
});
