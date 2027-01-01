import { describe, expect, it } from 'vitest';
import {
  CODEX_RUNTIME,
  devopsMacRuntimeText,
  devopsRuntimeProblem,
  devopsUnboxedProblem,
  GEMINI_RUNTIME,
  OPENCODE_RUNTIME,
  runtimeRoleRefusal,
} from '../src/index.ts';

// GWP-934: the runtimes whose DevOps box is bubblewrap only say plainly on a Mac that DevOps runs on Claude Code there.

const LINUX_ONLY: Array<[string, string]> = [
  [CODEX_RUNTIME, 'Codex'],
  [GEMINI_RUNTIME, 'Gemini CLI'],
  [OPENCODE_RUNTIME, 'opencode'],
];
const devops = {
  roleKey: 'devops',
  isDevops: true,
  permissions: { allowedTools: [], writableGlobs: null, browser: false },
};

describe('GWP-934: DevOps on a Mac', () => {
  it.each(LINUX_ONLY)(
    '%s: one plain sentence naming the runtime and Claude Code, no apt or bubblewrap',
    (rt, short) => {
      const text = devopsMacRuntimeText(rt);
      expect(text).toBe(`The DevOps engineer cannot run on ${short} on a Mac yet. Use Claude Code.`);
      expect(text).not.toMatch(/\bapt\b|bubblewrap/i);
      expect(devopsRuntimeProblem(rt, { platform: 'darwin' })).toBe(text);
      // before the harness rule: Codex in its own sandbox on a Mac is not told to use a Linux setting
      expect(devopsRuntimeProblem(rt, { platform: 'darwin', harness: false })).toBe(text);
      expect(devopsUnboxedProblem(rt, { platform: 'darwin', harness: false })).toBe(text);
      expect(runtimeRoleRefusal(rt, devops as never, { platform: 'darwin' })).toEqual({
        guarantee: 'own_guard',
        message: text,
      });
    },
  );

  it('Claude Code and the mock are never refused on a Mac', () => {
    expect(devopsRuntimeProblem('claude-code', { platform: 'darwin' })).toBeNull();
    expect(devopsRuntimeProblem('mock', { platform: 'darwin' })).toBeNull();
  });

  it.each(LINUX_ONLY)('%s: Linux and an unknown platform answer as before', (rt) => {
    expect(devopsRuntimeProblem(rt, { platform: 'linux' })).toBe(devopsRuntimeProblem(rt, {}));
    expect(devopsRuntimeProblem(rt, { platform: 'linux', harness: false })).toBe(
      devopsRuntimeProblem(rt, { harness: false }),
    );
    expect(devopsRuntimeProblem(rt, {})).not.toBe(devopsMacRuntimeText(rt));
  });
});
