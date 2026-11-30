import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { addTildeWriteHint } from '../src/adapters/claude-code.ts';
import type { ClaudeSettings } from '../src/adapters/claude-policy.ts';

/**
 * p3 card 8 (d), T8d: a `~`-spelled write in a runner-built box gets the runner's "write the full path" hint (exit 2, the
 * full path on stderr), not Claude Code's generic permission denial. Reads and copies FROM `~` pass. A hint, not a boundary.
 */
const BOX_HOME = '/data/agents/x/.claude-box/home';
const REAL_HOME = '/home/owner';

const hookOf = (level: 'inner' | 'outer', matcher: string): string | undefined => {
  const s = { permissions: { allow: [], deny: [] } } as unknown as ClaudeSettings;
  addTildeWriteHint(s, { level, boxHome: BOX_HOME, realHome: REAL_HOME });
  return s.hooks?.PreToolUse?.find((h) => h.matcher === matcher)?.hooks[0]?.command;
};
const run = (command: string, tool: string, input: Record<string, unknown>) =>
  spawnSync('sh', ['-c', command], {
    input: JSON.stringify({ tool_name: tool, tool_input: input }),
    encoding: 'utf8',
  });

describe('p3 card 8 (d): the ~ write hint', () => {
  it.each([
    ['inner', 'Write', { file_path: '~/x', content: 'a' }, `${REAL_HOME}/x`],
    ['outer', 'Write', { file_path: '~/notes/a.txt', content: 'a' }, `${REAL_HOME}/notes/a.txt`],
    ['inner', 'Edit', { file_path: '$HOME/y.conf', old_string: 'a', new_string: 'b' }, `${REAL_HOME}/y.conf`],
    ['outer', 'NotebookEdit', { notebook_path: '${HOME}/n.ipynb' }, `${REAL_HOME}/n.ipynb`],
  ] as const)('%s box: %s with a ~ path exits 2 with the full path', (level, tool, input, full) => {
    const cmd = hookOf(level, 'Write|Edit|NotebookEdit') as string;
    const r = run(cmd, tool, input);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`Write the full path instead: ${full}.`);
    expect(r.stderr).toContain(BOX_HOME);
  });

  it('a file tool with a full path passes', () => {
    const cmd = hookOf('inner', 'Write|Edit|NotebookEdit') as string;
    expect(run(cmd, 'Write', { file_path: '/srv/app/x', content: '~/y' }).status).toBe(0);
  });

  it.each([
    ['printf a > ~/x', `${REAL_HOME}/x`],
    ['echo hi >> ~/log.txt', `${REAL_HOME}/log.txt`],
    ['date | tee -a ~/out', `${REAL_HOME}/out`],
    ['mkdir -p $HOME/tools', `${REAL_HOME}/tools`],
    ['cd /srv && touch "~/stamp"', `${REAL_HOME}/stamp`],
  ])('inner box: Bash `%s` exits 2 with the full path and the --write way out', (c, full) => {
    const r = run(hookOf('inner', 'Bash') as string, 'Bash', { command: c });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain(`Write the full path instead: ${full}.`);
    expect(r.stderr).toContain('aom devops-outside --write <full path>');
    expect(r.stderr).toContain('a plain write error raises no step');
  });

  it.each(['cp ~/a /tmp/b', 'cat ~/a', 'ls ~', 'guarantee ~/x', 'printf a > /srv/x', 'echo "$(touchy ~/a)"'])(
    'inner box: Bash `%s` passes',
    (c) => {
      const r = run(hookOf('inner', 'Bash') as string, 'Bash', { command: c });
      expect(r.status, r.stderr).toBe(0);
    },
  );

  it('the input is never evaluated: a command substitution in the path is printed, not run', () => {
    const r = run(hookOf('inner', 'Bash') as string, 'Bash', { command: 'printf a > ~/$(id -u)' });
    expect(r.status).toBe(2);
    expect(r.stderr).not.toMatch(/\/\d+\.? /);
  });

  it('the outer box gets no Bash hook (its guard gives the hint for shell writes)', () => {
    expect(hookOf('outer', 'Bash')).toBeUndefined();
  });
});
