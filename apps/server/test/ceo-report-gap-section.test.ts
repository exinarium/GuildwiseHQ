import { describe, expect, it } from 'vitest';
import { placeGapSection } from '../src/ceo/report.ts';

const section = '## Finished with a gap\n- GWP-1 (Upload): needs a real device. Decided by Ada.';

describe('placeGapSection: the server list is the record', () => {
  it("replaces Ada's own section in place, keeping the sections after it", () => {
    const report = [
      '# Daily report',
      '## What I did\n- x',
      '## Finished with a gap\nAda wrote her own lines here.',
      '## Decided for you\n- y',
    ].join('\n\n');
    const out = placeGapSection(report, section);
    expect(out).toBe(
      ['# Daily report', '## What I did\n- x', section, '## Decided for you\n- y'].join('\n\n'),
    );
    expect(out.match(/^## Finished with a gap/gm)).toHaveLength(1);
    expect(out).not.toContain('Ada wrote her own lines');
  });

  it('replaces it when it is the last section', () => {
    const out = placeGapSection('# Daily report\n\n## Finished with a gap\nher words', section);
    expect(out).toBe(`# Daily report\n\n${section}`);
  });

  it('without one, puts the section before Decided for you as before', () => {
    const out = placeGapSection('# Daily report\n\n## Decided for you\n- y', section);
    expect(out).toBe(`# Daily report\n\n${section}\n\n## Decided for you\n- y`);
  });
});
