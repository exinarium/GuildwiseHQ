import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  brokenCloneError,
  brokenRepos,
  originFromConfigFile,
  scanAllRepos,
  scanRepos,
  withRemote,
} from '../src/git/repo-scan.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

/** A clone whose `.git/commondir` is an empty read-only file, as the sandbox leaves it. */
function brokenClone(origin = 'https://user:secret@example.com/acme/demo.git'): {
  root: string;
  clone: string;
} {
  const root = tmp('aom-broken-');
  const clone = join(root, 'demo');
  mkdirSync(clone, { recursive: true });
  sh(clone, 'git', ['init', '-b', 'main']);
  sh(clone, 'git', ['remote', 'add', 'origin', origin]);
  writeFileSync(join(clone, '.git', 'commondir'), '');
  chmodSync(join(clone, '.git', 'commondir'), 0o444);
  return { root, clone };
}

describe('scan of a broken clone', () => {
  it('reports the clone as broken with git’s error, never with its own path', async () => {
    const { root, clone } = brokenClone();
    const all = await scanAllRepos([root]);
    expect(all).toHaveLength(1);
    expect(all[0]?.broken).toContain('failed to read .git/commondir');
    expect(all[0]?.broken).not.toContain(clone);
    expect(all[0]?.headBranch).toBeNull();
    expect(withRemote(all)).toEqual([]);
    expect(await scanRepos([root])).toEqual([]);
    const reported = brokenRepos(all);
    expect(reported).toHaveLength(1);
    expect(reported[0]?.remoteUrlNormalized).toBe('example.com/acme/demo');
    expect(reported[0]?.localPath).toBe(clone);
    expect(JSON.stringify(reported)).not.toContain('secret');
  });

  it('leaves healthy clones unchanged, with and without an origin', async () => {
    const t = makeRepo();
    const bare = join(t.scanRoot, 'noorigin');
    mkdirSync(bare, { recursive: true });
    sh(bare, 'git', ['init', '-b', 'main']);
    const all = await scanAllRepos([t.scanRoot]);
    expect(all.map((r) => r.broken)).toEqual([null, null]);
    expect(withRemote(all).map((r) => r.localPath)).toEqual([t.clone]);
    expect(brokenRepos(all)).toEqual([]);
  });

  it('is healthy again once the placeholder is gone', async () => {
    const { root, clone } = brokenClone();
    rmSync(join(clone, '.git', 'commondir'), { force: true });
    const all = await scanAllRepos([root]);
    expect(all[0]?.broken).toBeNull();
    expect(all[0]?.remoteUrl).toContain('example.com/acme/demo');
  });
});

describe('brokenCloneError', () => {
  it('drops fatal:, the clone path and the home folder, redacts userinfo, keeps the first line', () => {
    const raw =
      'fatal: failed to read /home/me/src/demo/.git/commondir: No such file or directory\nsecond line';
    expect(brokenCloneError(raw, '/home/me/src/demo', 128, '/home/me')).toBe(
      'failed to read .git/commondir: No such file or directory',
    );
    expect(brokenCloneError('error: cannot open /home/me/x', '/elsewhere', 1, '/home/me')).toBe(
      'cannot open ~/x',
    );
    expect(
      brokenCloneError('fatal: unable to access https://u:p@h.example/x', '/c', 128, '/h'),
    ).not.toContain('u:p');
  });

  it('cuts to 300 characters and names the exit code when git said nothing', () => {
    expect(brokenCloneError('x'.repeat(900), '/c', 1, '/h')).toHaveLength(300);
    expect(brokenCloneError('\n \n', '/c', 128, '/h')).toBe('git exited with code 128');
  });
});

describe('originFromConfigFile', () => {
  it('reads the url of origin only, quoted or not, and null when unreadable', async () => {
    const dir = tmp('aom-cfg-');
    const file = join(dir, 'config');
    writeFileSync(
      file,
      '[core]\n\turl = nope\n[remote "upstream"]\n\turl = https://a/up.git\n[remote "origin"]\n\tURL = "https://h/o.git"\n',
    );
    expect(await originFromConfigFile(file)).toBe('https://h/o.git');
    expect(await originFromConfigFile(join(dir, 'missing'))).toBeNull();
    writeFileSync(file, '[remote "origin"]\n\tfetch = x\n');
    expect(await originFromConfigFile(file)).toBeNull();
  });
});
