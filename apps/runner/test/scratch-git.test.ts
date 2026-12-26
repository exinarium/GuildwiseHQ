import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyScratchGit, cleanScratchGit, scratchGitStepKey } from '../src/sandbox/scratch-git.ts';

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'scratch-git-'));
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

const git = () => join(scratch, '.git');

function stubLayout(): void {
  for (const d of ['branches', 'info', 'modules', 'remotes', 'worktrees', 'glab-cli', 'NOTES_MERGE_WORKTREE'])
    mkdirSync(join(git(), d), { recursive: true });
  writeFileSync(join(git(), 'config.worktree'), '');
  writeFileSync(join(git(), 'commondir'), '.\n');
  writeFileSync(join(git(), 'info', 'exclude'), '# claude-code scrub-mode stubs\n');
}

describe('classifyScratchGit', () => {
  it('no .git: none', () => {
    expect(classifyScratchGit(scratch)).toEqual({ kind: 'none' });
  });

  it('the host stub layout is stub only, also with an unknown empty file', () => {
    stubLayout();
    expect(classifyScratchGit(scratch)).toEqual({ kind: 'stub' });
    writeFileSync(join(git(), 'some-future-stub'), '');
    expect(classifyScratchGit(scratch)).toEqual({ kind: 'stub' });
  });

  it.each([
    ['a non-empty HEAD', () => writeFileSync(join(git(), 'HEAD'), 'ref: refs/heads/main\n')],
    ['commondir with other content', () => writeFileSync(join(git(), 'commondir'), '../x')],
    [
      'info/exclude without the header',
      () => writeFileSync(join(git(), 'info', 'exclude'), 'node_modules\n'),
    ],
    [
      'info/exclude that only mentions the header later',
      () => writeFileSync(join(git(), 'info', 'exclude'), 'node_modules\n# claude-code scrub-mode stubs\n'),
    ],
    ['a symlink', () => symlinkSync('/etc', join(git(), 'link'))],
    [
      'an objects folder holding a file',
      () => {
        mkdirSync(join(git(), 'objects'));
        writeFileSync(join(git(), 'objects', 'pack'), 'x');
      },
    ],
  ])('real content: %s', (_n, change) => {
    stubLayout();
    change();
    expect(classifyScratchGit(scratch).kind).toBe('real');
  });

  it('a .git that is a file is real content', () => {
    writeFileSync(git(), 'gitdir: /somewhere');
    expect(classifyScratchGit(scratch).kind).toBe('real');
  });
});

