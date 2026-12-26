import { BUSINESS_CARD_TYPES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { effectiveCompletion } from '../src/commands/completion.ts';

// Answers each query the way the real tables would: a project keeps its code on a computer only when asked to.
const db = (projectDefault: string | null, opts: { localRepo?: boolean } = {}) => ({
  query: async (text: string) => {
    if (/FROM project_repos/.test(text)) {
      const rows = opts.localRepo ? [{ '?column?': 1 }] : [];
      return { rows, rowCount: rows.length };
    }
    if (/FROM projects/.test(text)) return { rows: [{ default_completion: projectDefault }], rowCount: 1 };
    throw new Error(`unexpected query: ${text}`);
  },
});

describe('effectiveCompletion', () => {
  it.each(BUSINESS_CARD_TYPES)(
    'a %s card has no git completion even when the project default is merge',
    async (t) => {
      const r = await effectiveCompletion(db('merge') as never, {
        card_type: t,
        project_id: 'p',
        completion_action: 'merge',
      });
      expect(r.action).toBeNull();
    },
  );

  it('a dev card follows the project default', async () => {
    const r = await effectiveCompletion(db('merge') as never, {
      card_type: 'feature',
      project_id: 'p',
      completion_action: null,
    });
    expect(r).toEqual({ action: 'merge', source: 'project' });
  });

  it('a dev card keeps its own override', async () => {
    const r = await effectiveCompletion(db('merge') as never, {
      card_type: 'bug',
      project_id: 'p',
      completion_action: 'pr',
    });
    expect(r).toEqual({ action: 'pr', source: 'card' });
  });

  it('a project that keeps its code on a computer merges even when the card asks for a pull request', async () => {
    const r = await effectiveCompletion(db('pr', { localRepo: true }) as never, {
      card_type: 'bug',
      project_id: 'p',
      completion_action: 'pr',
    });
    expect(r).toEqual({ action: 'merge', source: 'project' });
  });

  it('a dev card that still carries the retired push_branch follows the project default', async () => {
    const r = await effectiveCompletion(db('pr') as never, {
      card_type: 'feature',
      project_id: 'p',
      completion_action: 'push_branch',
    });
    expect(r).toEqual({ action: 'pr', source: 'project' });
  });
});
