import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';

/**
 * A release prep's guard has no DevOps access switches (`access` absent), so it never refuses a command for a switch that
 * is off. An `aom devops-approval --switch` from a release prep therefore finds no recorded switch refusal and is handled
 * as an ordinary approval (`checkedSwitch` drops the claimed switch).
 */
const ROOT = '/home/u/.aom-runner';
const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 'prep-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  ...over,
});
const SWITCH_RULES = ['install_off', 'docker_off', 'paths'];

describe('a release-prep --switch approval', () => {
  it.each(['npm install left-pad', 'docker ps', 'pnpm add -D vitest'])(
    'no switch refusal is recorded for %s without access switches',
    (command) => {
      const v = classifyCommand(command, cfg(), '/home/u/src/toy', {});
      expect(SWITCH_RULES).not.toContain(v.rule);
    },
  );

  it('with the switches set and off, the same install is a switch refusal (what a DevOps shift sees)', () => {
    const v = classifyCommand(
      'npm install left-pad',
      cfg({ access: { allowInstall: false, allowDocker: false, allowedPaths: [] } }),
      '/home/u/src/toy',
      {},
    );
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('install_off');
  });
});
