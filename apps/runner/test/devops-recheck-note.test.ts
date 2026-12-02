import { describe, expect, it } from 'vitest';
import { DEVOPS_BOX_NOTE } from '../src/devops/requests.ts';

describe('the DevOps box note', () => {
  it('says to check the problem still exists before asking for access outside the box', () => {
    expect(DEVOPS_BOX_NOTE).toContain('First check that the problem still exists');
    expect(DEVOPS_BOX_NOTE).toContain('Already fixed');
    expect(DEVOPS_BOX_NOTE.indexOf('First check')).toBeLessThan(
      DEVOPS_BOX_NOTE.indexOf('If the request needs something the box does not allow'),
    );
  });
});
