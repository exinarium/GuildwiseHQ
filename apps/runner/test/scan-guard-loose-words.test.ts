import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';

// GWP-716: `aom devops-done` and `aom devops-question` take only their flags, so the scan guard refuses a loose word
// after them and still allows them with their known flags.

const ROOT = '/home/u/.aom-runner';
const SCRATCH = `${ROOT}/agents/devops/scratch`;
const scanCfg: GuardConfig = {
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  readOnlyScan: true,
  scratch: SCRATCH,
};
const judge = (line: string) => classifyCommand(line, scanCfg, SCRATCH);

describe('scan guard: no loose words after devops-done and devops-question', () => {
  it.each([
    ['aom devops-done --summary "scan done" extra', 'devops-done', 'extra'],
    ['aom devops-done extra --summary "scan done"', 'devops-done', 'extra'],
    ['aom devops-done scan done', 'devops-done', 'scan'],
    ['aom devops-question --text "which folder?" --reason "A or B" extra', 'devops-question', 'extra'],
    ['aom devops-question which folder', 'devops-question', 'which'],
  ])('refuses %s', (line, cmd, word) => {
    const v = judge(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('scan_read_only');
    expect(v.reason).toContain(`\`aom ${cmd} ${word}\``);
    expect(v.reason).toContain('a loose word');
  });

  it.each([
    'aom devops-done --summary "scan done"',
    'aom devops-done --summary "scan done" --command "ls -la"',
    `aom devops-done --summary-file ${SCRATCH}/summary.md`,
    `aom devops-done --summary-file ${SCRATCH}/summary.md --commands-file ${SCRATCH}/commands.txt`,
    'aom devops-question --text "which folder is the app?" --reason "A) web B) site"',
    'aom devops-question --text=which --reason=because',
  ])('allows %s', (line) => {
    expect(judge(line).decision).toBe('allowed');
  });

  it('an unknown flag keeps the generic refusal (no loose-word reason)', () => {
    const v = judge('aom devops-question --message "which folder?"');
    expect(v.decision).toBe('refused');
    expect(v.reason).toMatch(/`aom devops-question --message`/);
    expect(v.reason).not.toContain('a loose word');
  });
});
