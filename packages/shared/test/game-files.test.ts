import { describe, expect, it } from 'vitest';
import {
  compareGameFiles,
  compareToken,
  comparisonView,
  GameFilesCompareSchema,
  type LineFile,
  linePathsFor,
  linePrefixOf,
  nextManifest,
} from '../src/uploads/game-files.ts';

const h = (c: string) => c.repeat(64);
const lf = (path: string, c: string, size = 10): LineFile => ({ path, sha256: h(c), size });
const sf = (path: string, c: string, size = 10) => ({ path, group: 'script' as const, size, sha256: h(c) });

const first: LineFile[] = [
  lf('game/farm/index.html', 'a'),
  lf('game/farm/game.js', 'b'),
  lf('game/farm/sound.mp3', 'c'),
];

describe('linePrefixOf', () => {
  it('is the one top folder every file shares, or empty', () => {
    expect(linePrefixOf(first)).toBe('farm');
    expect(linePrefixOf([lf('game/index.html', 'a'), lf('game/pics/a.png', 'b')])).toBe('');
    expect(linePrefixOf([lf('game/a/x.png', 'a'), lf('game/b/y.png', 'b')])).toBe('');
    expect(linePrefixOf([])).toBe('');
  });
});

describe('linePathsFor', () => {
  it('replace drops the upload top folder and puts the line top folder in front', () => {
    const got = linePathsFor('replace', { root: 'farm-v2', files: [sf('farm-v2/index.html', 'a')] }, 'farm');
    expect(got).toEqual([
      { path: 'game/farm/index.html', from: 'farm-v2/index.html', sha256: h('a'), size: 10 },
    ]);
  });
  it('replace with no line top folder and no upload top folder keeps the path under game/', () => {
    const got = linePathsFor('replace', { root: null, files: [sf('index.html', 'a')] }, '');
    expect(got[0]?.path).toBe('game/index.html');
  });
  it('add drops the upload top folder only when it is the line top folder', () => {
    expect(linePathsFor('add', { root: 'farm', files: [sf('farm/a.png', 'a')] }, 'farm')[0]?.path).toBe(
      'game/farm/a.png',
    );
    expect(linePathsFor('add', { root: 'pics', files: [sf('pics/a.png', 'a')] }, 'farm')[0]?.path).toBe(
      'game/farm/pics/a.png',
    );
  });
  it('a line made from one game of a several-games upload uses that game folder', () => {
    const manifest = [lf('game/games/cat/index.html', 'a'), lf('game/games/cat/c.js', 'b')];
    // every file shares "games", which is the line top folder
    expect(linePrefixOf(manifest)).toBe('games');
    const got = linePathsFor('replace', { root: 'games', files: [sf('games/cat/index.html', 'z')] }, 'games');
    expect(got[0]?.path).toBe('game/games/cat/index.html');
  });
});

describe('compareGameFiles', () => {
  it('replace: a changed, a new and a removed file', () => {
    const incoming = [
      { ...lf('game/farm/index.html', 'a'), from: 'index.html' },
      { ...lf('game/farm/game.js', 'd'), from: 'game.js' },
      { ...lf('game/farm/level2.png', 'e'), from: 'level2.png' },
    ];
    const c = compareGameFiles('replace', first, incoming);
    expect(c.put.map((f) => [f.path, f.change])).toEqual([
      ['game/farm/game.js', 'changed'],
      ['game/farm/level2.png', 'new'],
    ]);
    expect(c.remove).toEqual(['game/farm/sound.mp3']);
    expect(c.unchanged).toBe(1);
    expect(c.put[0]?.from).toBe('game.js');
  });

  it('add: two new files and one existing path give 2 new and 1 changed and never remove', () => {
    const incoming = [
      lf('game/farm/cow.png', 'e'),
      lf('game/farm/moo.mp3', 'f'),
      lf('game/farm/sound.mp3', 'g'),
    ];
    const c = compareGameFiles('add', first, incoming);
    expect(c.put.filter((f) => f.change === 'new')).toHaveLength(2);
    expect(c.put.filter((f) => f.change === 'changed').map((f) => f.path)).toEqual(['game/farm/sound.mp3']);
    expect(c.remove).toEqual([]);
    const view = comparisonView('add', 1, c, h('0'));
    expect(view.removed).toEqual([]);
    expect(view.nothing).toBe(false);
    expect(GameFilesCompareSchema.parse(view)).toEqual(view);
  });

  it('add with the same file again counts it as the same, not as changed', () => {
    const c = compareGameFiles('add', first, [lf('game/farm/sound.mp3', 'c')]);
    expect(c.put).toEqual([]);
    expect(c.unchanged).toBe(1);
  });

  it('the same files again: nothing new', () => {
    const c = compareGameFiles('replace', first, first);
    expect(comparisonView('replace', 1, c, h('0')).nothing).toBe(true);
    expect(c.unchanged).toBe(3);
  });

  it('paths are the same path whatever their case, and a changed file keeps the line spelling', () => {
    const c = compareGameFiles('replace', first, [
      lf('game/farm/INDEX.html', 'a'),
      lf('game/farm/Game.JS', 'z'),
      lf('game/farm/sound.mp3', 'c'),
    ]);
    expect(c.remove).toEqual([]);
    expect(c.put).toEqual([{ ...lf('game/farm/game.js', 'z'), change: 'changed' }]);
  });

  it('shows paths without game/ and lists removed files only for replace', () => {
    const c = compareGameFiles('replace', first, [lf('game/farm/index.html', 'a')]);
    const v = comparisonView('replace', 2, c, h('1'));
    expect(v.removed).toEqual([{ path: 'farm/game.js' }, { path: 'farm/sound.mp3' }]);
    expect(v.baseVersion).toBe(2);
  });
});

describe('nextManifest', () => {
  it('drops the removed files and puts the new and changed ones', () => {
    const next = nextManifest(
      first,
      [lf('game/farm/game.js', 'd'), lf('game/farm/level2.png', 'e')],
      ['game/farm/sound.mp3'],
    );
    expect(next).toEqual([
      lf('game/farm/game.js', 'd'),
      lf('game/farm/index.html', 'a'),
      lf('game/farm/level2.png', 'e'),
    ]);
  });
});

describe('compareToken', () => {
  const base = {
    uploadId: '00000000-0000-4000-8000-000000000001',
    uploadUpdatedAt: '2027-01-01T00:00:00.000Z',
    baseVersion: 1,
    kind: 'replace' as const,
    put: [lf('game/a.png', 'a'), lf('game/b.png', 'b')],
    remove: ['game/c.png'],
  };
  it('is stable whatever the order of the lists', () => {
    expect(compareToken(base)).toBe(compareToken({ ...base, put: [...base.put].reverse() }));
    expect(compareToken(base)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('changes when any input changes', () => {
    const t = compareToken(base);
    expect(compareToken({ ...base, uploadId: '00000000-0000-4000-8000-000000000002' })).not.toBe(t);
    expect(compareToken({ ...base, uploadUpdatedAt: '2027-01-02T00:00:00.000Z' })).not.toBe(t);
    expect(compareToken({ ...base, baseVersion: 2 })).not.toBe(t);
    expect(compareToken({ ...base, kind: 'add' })).not.toBe(t);
    expect(compareToken({ ...base, remove: [] })).not.toBe(t);
    expect(compareToken({ ...base, put: [lf('game/a.png', 'c'), lf('game/b.png', 'b')] })).not.toBe(t);
  });
});
