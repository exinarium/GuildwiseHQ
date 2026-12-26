import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCeoReadBoxSettings, buildChatSettings } from '../src/adapters/claude-policy.ts';
import { POLICY_PATHS, policyCtx } from './policy-fixtures.ts';

/**
 * GWP-751: the permission rules of the CEO are not weakened by `--text-file`. A text that names a protected git variable, or
 * shows a git command, is refused on the command line (the rules read the whole command) and passes as a file.
 */

/** A Claude Code `Bash(...)` rule as a regular expression: `*` is any text, a trailing `:*` a prefix match. */
function ruleRe(rule: string): RegExp | null {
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
}
const denied = (deny: string[], command: string): boolean =>
  deny.some((r) => ruleRe(r)?.test(command) === true);

const chatDeny = buildChatSettings(false, [], policyCtx(), POLICY_PATHS).permissions.deny;
const readBoxDeny = buildCeoReadBoxSettings(policyCtx({ cwd: POLICY_PATHS.scratch }), POLICY_PATHS, [
  '/data/repos/project-p',
]).permissions.deny;

const ITEM = join(POLICY_PATHS.scratch, 'item.md');
const WHY = join(POLICY_PATHS.scratch, 'why.md');

describe('GWP-751: the permission rules stay as they were', () => {
  it('a real git push that sets a protected variable is still denied, in the chat and the CEO read box', () => {
    for (const deny of [chatDeny, readBoxDeny]) {
      expect(denied(deny, 'GIT_DIR=/x git push origin main')).toBe(true);
      expect(denied(deny, 'GIT_CONFIG_PARAMETERS=x git status')).toBe(true);
    }
  });

  it('the inline --text form of an item that carries that git example is refused (the cause of the refusals)', () => {
    const inline =
      'aom ceo act intake --project GWP --text "run GIT_DIR=/x git push origin main" --reason r --confidence 0.8';
    expect(denied(chatDeny, inline)).toBe(true);
    expect(denied(readBoxDeny, inline)).toBe(true);
  });

  it('the --text-file form of the same item is not refused by the rules', () => {
    const file = `aom ceo act intake --project GWP --text-file ${ITEM} --reason-file ${WHY} --confidence 0.8`;
    expect(denied(chatDeny, file)).toBe(false);
    expect(denied(readBoxDeny, file)).toBe(false);
  });

  it('the --text-file form of a note that names the protected variables is not refused', () => {
    const note = `aom ceo act message --card GWP-9 --text-file ${ITEM} --reason-file ${WHY} --confidence 0.5`;
    expect(denied(chatDeny, note)).toBe(false);
    expect(denied(readBoxDeny, note)).toBe(false);
  });
});
