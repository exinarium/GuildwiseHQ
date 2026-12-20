import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { buildChatSettings, buildShiftSettings, gitDenyForms } from '../src/adapters/claude-policy.ts';
import { POLICY_PATHS, policyCtx } from './policy-fixtures.ts';

/** GWP-358 gap 3: `git update-ref`, `git pack-refs` and `git symbolic-ref` are denied in every form for read-only roles. */
const perms = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(key);
  return r.permissions;
};
const ruleRe = (rule: string): RegExp | null => {
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m?.[1]) return null;
  let p = m[1];
  const prefix = p.endsWith(':*');
  if (prefix) p = p.slice(0, -2);
  const body = p
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${prefix ? '( .*)?' : ''}$`, 's');
};
const denies = (deny: string[], command: string): boolean =>
  deny.some((r) => ruleRe(r)?.test(command) === true);

const FORMS = [
  'git update-ref refs/heads/main abc',
  'git -C /w update-ref refs/heads/main abc',
  'git --git-dir=/w/.git update-ref -d refs/heads/main',
  'GIT_DIR=/w/.git git update-ref refs/heads/main abc',
  'env GIT_DIR=/w/.git git update-ref refs/heads/main abc',
  '/usr/bin/git update-ref refs/heads/main abc',
  'git pack-refs --all',
  'git -C /w pack-refs --all --prune',
  'GIT_DIR=/w/.git git pack-refs --all',
  '/usr/bin/git pack-refs --all',
  'git symbolic-ref HEAD refs/heads/x',
  'git -C /w symbolic-ref HEAD refs/heads/x',
  'GIT_DIR=/w/.git git symbolic-ref HEAD refs/heads/x',
  '/usr/bin/git symbolic-ref HEAD refs/heads/x',
  'git-update-ref refs/heads/main abc',
  'git-pack-refs --all',
];

describe('plumbing ref writes in the read-only roles tool deny rules', () => {
  it('the plain prefix rule exists for every verb', () => {
    const rules = gitDenyForms(['update-ref', 'pack-refs', 'symbolic-ref']);
    for (const v of ['update-ref', 'pack-refs', 'symbolic-ref']) expect(rules).toContain(`Bash(git ${v}:*)`);
  });

  it('shift settings of every read-only role and chat settings deny every form', () => {
    for (const key of ['reviewer', 'pre_reviewer', 'planner', 'tester']) {
      const deny = buildShiftSettings(perms(key), policyCtx(), POLICY_PATHS, key).permissions.deny;
      for (const c of FORMS) expect(denies(deny, c), `${key}: ${c}`).toBe(true);
    }
    const chat = buildChatSettings(true, [], policyCtx(), POLICY_PATHS).permissions.deny;
    for (const c of FORMS) expect(denies(chat, c), `chat: ${c}`).toBe(true);
  });

  it('the builder gets the two plain rules and no branch-moving ones', () => {
    const deny = buildShiftSettings(perms('builder'), policyCtx(), POLICY_PATHS, 'builder').permissions.deny;
    expect(deny).toContain('Bash(git update-ref:*)');
    expect(deny).toContain('Bash(git pack-refs:*)');
    expect(deny).not.toContain('Bash(git checkout:*)');
  });
});
