import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signOffFor } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { addSignOff, signOffDecision, signOffLine, signOffRange, sealBranch } from '../src/git/sign-off.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

const ID = { name: 'Bot Name', email: 'bot@example.test' };
const LINE = 'Signed-off-by: Bot Name <bot@example.test>';

describe('addSignOff', () => {
  it('adds the trailer after a subject', () => {
    expect(addSignOff('Fix it', ID)).toBe(`Fix it\n\n${LINE}\n`);
  });
  it('adds the trailer after a body', () => {
    expect(addSignOff('Fix it\n\nWhy.\n', ID)).toBe(`Fix it\n\nWhy.\n\n${LINE}\n`);
  });
  it('joins an existing trailer block', () => {
    expect(addSignOff('Fix it\n\nCo-authored-by: A <a@x.test>\n', ID)).toBe(
      `Fix it\n\nCo-authored-by: A <a@x.test>\n${LINE}\n`,
    );
  });
  it('does not add it twice', () => {
    const once = addSignOff('Fix it', ID);
    expect(addSignOff(once, ID)).toBe(once);
    expect(addSignOff(`Fix it\n\n${LINE}   \n`, ID)).toBe(`Fix it\n\n${LINE}   \n`);
  });
  it('adds ours next to a different Signed-off-by', () => {
    expect(addSignOff('Fix it\n\nSigned-off-by: Other <o@x.test>\n', ID)).toBe(
      `Fix it\n\nSigned-off-by: Other <o@x.test>\n${LINE}\n`,
    );
  });
  it('matches the line the identity gives', () => {
    expect(signOffLine(ID)).toBe(LINE);
  });
});

describe('signOffDecision', () => {
  it('on wins over everything', async () => {
    expect((await signOffDecision(true, async () => ({ required: false }))).required).toBe(true);
    expect((await signOffDecision(true)).required).toBe(true);
  });
  it('off keeps today: nothing without a legacy rule', async () => {
    expect(await signOffDecision(false)).toEqual({ required: false });
  });
  it('off keeps today: the legacy rule decides', async () => {
    expect(await signOffDecision(false, async () => ({ required: true, reason: 'x' }))).toEqual({
      required: true,
      reason: 'x',
    });
    expect((await signOffDecision(false, async () => ({ required: false }))).required).toBe(false);
  });
});

describe('signOffFor (effective value from the plan)', () => {
  const plan = { repos: [], signOff: ['github.com/o/a'] };
  it('matches the URL case-insensitively and is false otherwise', () => {
    expect(signOffFor(plan, 'GitHub.com/o/A')).toBe(true);
    expect(signOffFor(plan, 'github.com/o/b')).toBe(false);
    expect(signOffFor(null, 'github.com/o/a')).toBe(false);
    expect(signOffFor({ repos: [] }, 'github.com/o/a')).toBe(false);
    expect(signOffFor(plan, undefined)).toBe(false);
  });
});

const log = (dir: string, range: string): string[] =>
  sh(dir, 'git', ['log', '--format=%H%x1f%an <%ae>%x1f%ad%x1f%B%x1e', '--date=raw', range])
    .split('\x1e')
    .map((s) => s.trim())
    .filter(Boolean);

const commitFile = (dir: string, name: string, msg: string, extra: string[] = []): void => {
  writeFileSync(join(dir, name), `${name}\n`);
  sh(dir, 'git', ['add', name]);
  sh(dir, 'git', ['commit', '-q', ...extra, '-m', msg]);
};

