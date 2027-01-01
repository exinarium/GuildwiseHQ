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
} from '../src/uploads/index.ts';
import { readGameUpload, scanGamePart } from '../src/uploads/read.ts';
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
});
