import { describe, expect, it } from 'vitest';
import { ownerMayReuse } from '../src/repo/gh-reuse.ts';

/** A gh stand-in that answers every call the same way and counts the calls. */
function gh(answer: { exitCode?: number; stdout?: unknown } | Error) {
  const calls: string[][] = [];
  const fn = async (args: string[]) => {
    calls.push(args);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fn, calls };
}

const ask = (g: ReturnType<typeof gh>, owner: string | undefined, fullName = 'acme/shop') =>
  ownerMayReuse(g.fn, { fullName, owner, login: 'octo' });

describe('ownerMayReuse', () => {
  it('the signed-in login may reuse its own repository without asking GitHub', async () => {
    const g = gh({ exitCode: 0, stdout: '{"viewerPermission":"READ"}' });
    expect(await ask(g, 'Octo', 'octo/shop')).toBe(true);
    expect(await ask(g, 'octo', 'acme/shop')).toBe(true);
    expect(g.calls).toEqual([]);
  });

  it('an owner that is neither the login nor the named owner is no, without asking GitHub', async () => {
    const g = gh({ exitCode: 0, stdout: '{"viewerPermission":"ADMIN"}' });
    expect(await ask(g, 'someone-else')).toBe(false);
    expect(await ask(g, undefined)).toBe(false);
    expect(await ask(g, '')).toBe(false);
    expect(g.calls).toEqual([]);
  });

  it.each(['ADMIN', 'MAINTAIN', 'WRITE', 'write'])('the named owner with %s is yes', async (perm) => {
    const g = gh({ exitCode: 0, stdout: `{"viewerPermission":"${perm}"}` });
    expect(await ask(g, 'ACME')).toBe(true);
    expect(g.calls).toEqual([['repo', 'view', 'acme/shop', '--json', 'viewerPermission']]);
  });

  it.each([
    ['READ', { exitCode: 0, stdout: '{"viewerPermission":"READ"}' }],
    ['TRIAGE', { exitCode: 0, stdout: '{"viewerPermission":"TRIAGE"}' }],
    ['null', { exitCode: 0, stdout: '{"viewerPermission":null}' }],
    ['a missing field', { exitCode: 0, stdout: '{}' }],
    ['a JSON null', { exitCode: 0, stdout: 'null' }],
    ['bad JSON', { exitCode: 0, stdout: 'not json' }],
    ['no output', { exitCode: 0 }],
    ['a failed gh', { exitCode: 1, stdout: '{"viewerPermission":"ADMIN"}' }],
    ['no exit code', { stdout: '{"viewerPermission":"ADMIN"}' }],
  ])('the named owner with %s is no', async (_name, answer) => {
    expect(await ask(gh(answer), 'acme')).toBe(false);
  });

  it('a gh that throws is no', async () => {
    expect(await ask(gh(new Error('spawn failed')), 'acme')).toBe(false);
  });
});
