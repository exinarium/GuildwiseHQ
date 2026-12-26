import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONVERSATIONS_DIR,
  conversationDirOf,
  dropAgentConversations,
  openConversationDir,
  sealConversationDir,
  sweepConversationDirs,
  sweepTurnDirs,
} from '../src/ceo/conversation-dir.ts';
import { copySessionTranscript, findTranscriptAnywhere, transcriptFile } from '../src/sessions/registry.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const B = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
const T1 = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
const T2 = '019e3f6a-7b1c-7a2d-8c3e-0123456789c2';
const HOUR = 3_600_000;

function open(root: string, agent: string, thread: string, at: number) {
  const c = conversationDirOf(root, agent, thread)!;
  openConversationDir(c, new Date(at));
  return c;
}

describe('conversationDirOf / openConversationDir', () => {
  it('keys by agent and thread, and refuses unsafe ids', () => {
    const root = tmp('aom-conv-');
    expect(conversationDirOf(root, A, T1)?.dir).toBe(join(root, CONVERSATIONS_DIR, A, T1));
    expect(conversationDirOf(root, '../x', T1)).toBeUndefined();
    expect(conversationDirOf(root, A, 'a/b')).toBeUndefined();
    expect(conversationDirOf(root, A, '')).toBeUndefined();
  });

  it('makes the chain 0700, says new, then not fresh', () => {
    const root = tmp('aom-conv-');
    const c = conversationDirOf(root, A, T1)!;
    expect(openConversationDir(c, new Date())).toEqual({ fresh: true, why: 'new' });
    for (const p of [join(root, CONVERSATIONS_DIR), join(root, CONVERSATIONS_DIR, A), c.dir])
      expect(statSync(p).mode & 0o777).toBe(0o700);
    expect(openConversationDir(c, new Date())).toEqual({ fresh: false });
  });

  it('a symlink or a file on the chain is replaced (corrupt), never followed', () => {
    const root = tmp('aom-conv-');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'secret'), 'x');
    mkdirSync(join(root, CONVERSATIONS_DIR));
    symlinkSync(elsewhere, join(root, CONVERSATIONS_DIR, A));
    const c = conversationDirOf(root, A, T1)!;
    expect(openConversationDir(c, new Date())).toEqual({ fresh: true, why: 'corrupt' });
    expect(lstatSync(join(root, CONVERSATIONS_DIR, A)).isDirectory()).toBe(true);
    expect(readFileSync(join(elsewhere, 'secret'), 'utf8')).toBe('x');

    const d = conversationDirOf(root, A, T2)!;
    writeFileSync(d.dir, 'file');
    expect(openConversationDir(d, new Date()).why).toBe('corrupt');
    expect(lstatSync(d.dir).isDirectory()).toBe(true);

    symlinkSync(elsewhere, d.configDir);
    expect(openConversationDir(d, new Date()).why).toBe('corrupt');
    expect(existsSync(d.configDir)).toBe(false);
    expect(existsSync(join(elsewhere, 'secret'))).toBe(true);
  });
});

const modeOf = (p: string) => statSync(p).mode & 0o777;

