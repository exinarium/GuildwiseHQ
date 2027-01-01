import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkGameFile,
  checkGamePath,
  GAME_FILE_REFUSALS,
  GAME_PART_REFUSALS,
  GAME_REFUSALS,
  GAME_UPLOAD_ACCEPT,
  type GameRefusal,
  gameExtension,
  gameRefusalSentence,
  safeGameName,
} from '../src/uploads/index.ts';
import { readGameUpload, scanGamePart } from '../src/uploads/read.ts';
import { MAX_REFS_PER_FILE, scanCss, scanHtml, scanJs } from '../src/uploads/refs.ts';
import {
  DISK_MARKER,
  EXAMPLE_GAME,
  EXAMPLE_HTML,
  gameZip,
  isPartRefusal,
  SMALL_LIMIT_THREATS,
  THREATS,
} from './helpers/game-fixtures.ts';
import { makeZip } from './helpers/zip.ts';

const ALL_CODES: GameRefusal[] = [...GAME_PART_REFUSALS, ...GAME_FILE_REFUSALS];

describe('game upload refusals', () => {
  it('has one distinct sentence for every code', () => {
    const sentences = ALL_CODES.map((c) => gameRefusalSentence(c, { path: 'x/y.abc', ext: 'abc' }));
    expect(sentences.every((s) => s.length > 10)).toBe(true);
    expect(new Set(sentences).size).toBe(sentences.length);
    expect(Object.keys(GAME_REFUSALS).sort()).toEqual([...ALL_CODES].sort());
  });

  it('has an example file for every code', () => {
    const covered = new Set([...THREATS, ...SMALL_LIMIT_THREATS].map((t) => t.code));
    expect(ALL_CODES.filter((c) => !covered.has(c))).toEqual([]);
  });

  it.each(THREATS.map((t) => [t.code, t] as const))('refuses %s with its own sentence', async (code, t) => {
    const { summary, refused } = await readGameUpload([t.part]);
    if (isPartRefusal(code)) {
      expect(refused.map((r) => r.reason)).toContain(code);
      expect(summary === null || summary.files.length === 0).toBe(true);
    } else {
      expect(refused).toEqual([]);
      const out = summary?.leftOut.find((l) => l.reason === code);
      expect(out).toBeDefined();
      expect(out?.path).toBe(t.leftOut);
      expect(out?.sentence).toBe(
        gameRefusalSentence(code, { path: t.leftOut, ext: gameExtension(t.leftOut ?? '') }),
      );
    }
  });

  it.each(SMALL_LIMIT_THREATS.map((t) => [t.code, t] as const))(
    'refuses %s with small limits',
    async (code, t) => {
      const { summary, refused } = await readGameUpload([t.part], { limits: t.limits });
      if (isPartRefusal(code)) expect(refused.map((r) => r.reason)).toContain(code);
      else expect(summary?.leftOut.map((l) => l.reason)).toContain(code);
    },
  );

  it('keeps the rest of a zip when one file is left out', async () => {
    const t = THREATS.find((x) => x.code === 'server_code');
    const zip = makeZip([
      { name: 'index.html', data: '<title>A</title>' },
      { name: 'save.php', data: '<?php' },
    ]);
    const { summary } = await readGameUpload([{ path: 'a.zip', bytes: zip }]);
    expect(t).toBeDefined();
    expect(summary?.files.map((f) => f.path)).toEqual(['index.html']);
    expect(summary?.leftOut.map((l) => l.reason)).toEqual(['server_code']);
  });
});

