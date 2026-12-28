import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { recheckFile } from '../src/forge/connect.ts';
import {
  type AccessStore,
  fileAccessStore,
  type HostAccess,
  memoryAccessStore,
  recordSignIn,
} from '../src/forge/github-access.ts';
import {
  askGitHubAccess,
  type GitHubChoiceDeps,
  githubAfterSignIn,
  limitQuestionLines,
  numbersPhrase,
  ownerQuestionLines,
} from '../src/setup/github-choice.ts';

const ACCOUNT = { login: 'sam-k', id: 7 };
const OWNERS = ['sam-k', 'pawsome-studio'];

/** A prompter that answers `text()` from a script and records what it was asked. */
function answering(...answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    text: vi.fn(async (q: string) => {
      asked.push(q);
      return answers.shift() ?? '';
    }),
  };
}

function signedIn(owners = OWNERS, account = ACCOUNT): AccessStore & { current: unknown } {
  const store = memoryAccessStore();
  recordSignIn(store, 'github.com', account, owners);
  return store;
}

function entry(store: AccessStore): HostAccess {
  const r = store.read();
  if (r.kind !== 'ok') throw new Error('no record');
  return r.access.hosts['github.com'] as HostAccess;
}

function deps(
  store: AccessStore,
  prompter: ReturnType<typeof answering>,
  over: Partial<Omit<GitHubChoiceDeps, 'touch'>> = {},
): GitHubChoiceDeps & { lines: string[]; touch: ReturnType<typeof vi.fn> } {
  const lines: string[] = [];
  const touch = vi.fn();
  return {
    host: 'github.com',
    store,
    prompter,
    out: (l) => lines.push(l),
    interactive: true,
    listRepos: async () => ['sam-k/site', 'sam-k/api', 'sam-k/old'],
    lines,
    ...over,
    touch,
  };
}

const LATER =
  'Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to sam-k)';

/** Only the record's answers, without the time it was written. */
const answers = (h: HostAccess) => {
  const { updatedAt: _u, ...rest } = h;
  return rest;
};

