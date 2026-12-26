import { describe, expect, it } from 'vitest';
import { officeCommandRefusal } from '../src/runner.ts';

describe('office work only: tool manager commands', () => {
  it('refuses tool installs, declines and retries (an office computer has no toolchains)', () => {
    for (const c of ['tool.install', 'tool.decline', 'tool.retry'])
      expect(officeCommandRefusal('office', c), c).toMatch(/^office_only_workstation: /);
  });

  it('runs them in full mode', () => {
    for (const c of ['tool.install', 'tool.decline', 'tool.retry'])
      expect(officeCommandRefusal('full', c), c).toBeNull();
  });
});
