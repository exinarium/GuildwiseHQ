import { describe, expect, it } from 'vitest';
import {
  GAME_UPLOAD_LIMITS,
  type GamePartScan,
  type GameScannedFile,
  gameRefBudget,
  keepGameScanWithin,
  summarizeGameScans,
} from '../src/uploads/index.ts';
import { readGameUpload, scanGamePart } from '../src/uploads/read.ts';
import {
  joinRef,
  MAX_KEPT_URL,
  REF_MAX_BYTES,
  REF_MAX_DEPTH,
  resolveRef,
  scanHtml,
  splitRef,
  storedRef,
} from '../src/uploads/refs.ts';
import { PNG } from './helpers/game-fixtures.ts';
import { makeZip } from './helpers/zip.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const MB = 1024 * 1024;

describe('references as a file keeps them', () => {
  it('uses the same limits as the upload', () => {
    expect(REF_MAX_BYTES).toBe(GAME_UPLOAD_LIMITS.maxPathBytes);
    expect(REF_MAX_DEPTH).toBe(GAME_UPLOAD_LIMITS.maxDepth);
  });

  it('keeps a reference without the folder of its file, with the same answer in every folder', () => {
    const raws = [
      'x.png',
      './x.png',
      '../x.png',
      '../../x.png',
      'y/../x.png',
      'y/../../x.png',
      '/x.png',
      '/../x.png',
      'y/..',
      '..',
      '../..',
      'a/b/../../..',
      './/x//y.png',
      'a/..',
      '/',
      '.',
    ];
    const dirs = [[], ['a'], ['a', 'b'], ['a', 'b', 'c'], ['aa', 'bb', 'cc']];
    for (const raw of raws) {
      const kept = storedRef(raw);
      expect([raw, splitRef(kept)]).toEqual([raw, splitRef(raw)]);
      for (const dir of dirs)
        expect([raw, dir, joinRef(dir.join('/'), dir.length, splitRef(kept))]).toEqual([
          raw,
          dir,
          resolveRef(dir, raw),
        ]);
    }
    expect(storedRef('./img/../a.png')).toBe('a.png');
    expect(storedRef('x/../../a.png')).toBe('../a.png');
    expect(storedRef('.')).toBe('.');
  });

  it('cuts a name longer than any kept path, so it still cannot be found', () => {
    const long = storedRef(`img/${'a'.repeat(1000)}.png`);
    expect(long.endsWith('…')).toBe(true);
    expect([...long]).toHaveLength(REF_MAX_BYTES + 1);
    expect(new TextEncoder().encode(long).byteLength).toBeGreaterThan(REF_MAX_BYTES);
    const wide = storedRef('é'.repeat(200));
    expect(wide.endsWith('…')).toBe(true);
    expect(storedRef(`${'../'.repeat(500)}a.png`)).toBe(`${'../'.repeat(REF_MAX_DEPTH + 1)}a.png`);
    expect(joinRef('a/b', 2, splitRef(storedRef(`${'../'.repeat(500)}a.png`)))).toBeNull();
  });

  it('keeps internet addresses and library names no longer than the summary shows', () => {
    const url = `https://cdn.example.com/${'x'.repeat(1500)}.js`;
    const [x] = scanHtml(`<script src="${url}"></script>`).external;
    expect(x?.url).toBe(url.slice(0, MAX_KEPT_URL));
    expect(x?.host).toBe('cdn.example.com');
    expect(x?.library?.length).toBeLessThanOrEqual(MAX_KEPT_URL);
  });

  it('still finds and names references of a page deep in folders', async () => {
    const { summary } = await readGameUpload([
      {
        path: 'game/level/index.html',
        bytes: enc('<img src="img/a.png"><img src="../top.png"><img src=gone.png>'),
      },
      { path: 'game/level/img/a.png', bytes: PNG() },
    ]);
    expect(summary?.missing).toEqual([
      { path: 'game/top.png', from: 'game/level/index.html' },
      { path: 'game/level/gone.png', from: 'game/level/index.html' },
    ]);
  });
});

