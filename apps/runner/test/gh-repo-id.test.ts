import { describe, expect, it } from 'vitest';
import { memoryAccessStore } from '../src/forge/github-access.ts';
import { underDefaultOwner } from '../src/forge/repo-limit.ts';
import { ghRepoId } from '../src/repo/gh-repo-id.ts';

describe('ghRepoId', () => {
  it('reads the numeric id with gh api repos/OWNER/NAME --jq .id', async () => {
    const calls: string[][] = [];
    const id = await ghRepoId(async (a) => {
      calls.push(a);
      return { exitCode: 0, stdout: '123456789\n' };
    }, 'acme/coffee-corner');
    expect(id).toBe(123456789);
    expect(calls).toEqual([['api', 'repos/acme/coffee-corner', '--jq', '.id']]);
  });

  it('is undefined (never a failure) when gh fails, prints no number or throws', async () => {
    expect(await ghRepoId(async () => ({ exitCode: 1, stdout: '' }), 'a/b')).toBeUndefined();
    expect(await ghRepoId(async () => ({ exitCode: 0, stdout: 'octo' }), 'a/b')).toBeUndefined();
    expect(await ghRepoId(async () => ({ exitCode: 0, stdout: '' }), 'a/b')).toBeUndefined();
    expect(
      await ghRepoId(async () => {
        throw new Error('gh is not installed on this computer');
      }, 'a/b'),
    ).toBeUndefined();
  });
});

describe('underDefaultOwner', () => {
  const read = (defaultOwner?: string) =>
    memoryAccessStore({
      kind: 'ok',
      access: {
        version: 1,
        hosts: {
          'github.com': {
            connected: true,
            limit: { mode: 'created', repos: [] },
            created: [],
            confirmed: false,
            ...(defaultOwner ? { defaultOwner } : {}),
            updatedAt: '2027-01-01T00:00:00Z',
          },
        },
      },
    }).read();

  it('is true only for a repository under the default owner of the host (any case)', () => {
    expect(underDefaultOwner('acme/x', 'github.com', read('acme'))).toBe(true);
    expect(underDefaultOwner('ACME/x', 'GitHub.com', read('acme'))).toBe(true);
    expect(underDefaultOwner('other/x', 'github.com', read('acme'))).toBe(false);
    expect(underDefaultOwner('acme/x', 'github.com', read())).toBe(false);
    expect(underDefaultOwner('acme/x', 'gitlab.com', read('acme'))).toBe(false);
  });

  it('is false in legacy mode and when the record cannot be read', () => {
    expect(underDefaultOwner('acme/x', 'github.com', { kind: 'none' })).toBe(false);
    expect(underDefaultOwner('acme/x', 'github.com', { kind: 'unreadable' } as never)).toBe(false);
  });
});
