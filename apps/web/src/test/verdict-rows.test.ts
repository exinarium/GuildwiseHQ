import { describe, expect, it } from 'vitest';
import { verdictRows } from '../lib/verdict-rows.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('verdict rows on the card', () => {
  it('shows the reviewed, tested and owner-approved commits', () => {
    expect(
      verdictRows({ headSha: A, reviewedSha: A, testedSha: A, ownerApproval: { approvedSha: A } }),
    ).toEqual([
      { k: 'Reviewed at', v: 'aaaaaaaaaa' },
      { k: 'Tested at', v: 'aaaaaaaaaa' },
      { k: 'Owner approved at', v: 'aaaaaaaaaa' },
    ]);
  });

  it('marks a verdict for an earlier commit', () => {
    expect(verdictRows({ headSha: B, reviewedSha: A, testedSha: null })).toEqual([
      { k: 'Reviewed at', v: 'aaaaaaaaaa (earlier commit)' },
    ]);
  });

  it('shows nothing without lean facts', () => {
    expect(verdictRows(null)).toEqual([]);
  });
});
