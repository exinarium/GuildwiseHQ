import { describe, expect, it } from 'vitest';
import { blockedSwitch, DEFAULT_DEVOPS_ACCESS, devopsSwitchOn } from '../src/index.ts';

/** gate-fixes-5 (F1b, N7): the paths switch is on only for a folder it covers (normalized, separator-aware). */
describe('devopsSwitchOn with a path', () => {
  const access = { ...DEFAULT_DEVOPS_ACCESS, allowedPaths: ['/srv/app', '/home/u/work/'] };
  it.each([
    ['/srv/app', true],
    ['/srv/app/conf', true],
    ['/srv/app2', false],
    ['/srv', false],
    ['/home/u/work/qa', true],
    ['/home/u/work/../other', false],
    ['/srv//app/./x', true],
  ])('%s: %s', (p, on) => {
    expect(devopsSwitchOn(access, 'allowedPaths', p)).toBe(on);
  });

  it('without a path the paths switch is off however many folders are allowed; other switches as before', () => {
    expect(devopsSwitchOn(access, 'allowedPaths')).toBe(false);
    expect(devopsSwitchOn({ ...access, allowInstall: true }, 'allowInstall')).toBe(true);
  });

  it('blockedSwitch: one allowed folder no longer covers an ask for another', () => {
    const ask = { action: 'x', reason: 'r', commands: [], blockedBy: 'allowedPaths' as const };
    expect(blockedSwitch(access, { ...ask, alwaysPath: '/srv/other' })).toBe('allowedPaths');
    expect(blockedSwitch(access, { ...ask, alwaysPath: '/srv/app/sub' })).toBeNull();
    expect(blockedSwitch(access, ask)).toBe('allowedPaths');
  });
});
