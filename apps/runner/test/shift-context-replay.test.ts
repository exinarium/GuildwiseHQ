import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderShiftContext, SHIFT_CONTEXT_RPC } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  addCompactReplay,
  addInstallRedirect,
  SHIFT_CONTEXT_FILE,
  withBoxCompactReplay,
} from '../src/adapters/claude-code.ts';
import type { ClaudeSettings } from '../src/adapters/claude-policy.ts';
import { TOOLCHAIN_INSTALL_RULE, toolchainListNote, toolchainNote } from '../src/toolchain/registry.ts';

const settings = (): ClaudeSettings => ({}) as ClaudeSettings;

describe('the per-shift notes come back after a Claude Code compaction', () => {
  const notes = [
    { key: 'identity' as const, text: '# Who you are\nYou are Ada.' },
    { key: 'base_commit' as const, text: '## Base commit\nYour branch is based on `abc123`.' },
    { key: 'time_limit' as const, text: 'This shift may run for at most 60 minutes.' },
  ];

  it('a boxed session (DevOps box, Mac box, CEO read box) writes the notes in its config folder and gets the same hook', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'box-config-'));
    const before = settings();
    const out = withBoxCompactReplay(before, configDir, renderShiftContext(notes));
    const hook = out.hooks?.SessionStart?.find((e) => e.matcher === 'compact');
    const command = hook?.hooks[0]?.command ?? '';
    expect(command).toContain(join(configDir, SHIFT_CONTEXT_FILE));
    const printed = execFileSync('sh', ['-c', command], { encoding: 'utf8' });
    expect(printed).toContain('Your branch is based on `abc123`.');
    expect(printed).toContain('at most 60 minutes');
    // the settings it was given are not changed; without notes nothing is added
    expect(before.hooks).toBeUndefined();
    expect(withBoxCompactReplay(before, configDir, undefined)).toBe(before);
  });

  it("a SessionStart hook with matcher 'compact' prints the session's shift-context.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctx it's "));
    const file = join(dir, SHIFT_CONTEXT_FILE);
    writeFileSync(file, renderShiftContext(notes));
    const s = settings();
    addCompactReplay(s, file);
    const hook = s.hooks?.SessionStart?.[0];
    expect(hook?.matcher).toBe('compact');
    const command = hook?.hooks[0]?.command ?? '';
    const out = execFileSync('sh', ['-c', command], { encoding: 'utf8' });
    expect(out).toBe(renderShiftContext(notes));
    expect(out).toContain('abc123');
    expect(out).toContain('at most 60 minutes');
  });

  it('a missing file prints nothing and never fails the session', () => {
    const s = settings();
    addCompactReplay(s, join(tmpdir(), 'no-such-dir', SHIFT_CONTEXT_FILE));
    const command = s.hooks?.SessionStart?.[0]?.hooks[0]?.command ?? '';
    expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' })).toBe('');
  });

  it('keeps the other hooks (install redirect) and they keep it', () => {
    const s = settings();
    addInstallRedirect(s);
    addCompactReplay(s, '/own/shift-context.md');
    expect(s.hooks?.PreToolUse).toHaveLength(1);
    expect(s.hooks?.SessionStart).toHaveLength(1);
    addInstallRedirect(s);
    expect(s.hooks?.SessionStart).toHaveLength(1);
    expect(s.hooks?.PreToolUse).toHaveLength(2);
  });

  it('names the runner verb behind `aom shift context`', () => {
    expect(SHIFT_CONTEXT_RPC).toBe('shift.context');
  });
});

describe('toolchains: the list is per shift, the install rule is fixed', () => {
  it('the old line is the list and the rule together, word for word', () => {
    expect(toolchainNote('node 22', 'off: go')).toBe(
      `${toolchainListNote('node 22', 'off: go')} ${TOOLCHAIN_INSTALL_RULE}`,
    );
    expect(toolchainListNote('')).toContain('none registered');
    expect(toolchainListNote('node 22')).not.toContain('do not install');
    expect(TOOLCHAIN_INSTALL_RULE).toContain('do not install it yourself');
  });
});