describe('sealConversationDir', () => {
  it.skipIf(process.platform === 'win32')(
    'makes every folder 0700 and every file 0600; links inside are removed, their targets untouched',
    () => {
      const root = tmp('aom-conv-');
      const c = conversationDirOf(root, A, T1)!;
      openConversationDir(c, new Date());
      const f = transcriptFile(c.configDir, c.workDir, 'sess-1');
      mkdirSync(join(f, '..'), { recursive: true, mode: 0o755 });
      chmodSync(join(f, '..'), 0o755);
      writeFileSync(f, '{}\n', { mode: 0o644 });
      chmodSync(f, 0o644);
      mkdirSync(join(c.workDir, 'sub'), { recursive: true });
      chmodSync(join(c.workDir, 'sub'), 0o755);
      writeFileSync(join(c.workDir, 'sub', 'note.txt'), 'x');
      chmodSync(join(c.workDir, 'sub', 'note.txt'), 0o664);
      const outside = join(root, 'outside.txt');
      writeFileSync(outside, 'keep');
      chmodSync(outside, 0o644);
      symlinkSync(outside, join(c.configDir, 'link'));

      expect(sealConversationDir(c.dir)).toBe(true);
      for (const d of [c.dir, c.configDir, join(f, '..'), c.workDir, join(c.workDir, 'sub')])
        expect(modeOf(d)).toBe(0o700);
      expect(modeOf(f)).toBe(0o600);
      expect(modeOf(join(c.workDir, 'sub', 'note.txt'))).toBe(0o600);
      expect(existsSync(join(c.configDir, 'link'))).toBe(false);
      expect(() => lstatSync(join(c.configDir, 'link'))).toThrow();
      expect(modeOf(outside)).toBe(0o644);
      expect(readFileSync(outside, 'utf8')).toBe('keep');
    },
  );

  it.skipIf(process.platform === 'win32')('openConversationDir tightens a dir kept with loose modes', () => {
    const root = tmp('aom-conv-');
    const c = conversationDirOf(root, A, T1)!;
    openConversationDir(c, new Date());
    const f = transcriptFile(c.configDir, c.workDir, 'sess-1');
    mkdirSync(join(f, '..'), { recursive: true });
    chmodSync(join(f, '..'), 0o755);
    writeFileSync(f, '{}\n');
    chmodSync(f, 0o644);
    expect(openConversationDir(c, new Date())).toEqual({ fresh: false });
    expect(modeOf(join(f, '..'))).toBe(0o700);
    expect(modeOf(f)).toBe(0o600);
  });

  it('a missing dir returns without throwing', () => {
    const root = tmp('aom-conv-');
    expect(() => sealConversationDir(join(root, 'nope'))).not.toThrow();
    expect(sealConversationDir(join(root, 'nope'))).toBe(true);
  });
});

describe('dropping and sweeping kept conversations', () => {
  it('dropAgentConversations keeps the named thread and in-use dirs, and only touches its agent', () => {
    const root = tmp('aom-conv-');
    const now = Date.now();
    const a1 = open(root, A, T1, now);
    const a2 = open(root, A, T2, now);
    const b1 = open(root, B, T1, now);
    expect(dropAgentConversations(root, A, T2, () => false)).toBe(1);
    expect(existsSync(a1.dir)).toBe(false);
    expect(existsSync(a2.dir)).toBe(true);
    expect(existsSync(b1.dir)).toBe(true);
    expect(dropAgentConversations(root, A, undefined, (d) => d === a2.dir)).toBe(0);
    expect(existsSync(a2.dir)).toBe(true);
    expect(dropAgentConversations(root, A, undefined, () => false)).toBe(1);
    expect(existsSync(a2.dir)).toBe(false);
  });

  it('the sweep removes idle dirs, all but the newest per agent, and junk; in-use dirs stay', () => {
    const root = tmp('aom-conv-');
    const now = Date.now();
    const old = open(root, A, T1, now - 2 * HOUR);
    const newest = open(root, A, T2, now - HOUR);
    const idle = open(root, B, T1, now - 25 * HOUR);
    const busy = open(root, B, T2, now - 30 * HOUR);
    const base = join(root, CONVERSATIONS_DIR);
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'keep'), 'x');
    symlinkSync(elsewhere, join(base, A, '019e3f6a-7b1c-7a2d-8c3e-0123456789c3'));
    writeFileSync(join(base, 'stray-file'), 'x');
    mkdirSync(join(base, A, 'bad name'));

    const n = sweepConversationDirs(root, { now, inUse: (d) => d === busy.dir });
    expect(existsSync(old.dir)).toBe(false);
    expect(existsSync(newest.dir)).toBe(true);
    expect(existsSync(idle.dir)).toBe(false);
    expect(existsSync(busy.dir)).toBe(true);
    expect(existsSync(join(base, 'stray-file'))).toBe(false);
    expect(existsSync(join(base, A, 'bad name'))).toBe(false);
    expect(existsSync(join(base, A, '019e3f6a-7b1c-7a2d-8c3e-0123456789c3'))).toBe(false);
    expect(readFileSync(join(elsewhere, 'keep'), 'utf8')).toBe('x');
    // old, idle, the stray file, the bad name and the symlink
    expect(n).toBe(5);
  });

  it('the sweep drops an empty agent folder and tolerates a missing base', () => {
    const root = tmp('aom-conv-');
    expect(sweepConversationDirs(root, { now: Date.now(), inUse: () => false })).toBe(0);
    const c = open(root, A, T1, Date.now());
    utimesSync(c.dir, new Date(0), new Date(0));
    expect(sweepConversationDirs(root, { now: Date.now(), inUse: () => false })).toBe(1);
    expect(existsSync(join(root, CONVERSATIONS_DIR, A))).toBe(false);
  });

  it('sweepTurnDirs removes per-turn leftovers except in-use ones', () => {
    const root = tmp('aom-conv-');
    mkdirSync(join(root, 'ceo-turns', 'x'), { recursive: true });
    mkdirSync(join(root, 'ceo-turns', 'y'), { recursive: true });
    expect(sweepTurnDirs(root, (d) => d.endsWith('/y'))).toBe(1);
    expect(existsSync(join(root, 'ceo-turns', 'x'))).toBe(false);
    expect(existsSync(join(root, 'ceo-turns', 'y'))).toBe(true);
    expect(sweepTurnDirs(join(root, 'none'), () => false)).toBe(0);
  });
});