describe('what one upload keeps stays small', () => {
  const folder = 'f'.repeat(190);
  const page = Array.from({ length: 1000 }, (_, i) => `<img src=${i}>`).join('');

  it('keeps a small scan of 2000 pages of 1000 references each in a deep folder, and says not all were checked', async () => {
    const zip = makeZip(
      Array.from({ length: 2000 }, (_, i) => ({ name: `${folder}/p${i}.html`, data: page })),
    );
    expect(zip.byteLength).toBeLessThan(GAME_UPLOAD_LIMITS.maxFileBytes);
    const r = await scanGamePart({ path: 'game.zip', bytes: zip });
    if (!r.ok) throw new Error(r.reason);
    expect(r.scan.files).toHaveLength(2000);
    expect(r.scan.refsCut).toBe(true);
    const kept = r.scan.files.reduce((n, f) => n + f.refs.length, 0);
    expect(kept).toBe(GAME_UPLOAD_LIMITS.maxCheckedRefs);
    // the references hold no folder: `<img src=7>` is kept as `7`
    expect(r.scan.files[0]?.refs.slice(0, 3)).toEqual(['0', '1', '2']);
    expect(JSON.stringify(r.scan).length).toBeLessThan(2 * MB);
    const s = summarizeGameScans([r.scan]);
    if (!s.ok) throw new Error(s.reason);
    expect(s.summary.notices.some((n) => n.code === 'not_all_checked')).toBe(true);
  }, 60_000);

  it('keeps no more references over all parts of one upload than the budget', () => {
    const file = (path: string, refs: number, urls: number): GameScannedFile => ({
      path,
      group: 'page',
      size: 1,
      sha256: 'x',
      refs: Array.from({ length: refs }, (_, i) => `${i}.png`),
      looseRefs: [],
      external: Array.from({ length: urls }, (_, i) => ({
        url: `https://cdn.example.com/${i}.png`,
        host: 'cdn.example.com',
        kind: 'image' as const,
        library: null,
      })),
      saves: false,
    });
    const part = (files: GameScannedFile[]): GamePartScan => ({
      kind: 'file',
      files,
      leftOut: [],
      bytes: 1,
      expandedBytes: 1,
    });
    const limit = 100;
    const stored = [part([file('a.html', 60, 10)]), part([file('b.html', 30, 10)])];
    const budget = gameRefBudget(stored, { maxCheckedRefs: limit });
    expect(budget).toEqual({ refs: 10, urls: 80 });
    const next = keepGameScanWithin(part([file('c.html', 25, 5), file('d.html', 5, 5)]), budget);
    expect(next.files.map((f) => [f.refs.length, f.external.length])).toEqual([
      [10, 5],
      [0, 5],
    ]);
    expect(next.refsCut).toBe(true);
    expect(budget).toEqual({ refs: 0, urls: 70 });
    // the summary of the upload says not everything was checked
    const s = summarizeGameScans([...stored, next], { maxCheckedRefs: limit });
    expect(s.ok && s.summary.notices.some((n) => n.code === 'not_all_checked')).toBe(true);

    const fits = keepGameScanWithin(part([file('e.html', 5, 5)]), gameRefBudget(stored));
    expect(fits.refsCut).toBeUndefined();
    expect(fits.files[0]?.refs).toHaveLength(5);
  });

  it('keeps a single file within the budget too', async () => {
    const text = Array.from({ length: 3000 }, (_, i) => `<img src=${i}.png>`).join('');
    const r = await scanGamePart(
      { path: 'index.html', bytes: enc(text) },
      { limits: { maxCheckedRefs: 100 } },
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.scan.files[0]?.refs).toHaveLength(100);
    expect(r.scan.refsCut).toBe(true);
  });
});