describe('nothing is written to disk', () => {
  const here = dirname(fileURLToPath(import.meta.url));

  it('the reader modules import no file system, path or process module', () => {
    for (const f of ['index.ts', 'read.ts', 'refs.ts']) {
      const src = readFileSync(join(here, '../src/uploads', f), 'utf8');
      const imports = src
        .split('\n')
        .filter((l) => /^\s*(import|export)\b.*from\s/.test(l) || /require\(/.test(l));
      for (const l of imports) expect(l).not.toMatch(/['"](node:)?(fs|fs\/promises|path|child_process)['"]/);
    }
  });

  it('a traversal or absolute name leaves no file behind', async () => {
    for (const code of ['path_outside', 'path_absolute'] as const) {
      const t = THREATS.find((x) => x.code === code);
      await readGameUpload([t?.part ?? { path: '', bytes: new Uint8Array() }]);
    }
    const places = [
      process.cwd(),
      resolve(process.cwd(), '..'),
      resolve(process.cwd(), '../..'),
      tmpdir(),
      '/tmp',
    ];
    for (const p of places) expect(existsSync(join(p, `${DISK_MARKER}.txt`))).toBe(false);
  });
});

describe('one reader for a file, a folder and a zip', () => {
  it('reads a single HTML file', async () => {
    const { summary, refused } = await readGameUpload([EXAMPLE_HTML]);
    expect(refused).toEqual([]);
    expect(summary?.games).toEqual([
      { page: 'tap-the-star.html', title: 'Tap the Star', viewport: true, canvas: true, engines: [] },
    ]);
  });

  it('reads a folder (files with relative paths)', async () => {
    const parts = EXAMPLE_GAME.map((f) => ({ path: `FarmMemory/${f.path}`, bytes: f.bytes }));
    const { summary, refused } = await readGameUpload(parts);
    expect(refused).toEqual([]);
    expect(summary?.root).toBe('FarmMemory');
    expect(summary?.games[0]?.page).toBe('FarmMemory/index.html');
    expect(summary?.files).toHaveLength(9);
    expect(summary?.notices).toEqual([]);
  });

  it('reads a zip with the same result as the loose files', async () => {
    const loose = await readGameUpload(EXAMPLE_GAME);
    const zipped = await readGameUpload([{ path: 'farm.zip', bytes: gameZip(EXAMPLE_GAME) }]);
    expect(zipped.refused).toEqual([]);
    expect(zipped.summary?.files).toEqual(loose.summary?.files);
    expect(zipped.summary?.games).toEqual(loose.summary?.games);
    expect(zipped.summary?.notices).toEqual([]);
  });

  it('reads a zip with a name in the old (CP437) encoding', async () => {
    const zip = makeZip([
      { name: 'index.html', data: '<title>x</title>' },
      { name: new Uint8Array([0x82, 0x2e, 0x74, 0x78, 0x74]), data: 'x', utf8: false },
    ]);
    const r = await scanGamePart({ path: 'a.zip', bytes: zip });
    expect(r.ok && r.scan.files.map((f) => f.path)).toEqual(['index.html', 'é.txt']);
  });

  it('opens a .zip inside a folder upload as a left-out packed file', async () => {
    const r = await scanGamePart({ path: 'Game/more.zip', bytes: gameZip(EXAMPLE_GAME) });
    expect(r.ok && r.scan.leftOut).toEqual([{ path: 'Game/more.zip', reason: 'nested_archive' }]);
  });

  it('refuses a .git folder sent as folder files', async () => {
    expect(await scanGamePart({ path: 'Game/.git/config', bytes: new TextEncoder().encode('x') })).toEqual({
      ok: false,
      reason: 'git_folder',
    });
  });
});

describe('names and contents', () => {
  it.each([
    ['../a.txt', 'path_outside'],
    ['a/./b.txt', 'path_outside'],
    ['/etc/passwd', 'path_absolute'],
    ['C:x.txt', 'path_absolute'],
    ['~/x.txt', 'path_absolute'],
    ['\\\\server\\x', 'path_absolute'],
    ['a\\b.txt', 'path_bad_characters'],
    ['a//b.txt', 'path_bad_characters'],
    ['a\u0001.txt', 'path_bad_characters'],
  ])('refuses %s as %s', (raw, code) => {
    expect(checkGamePath(raw)).toEqual({ ok: false, code });
  });

  it('accepts a normal path and a folder entry', () => {
    expect(checkGamePath('img/cow.png')).toEqual({
      ok: true,
      path: 'img/cow.png',
      segments: ['img', 'cow.png'],
      folder: false,
    });
    expect(checkGamePath('img/')).toMatchObject({ ok: true, folder: true, path: 'img' });
  });

  it('checks content against the name', () => {
    expect(checkGameFile('a.svg', new TextEncoder().encode('hello'))).toMatchObject({
      ok: false,
      code: 'content_mismatch',
    });
    expect(checkGameFile('a.js', new TextEncoder().encode('#!/bin/sh'))).toMatchObject({
      ok: false,
      code: 'executable_content',
    });
    expect(checkGameFile('a.cjs', new TextEncoder().encode('x'))).toMatchObject({
      ok: false,
      code: 'program',
    });
    expect(checkGameFile('a.txt', new Uint8Array([0xe9]))).toMatchObject({ ok: true });
  });

  it('offers zip, pages and sounds in the picker', () => {
    for (const x of ['.html', '.zip', 'application/zip', 'text/html', '.mp3', 'image/png'])
      expect(GAME_UPLOAD_ACCEPT.split(',')).toContain(x);
  });

  it('scans a huge page of angle brackets quickly', async () => {
    const page = `<html>${'<'.repeat(5 * 1024 * 1024)}`;
    const start = performance.now();
    await readGameUpload([{ path: 'index.html', bytes: new TextEncoder().encode(page) }]);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  // Each text repeats the start of a pattern with no end, the shape that makes a pattern scan back and forth.
  const MB = 1024 * 1024;
  it.each([
    ['page of unclosed tags', () => scanHtml('<a'.repeat(2 * MB), [])],
    ['page of unclosed titles', () => scanHtml('<title'.repeat(MB / 2), [])],
    ['page of unclosed meta tags', () => scanHtml('<meta name'.repeat(MB / 4), [])],
    ['style sheet of nested url(', () => scanCss('url('.repeat(MB), [])],
    ['style sheet of url( and spaces', () => scanCss(`url(${' '.repeat(4 * MB)}x`, [])],
    ['style sheet of unclosed imports', () => scanCss('@import '.repeat(MB / 2), [])],
    ['script of bare imports', () => scanJs('import '.repeat(MB / 2), [])],
    ['script of names before from', () => scanJs(`import ${'a, '.repeat(MB)}`, [])],
    ['script of unclosed fetches', () => scanJs('fetch("'.repeat(MB / 2), [])],
    [
      'page of link tags full of attributes',
      () => scanHtml(`<link${' src=a'.repeat(660)}>`.repeat(5000), []),
    ],
    [
      'page of distinct pictures',
      () => scanHtml(Array.from({ length: 400_000 }, (_, i) => `<img src=${i}>`).join(''), []),
    ],
    ['style sheet of quoted url( without an end', () => scanCss(`url("${'('.repeat(4 * MB)}`, [])],
    ['style sheet of quoted url( repeated', () => scanCss(`url("url('`.repeat(MB / 2), [])],
  ])('scans a %s of several MB in linear time', (_name, scan) => {
    const start = performance.now();
    scan();
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('still finds the usual references', () => {
    expect(scanHtml('<img alt="cow" src="img/cow.png"><title>Farm</title>', []).refs).toEqual([
      'img/cow.png',
    ]);
    expect(scanCss('body{background:url( "bg.png" )} @import "more.css";', []).refs).toEqual([
      'bg.png',
      'more.css',
    ]);
    expect(
      scanJs('import "./a.js";\nimport { b, c } from "./b.js";\nexport * from \'./c.js\';', []).refs,
    ).toEqual(['a.js', 'b.js', 'c.js']);
    expect(scanCss('a{background:url("image (1).png")} b{background:url(\'x (2).png\')}', []).refs).toEqual([
      'image (1).png',
      'x (2).png',
    ]);
    const link = scanHtml(
      '<link rel="stylesheet" href="https://cdn.example.com/look" data="https://x.org/y">',
      [],
    );
    expect(link.external.map((x) => x.kind)).toEqual(['style', 'style']);
    expect(scanHtml('<link rel="icon" href="https://x.org/i">', []).external[0]?.kind).toBe('image');
  });

  it('keeps each reference once per file and no more than the cap', () => {
    const page = `${'<img src="a.png">'.repeat(50)}${Array.from({ length: 3000 }, (_, i) => `<img src=${i}.png>`).join('')}`;
    const { refs } = scanHtml(page, []);
    expect(refs[0]).toBe('a.png');
    expect(refs.filter((r) => r === 'a.png')).toHaveLength(1);
    expect(refs).toHaveLength(MAX_REFS_PER_FILE);
    const js = scanJs(Array.from({ length: 3000 }, (_, i) => `"${i}.png";`).join(''), []);
    expect(js.looseRefs).toHaveLength(MAX_REFS_PER_FILE);
  });
});

describe('control characters in names', () => {
  it('refuses a NUL or an unpaired surrogate in a name', () => {
    expect(checkGamePath('a\u0000.html')).toEqual({ ok: false, code: 'path_bad_characters' });
    expect(checkGamePath('a\ud800.html')).toEqual({ ok: false, code: 'path_bad_characters' });
  });

  it('shows and keeps a refused name with U+FFFD in place of those characters', async () => {
    expect(safeGameName('a\u0000b\u001f\u007f\ud800.html')).toBe('a�b���.html');
    expect(safeGameName('ok 🐮 name.png')).toBe('ok 🐮 name.png');
    const loose = await scanGamePart({ path: 'a\u0000.html', bytes: new TextEncoder().encode('<p>x</p>') });
    expect(loose.ok && loose.scan.leftOut).toEqual([{ path: 'a�.html', reason: 'path_bad_characters' }]);
    const zip = makeZip([
      { name: 'index.html', data: '<title>x</title>' },
      { name: 'b\u0000.png', data: 'x' },
    ]);
    const zipped = await readGameUpload([{ path: 'game.zip', bytes: zip }]);
    expect(zipped.summary?.leftOut).toEqual([
      expect.objectContaining({
        path: 'b�.png',
        reason: 'path_bad_characters',
        sentence: gameRefusalSentence('path_bad_characters', { path: 'b�.png', ext: 'png' }),
      }),
    ]);
    expect(JSON.stringify(zipped.summary)).not.toContain('\\u0000');
  });
});

describe('zip bombs', () => {
  it('stops unpacking at the stated size: a bomb that says it is small is a size lie', async () => {
    const bomb = makeZip([{ name: 'bomb.txt', data: new Uint8Array(8 * 1024 * 1024), declaredSize: 10 }]);
    expect(await scanGamePart({ path: 'game.zip', bytes: bomb })).toEqual({
      ok: false,
      reason: 'zip_size_lie',
    });
  });

  it('leaves out an entry that says it is too large without unpacking it', async () => {
    // a size over every cap with data that would not even unpack: only the stated size is looked at
    const zip = makeZip([
      { name: 'index.html', data: '<title>x</title>' },
      { name: 'big.txt', data: 'x', declaredSize: 0xfffffff0 },
    ]);
    const r = await scanGamePart({ path: 'game.zip', bytes: zip });
    expect(r.ok && r.scan.leftOut.map((l) => l.path)).toEqual(['big.txt']);
    expect(r.ok && r.scan.expandedBytes).toBe('<title>x</title>'.length);
  });

  it('counts the local extra field when it checks for overlapping entries', async () => {
    const zip = makeZip([
      { name: 'a.txt', data: 'aaaa', method: 0 },
      { name: 'b.txt', data: 'bbbb', method: 0 },
    ]);
    // the first local header claims an extra field that runs into the second entry
    new DataView(zip.buffer, zip.byteOffset).setUint16(28, 8, true);
    expect(await scanGamePart({ path: 'game.zip', bytes: zip })).toEqual({
      ok: false,
      reason: 'zip_overlap',
    });
  });
});