describe('transcript lookup never follows a symlink', () => {
  it('a symlinked transcript or project folder counts as missing and is never copied', () => {
    const root = tmp('aom-conv-');
    const secret = join(root, 'secret.jsonl');
    writeFileSync(secret, 'TOKEN');
    const configDir = join(root, 'config');
    const work = join(root, 'work');
    const dest = transcriptFile(configDir, work, 'sid');
    mkdirSync(join(configDir, 'projects', 'other'), { recursive: true });
    symlinkSync(secret, join(configDir, 'projects', 'other', 'sid.jsonl'));
    expect(findTranscriptAnywhere(configDir, 'sid')).toBeUndefined();
    expect(copySessionTranscript(configDir, 'sid', work)).toBe('missing');
    // the destination itself a symlink: not "present"
    mkdirSync(join(dest, '..'), { recursive: true });
    symlinkSync(secret, dest);
    expect(copySessionTranscript(configDir, 'sid', work)).toBe('missing');

    const linked = join(root, 'linked');
    mkdirSync(linked);
    writeFileSync(join(linked, 'sid2.jsonl'), 'x');
    symlinkSync(linked, join(configDir, 'projects', 'link'));
    expect(findTranscriptAnywhere(configDir, 'sid2')).toBeUndefined();
  });

  it('a real transcript in another project folder is copied, a symlinked destination replaced', () => {
    const root = tmp('aom-conv-');
    const configDir = join(root, 'config');
    const work = join(root, 'work');
    mkdirSync(join(configDir, 'projects', 'other'), { recursive: true });
    writeFileSync(join(configDir, 'projects', 'other', 'sid.jsonl'), 'real');
    const dest = transcriptFile(configDir, work, 'sid');
    mkdirSync(join(dest, '..'), { recursive: true });
    const target = join(root, 'target');
    writeFileSync(target, 'untouched');
    symlinkSync(target, dest);
    expect(copySessionTranscript(configDir, 'sid', work)).toBe('copied');
    expect(lstatSync(dest).isFile()).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('real');
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(copySessionTranscript(configDir, 'sid', work)).toBe('present');
  });
});