describe('signOffRange and sealBranch', () => {
  function setup() {
    const r = makeRepo();
    sh(r.clone, 'git', ['checkout', '-q', '-b', 'card']);
    return r;
  }

  it('signs plain, --no-verify and commit-tree commits and merges once, keeping trees, authors and dates', async () => {
    const { clone } = setup();
    commitFile(clone, 'a.txt', 'plain');
    commitFile(clone, 'b.txt', 'no verify', ['--no-verify']);
    const tree = sh(clone, 'git', ['rev-parse', 'HEAD^{tree}']);
    const head = sh(clone, 'git', ['rev-parse', 'HEAD']);
    const viaTree = sh(clone, 'git', ['commit-tree', tree, '-p', head, '-m', 'by commit-tree']);
    sh(clone, 'git', ['update-ref', 'refs/heads/card', viaTree]);
    sh(clone, 'git', ['reset', '-q', '--keep', 'HEAD']);
    sh(clone, 'git', ['checkout', '-q', '-b', 'side', 'main']);
    commitFile(clone, 's.txt', 'side');
    sh(clone, 'git', ['checkout', '-q', 'card']);
    sh(clone, 'git', ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
    const before = sh(clone, 'git', ['rev-parse', 'HEAD^{tree}']);
    const authors = sh(clone, 'git', ['log', '--format=%ae %ad', '--date=raw', 'main..card']).split('\n').sort();

    const r = await sealBranch(clone, { branch: 'card', base: 'main', id: ID });
    expect(r.rewritten).toBe(5);

    expect(sh(clone, 'git', ['rev-parse', 'HEAD^{tree}'])).toBe(before);
    expect(sh(clone, 'git', ['status', '--porcelain'])).toBe('');
    expect(sh(clone, 'git', ['log', '--format=%ae %ad', '--date=raw', 'main..card']).split('\n').sort()).toEqual(
      authors,
    );
    for (const c of log(clone, 'main..card')) {
      const body = c.split('\x1f')[3] ?? '';
      expect(body.split('\n').filter((l) => l === LINE)).toHaveLength(1);
    }
    // a merge stays a merge
    expect(sh(clone, 'git', ['rev-list', '--merges', '--count', 'main..card'])).toBe('1');
    // never twice
    expect((await sealBranch(clone, { branch: 'card', base: 'main', id: ID })).rewritten).toBe(0);
  });

  it('never rewrites what is on origin', async () => {
    const { clone } = setup();
    commitFile(clone, 'a.txt', 'pushed');
    sh(clone, 'git', ['push', '-q', 'origin', 'card']);
    const pushed = sh(clone, 'git', ['rev-parse', 'HEAD']);
    commitFile(clone, 'b.txt', 'new');
    const r = await sealBranch(clone, { branch: 'card', base: 'main', id: ID });
    expect(r.rewritten).toBe(1);
    expect(sh(clone, 'git', ['rev-parse', 'HEAD~1'])).toBe(pushed);
    expect(sh(clone, 'git', ['log', '-1', '--format=%B', pushed])).not.toContain('Signed-off-by');
  });

  it('leaves the branch alone when everything is signed or a merge is in progress', async () => {
    const { clone } = setup();
    commitFile(clone, 'a.txt', addSignOff('signed', ID));
    const tip = sh(clone, 'git', ['rev-parse', 'HEAD']);
    expect(await sealBranch(clone, { branch: 'card', base: 'main', id: ID })).toEqual({ rewritten: 0 });
    expect(sh(clone, 'git', ['rev-parse', 'HEAD'])).toBe(tip);
    writeFileSync(join(clone, '.git', 'MERGE_HEAD'), `${tip}\n`);
    commitFile; // (a merge in progress is skipped, whatever the branch holds)
    expect((await sealBranch(clone, { branch: 'card', base: 'main', id: ID })).skipped).toBe('in_progress');
  });

  it('signOffRange moves no ref and returns the tip when nothing lacks the line', async () => {
    const { clone } = setup();
    commitFile(clone, 'a.txt', 'one');
    const tip = sh(clone, 'git', ['rev-parse', 'HEAD']);
    const r = await signOffRange(clone, { tip, exclude: ['main'], id: ID });
    expect(r.rewritten).toBe(1);
    expect(sh(clone, 'git', ['rev-parse', 'refs/heads/card'])).toBe(tip);
    const again = await signOffRange(clone, { tip: r.tip, exclude: ['main'], id: ID });
    expect(again).toEqual({ tip: r.tip, rewritten: 0 });
    execFileSync('git', ['--version']);
  });
});
