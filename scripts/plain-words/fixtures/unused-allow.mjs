// A test configuration: the real scope with one allow-list entry that nothing uses.
import { SCOPE } from '../../../packages/shared/src/plain-words/core-scope.ts';

export { SCOPE };
export const ALLOW = [
  {
    file: 'scripts/plain-words/fixtures/pass/Labels.tsx',
    text: 'Add a workstation',
    reason: 'test entry',
  },
];
