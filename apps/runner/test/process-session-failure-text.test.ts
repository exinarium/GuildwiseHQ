import { describe, expect, it } from 'vitest';
import { spawnSession } from '../src/adapters/process-session.ts';
import type { RuntimeEvent, RuntimeSession } from '../src/adapters/types.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const drain = async (s: RuntimeSession): Promise<RuntimeEvent[]> => {
  const out: RuntimeEvent[] = [];
  for await (const e of s.events()) out.push(e);
  return out;
};

const run = (script: string, over: Partial<Parameters<typeof spawnSession>[0]> = {}) =>
  drain(
    spawnSession({
      bin: '/bin/sh',
      args: ['-c', script],
      cwd: tmp(),
      env: {},
      parseLine: () => [],
      usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      ...over,
    }),
  );

describe('GWP-698: a runtime reads its own failed exit (failureText)', () => {
  it('its text replaces the raw stderr tail, with the stderr part it keeps; the code reaches it and authFailure', async () => {
    const seen: Array<number | null> = [];
    const ev = await run('echo "Warning: noise" >&2; echo "the reason" >&2; exit 41', {
      failureText: (code, stderr) => {
        seen.push(code);
        return stderr.includes('the reason') ? { text: 'KNOWN FAILURE', stderr: 'the reason' } : undefined;
      },
      authFailure: (_stderr, code) => {
        seen.push(code);
        return false;
      },
    });
    const exit = ev.at(-1) as Extract<RuntimeEvent, { kind: 'exit' }>;
    expect(exit.code).toBe(41);
    expect(exit.error).toBe('KNOWN FAILURE | the reason');
    expect(seen).toEqual([41, 41]);
  });

  it('without a text (or without the hook) the raw stderr tail stays as before', async () => {
    const a = (await run('echo "raw tail" >&2; exit 3', { failureText: () => undefined })).at(-1);
    expect(a).toMatchObject({ kind: 'exit', code: 3, error: 'raw tail' });
    const b = (await run('echo "raw tail" >&2; exit 3')).at(-1);
    expect(b).toMatchObject({ kind: 'exit', code: 3, error: 'raw tail' });
  });

  it('is not asked when the process succeeds', async () => {
    let asked = false;
    const ev = await run('exit 0', {
      failureText: () => {
        asked = true;
        return { text: 'x' };
      },
    });
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    expect(asked).toBe(false);
  });
});
