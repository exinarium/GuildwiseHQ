import { describe, expect, it } from 'vitest';
import { installOf } from '../src/queries/org-health.ts';

/** The health page's "how it is installed", from the columns the hello writes (runnerInstallOf). */
describe('installOf', () => {
  it('passes a stored install through, with the name of a named install', () => {
    expect(installOf('system', null)).toEqual({ kind: 'system', instance: null });
    expect(installOf('system', 'uat')).toEqual({ kind: 'system', instance: 'uat' });
    expect(installOf('own', null)).toEqual({ kind: 'own', instance: null });
    expect(installOf('wsl', '')).toEqual({ kind: 'wsl', instance: null });
  });

  it('is null when nothing was stored or the value is not a known kind', () => {
    expect(installOf(null, null)).toBeNull();
    expect(installOf(undefined, 'uat')).toBeNull();
    expect(installOf('other', null)).toBeNull();
  });
});