describe('cleanScratchGit', () => {
  const mk = (over: Partial<Parameters<typeof cleanScratchGit>[0]> = {}) => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const onRealContent = vi.fn();
    const onGone = vi.fn();
    return {
      log,
      onRealContent,
      onGone,
      deps: {
        agentId: 'a1',
        shiftId: 's1',
        scratch,
        keepScratchGit: false,
        otherShiftOfAgent: () => false,
        held: () => false,
        log,
        onRealContent,
        onGone,
        ...over,
      },
    };
  };

  it('nothing held: removes the stub and reports it gone', () => {
    stubLayout();
    const { deps, onGone } = mk();
    cleanScratchGit(deps);
    expect(existsSync(git())).toBe(false);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith('a1', git());
  });

  it('without .git it reports the .git gone', () => {
    const { deps, onGone } = mk();
    cleanScratchGit(deps);
    expect(onGone).toHaveBeenCalledWith('a1', git());
  });

  it('a live chat or delegate of the agent holds its folder: the stub and the folder are left alone', () => {
    stubLayout();
    writeFileSync(join(scratch, 'notes.txt'), 'chat');
    const { deps, log, onGone, onRealContent } = mk({ held: () => true });
    cleanScratchGit(deps);
    expect(existsSync(join(git(), 'commondir'))).toBe(true);
    expect(readFileSync(join(scratch, 'notes.txt'), 'utf8')).toBe('chat');
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toContain('a chat or delegate of the agent uses its folder');
    expect(onGone).not.toHaveBeenCalled();
    expect(onRealContent).not.toHaveBeenCalled();
  });

  it('an unknown held state (a throw) keeps the .git', () => {
    stubLayout();
    const { deps, log, onGone } = mk({
      held: () => {
        throw new Error('unknown');
      },
    });
    expect(() => cleanScratchGit(deps)).not.toThrow();
    expect(existsSync(git())).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('keepScratchGit keeps the stub without asking anything else', () => {
    stubLayout();
    const otherShiftOfAgent = vi.fn(() => false);
    const held = vi.fn(() => false);
    const { deps, log, onGone, onRealContent } = mk({ keepScratchGit: true, otherShiftOfAgent, held });
    cleanScratchGit(deps);
    expect(existsSync(git())).toBe(true);
    expect(otherShiftOfAgent).not.toHaveBeenCalled();
    expect(held).not.toHaveBeenCalled();
    expect(onGone).not.toHaveBeenCalled();
    expect(onRealContent).not.toHaveBeenCalled();
    expect(log.info.mock.calls[0]?.[0]).toContain('the caller keeps it');
  });

  it('keepScratchGit also keeps real content (nothing is reported)', () => {
    stubLayout();
    writeFileSync(join(git(), 'config'), 'x');
    const { deps, onRealContent, onGone } = mk({ keepScratchGit: true });
    cleanScratchGit(deps);
    expect(readFileSync(join(git(), 'config'), 'utf8')).toBe('x');
    expect(onRealContent).not.toHaveBeenCalled();
    expect(onGone).not.toHaveBeenCalled();
  });

  it('another shift of the agent: held is not asked and the .git is not reported gone', () => {
    stubLayout();
    const held = vi.fn(() => false);
    const { deps, onGone } = mk({ otherShiftOfAgent: () => true, held });
    cleanScratchGit(deps);
    expect(held).not.toHaveBeenCalled();
    expect(onGone).not.toHaveBeenCalled();
  });

  it('real content is not reported gone', () => {
    stubLayout();
    writeFileSync(join(git(), 'HEAD'), 'ref: refs/heads/main\n');
    const { deps, onGone, onRealContent } = mk();
    cleanScratchGit(deps);
    expect(onRealContent).toHaveBeenCalledTimes(1);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('scratchGitStepKey is the key the step is raised and cleared with', () => {
    expect(scratchGitStepKey('a1', '/x/scratch/.git')).toBe('scratch.git:a1:/x/scratch/.git');
  });

  it('removes a stub, logs agent, shift and path, leaves other scratch content', () => {
    stubLayout();
    writeFileSync(join(scratch, '.env'), '');
    writeFileSync(join(scratch, 'notes.txt'), 'keep');
    const { deps, log } = mk();
    cleanScratchGit(deps);
    expect(existsSync(git())).toBe(false);
    expect(existsSync(join(scratch, '.env'))).toBe(true);
    expect(readFileSync(join(scratch, 'notes.txt'), 'utf8')).toBe('keep');
    const line = log.info.mock.calls[0]?.[0] as string;
    expect(line).toContain('a1');
    expect(line).toContain('s1');
    expect(line).toContain(git());
  });

  it('does nothing and logs nothing without .git', () => {
    const { deps, log, onRealContent } = mk();
    cleanScratchGit(deps);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(onRealContent).not.toHaveBeenCalled();
  });

  it('leaves the stub while another shift of the agent runs, and logs the skip', () => {
    stubLayout();
    const { deps, log } = mk({ otherShiftOfAgent: () => true });
    cleanScratchGit(deps);
    expect(existsSync(git())).toBe(true);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('keeps real content untouched and reports paths and sizes only', () => {
    stubLayout();
    writeFileSync(join(git(), 'config'), 'secret-token');
    const { deps, onRealContent } = mk();
    cleanScratchGit(deps);
    expect(readFileSync(join(git(), 'config'), 'utf8')).toBe('secret-token');
    expect(onRealContent).toHaveBeenCalledWith('a1', git(), [{ path: 'config', size: 12 }]);
  });

  it.skipIf(process.getuid?.() === 0)('a removal that fails is logged and does not throw', () => {
    stubLayout();
    chmodSync(scratch, 0o500); // the folder cannot be changed: rm fails with a permission error
    try {
      const { deps, log } = mk();
      expect(() => cleanScratchGit(deps)).not.toThrow();
      expect(existsSync(git())).toBe(true);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.info).not.toHaveBeenCalled();
    } finally {
      chmodSync(scratch, 0o700);
    }
  });

  it('an error is logged and does not throw', () => {
    stubLayout();
    const { deps, log } = mk({
      otherShiftOfAgent: () => {
        throw new Error('boom');
      },
    });
    expect(() => cleanScratchGit(deps)).not.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