describe('GitHub access questions in the terminal', () => {
  it('shows both questions as numbered choices with Decide later as the last number', () => {
    expect(limitQuestionLines()).toEqual([
      'Where may the team work?',
      '    Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team touch. You can change it any time.',
      '    1) Only repositories Guildwise creates (Recommended). Safest start. Your existing code is untouched.',
      '    2) Repositories I choose. Pick from your repositories next.',
      '    3) All my repositories. Includes ones you create later.',
      '    4) Decide later',
    ]);
    expect(ownerQuestionLines(OWNERS)).toEqual([
      'Create new repositories in',
      '    Some organizations ask an owner to approve GitHub’s sign-in tool once.',
      '    1) sam-k (personal)',
      '    2) pawsome-studio (organization)',
      '    3) Decide later',
    ]);
    expect(numbersPhrase(2)).toBe('1 or 2');
    expect(numbersPhrase(4)).toBe('1, 2, 3 or 4');
  });

  it('answering both stores them in one change and confirms the record', async () => {
    const store = signedIn();
    const p = answering('3', '2');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, true)).toBe('answered');
    const h = entry(store);
    expect(h.limit).toEqual({ mode: 'all', repos: [] });
    expect(h.defaultOwner).toBe('pawsome-studio');
    expect(h.confirmed).toBe(true);
    expect(d.touch).toHaveBeenCalledTimes(1);
    expect(p.asked).toEqual([
      'Type 1, 2, 3 or 4 (Enter: decide later):',
      'Type 1, 2 or 3 (Enter: decide later):',
    ]);
    expect(d.lines.at(-1)).toBe(
      'Connect your code … the team works in all your repositories; new repositories go to pawsome-studio (change it in Settings > Code hosting)',
    );
  });

  it('Repositories I choose: lists the repositories by number and stores the picked ones', async () => {
    const store = signedIn();
    const d = deps(store, answering('2', '1 3, 3', '1'));
    expect(await askGitHubAccess(d, true)).toBe('answered');
    const h = entry(store);
    expect(h.limit).toEqual({
      mode: 'chosen',
      repos: [{ fullName: 'sam-k/site' }, { fullName: 'sam-k/old' }],
    });
    expect(h.defaultOwner).toBe('sam-k');
    expect(h.confirmed).toBe(true);
    expect(d.lines).toContain('    1) sam-k/site');
    expect(d.lines).toContain('    3) sam-k/old');
    expect(d.lines.at(-1)).toBe(
      'Connect your code … the team works in 2 repositories you chose; new repositories go to sam-k (change it in Settings > Code hosting)',
    );
  });

  it('Enter on the first question: nothing stored, the second not asked, one later line', async () => {
    const store = signedIn();
    const before = entry(store);
    const p = answering('');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store)).toEqual(before);
    expect(entry(store).confirmed).toBe(false);
    expect(p.text).toHaveBeenCalledTimes(1);
    expect(d.lines.filter((l) => l.startsWith('Connect your code'))).toEqual([LATER]);
    expect(d.touch).not.toHaveBeenCalled();
  });

  it('Decide later (4) on the first question: the same as Enter', async () => {
    const store = signedIn();
    const before = entry(store);
    const d = deps(store, answering('4'));
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store)).toEqual(before);
    expect(d.lines.at(-1)).toBe(LATER);
  });

  it('a skip on the second question drops the first answer: the limit is never widened', async () => {
    const store = signedIn();
    const d = deps(store, answering('3', ''));
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store).limit).toEqual({ mode: 'created', repos: [] });
    expect(entry(store).confirmed).toBe(false);
    expect(d.lines.at(-1)).toBe(LATER);
  });

  it('no keyboard: nothing asked, nothing stored, the later line', async () => {
    const store = signedIn();
    const before = entry(store);
    const p = answering('3', '1');
    const d = deps(store, p, { interactive: false });
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(p.text).not.toHaveBeenCalled();
    expect(entry(store)).toEqual(before);
    expect(d.lines).toEqual([LATER]);
  });

  it('three unknown answers count as decide later', async () => {
    const store = signedIn();
    const p = answering('x', '9', 'all');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(p.text).toHaveBeenCalledTimes(3);
    expect(entry(store).confirmed).toBe(false);
    expect(d.lines.at(-1)).toBe(LATER);
  });

  it('an unknown answer asks again and then takes the right one', async () => {
    const store = signedIn();
    const d = deps(store, answering('7', '1', 'nope', '1'));
    expect(await askGitHubAccess(d, true)).toBe('answered');
    expect(entry(store).limit.mode).toBe('created');
    expect(entry(store).confirmed).toBe(true);
  });

  it('a repository list that fails stores nothing and says where to choose', async () => {
    const store = signedIn();
    const d = deps(store, answering('2', '1'), {
      listRepos: async () => {
        throw new Error('gh repo list failed: network\nmore');
      },
    });
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store).limit.mode).toBe('created');
    expect(entry(store).confirmed).toBe(false);
    expect(d.lines).toContain(
      '    Could not list your repositories (gh repo list failed: network). Choose them in Settings > Code hosting.',
    );
    expect(d.lines.at(-1)).toBe(LATER);
  });

  it('an empty repository list stores nothing', async () => {
    const store = signedIn();
    const d = deps(store, answering('2'), { listRepos: async () => [] });
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store).confirmed).toBe(false);
  });

  it('one owner: the second question offers the account and Decide later', async () => {
    const store = signedIn(['sam-k']);
    const p = answering('1', '1');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, true)).toBe('answered');
    expect(p.asked[1]).toBe('Type 1 or 2 (Enter: decide later):');
    expect(d.lines).toContain('    2) Decide later');
  });

  it('already signed in and confirmed: nothing asked, nothing printed', async () => {
    const store = signedIn();
    await askGitHubAccess(deps(store, answering('1', '1')), true);
    const p = answering('3', '2');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, false)).toBe('none');
    expect(p.text).not.toHaveBeenCalled();
    expect(d.lines).toEqual([]);
  });

  it('already signed in but never confirmed: both questions are asked', async () => {
    const store = signedIn();
    const d = deps(store, answering('1', '2'));
    expect(await askGitHubAccess(d, false)).toBe('answered');
    expect(entry(store).confirmed).toBe(true);
    expect(entry(store).defaultOwner).toBe('pawsome-studio');
  });

  it('a new sign-in by the same account on a confirmed record asks again; Enter keeps the choice', async () => {
    const store = signedIn();
    await askGitHubAccess(deps(store, answering('3', '2')), true);
    recordSignIn(store, 'github.com', ACCOUNT, OWNERS);
    const before = entry(store);
    expect(before.confirmed).toBe(true);
    const p = answering('');
    const d = deps(store, p);
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(p.text).toHaveBeenCalledTimes(1);
    expect(answers(entry(store))).toEqual(answers(before));
    expect(d.lines.filter((l) => l.startsWith('Connect your code'))).toEqual([]);
  });

  it('a new sign-in by a different account goes back to the safe limit: the later line', async () => {
    const store = signedIn();
    await askGitHubAccess(deps(store, answering('3', '1')), true);
    recordSignIn(store, 'github.com', { login: 'alex-m', id: 9 }, ['alex-m']);
    const d = deps(store, answering(''));
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store).confirmed).toBe(false);
    expect(entry(store).limit).toEqual({ mode: 'created', repos: [] });
    expect(entry(store).defaultOwner).toBe('alex-m');
    expect(d.lines.at(-1)).toBe(
      'Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to alex-m)',
    );
  });

  it('a different account removes chosen repositories; the same account keeps its choice', () => {
    const store = signedIn();
    const rec = store.read();
    if (rec.kind !== 'ok') throw new Error('no record');
    const h = rec.access.hosts['github.com'] as HostAccess;
    h.limit = { mode: 'chosen', repos: [{ fullName: 'a/b', id: 1 }] };
    h.confirmed = true;
    recordSignIn(store, 'github.com', ACCOUNT, [ACCOUNT.login]);
    expect(entry(store).limit.mode).toBe('chosen');
    expect(entry(store).confirmed).toBe(true);
    recordSignIn(store, 'github.com', { login: 'alex-m', id: 9 }, ['alex-m']);
    expect(entry(store).limit).toEqual({ mode: 'created', repos: [] });
    expect(entry(store).confirmed).toBe(false);
  });

  it('no record, not connected or unreadable: nothing asked', async () => {
    for (const store of [
      memoryAccessStore(),
      memoryAccessStore({ kind: 'unreadable', error: 'bad' }),
      (() => {
        const s = signedIn();
        const r = s.read();
        if (r.kind === 'ok') (r.access.hosts['github.com'] as HostAccess).connected = false;
        return s;
      })(),
    ]) {
      const p = answering('1', '1');
      const d = deps(store, p);
      expect(await askGitHubAccess(d, true)).toBe('none');
      expect(p.text).not.toHaveBeenCalled();
      expect(d.lines).toEqual([]);
    }
  });

  it('an old record with no owners list is refused by the owner check: not saved, not confirmed', async () => {
    const store = memoryAccessStore({
      kind: 'ok',
      access: {
        version: 1,
        hosts: {
          'github.com': {
            connected: true,
            account: ACCOUNT,
            limit: { mode: 'created', repos: [] },
            created: [],
            defaultOwner: 'sam-k',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const d = deps(store, answering('3', '1'));
    expect(await askGitHubAccess(d, true)).toBe('later');
    expect(entry(store).limit.mode).toBe('created');
    expect(entry(store).confirmed).toBeUndefined();
    expect(d.lines.at(-1)).toBe(
      'Connect your code … not saved: sam-k is not an account or organisation this sign-in can see. Choose it in Settings > Code hosting.',
    );
  });
});

describe('githubAfterSignIn: the connect command wiring', () => {
  it('stores the answers in the data folder record and tells a running runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-choice-'));
    const dataDir = join(dir, 'data');
    const secretsDir = join(dir, 'secrets');
    recordSignIn(fileAccessStore(dataDir), 'github.com', ACCOUNT, OWNERS);
    const lines: string[] = [];
    const r = await githubAfterSignIn(
      {
        dataDir,
        secretsDir,
        host: 'github.com',
        prompter: answering('3', '1'),
        out: (l) => lines.push(l),
        interactive: true,
        listRepos: async () => [],
      },
      true,
    );
    expect(r).toBe('answered');
    const h = entry(fileAccessStore(dataDir));
    expect(h.limit.mode).toBe('all');
    expect(h.defaultOwner).toBe('sam-k');
    expect(h.confirmed).toBe(true);
    expect(existsSync(recheckFile(secretsDir))).toBe(true);
  });

  it('no keyboard: the record file is unchanged and no recheck is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-choice-'));
    const dataDir = join(dir, 'data');
    const secretsDir = join(dir, 'secrets');
    recordSignIn(fileAccessStore(dataDir), 'github.com', ACCOUNT, OWNERS);
    const before = entry(fileAccessStore(dataDir));
    const lines: string[] = [];
    const prompter = answering('3', '1');
    const r = await githubAfterSignIn(
      {
        dataDir,
        secretsDir,
        host: 'github.com',
        prompter,
        out: (l) => lines.push(l),
        interactive: false,
        listRepos: async () => [],
      },
      true,
    );
    expect(r).toBe('later');
    expect(prompter.text).not.toHaveBeenCalled();
    expect(entry(fileAccessStore(dataDir))).toEqual(before);
    expect(existsSync(recheckFile(secretsDir))).toBe(false);
    expect(lines).toEqual([LATER]);
  });
});
