import { describe, expect, it } from 'vitest';
import { ATTACHMENT_ACCEPT, ATTACHMENT_KINDS } from '../src/attachments/index.ts';
import {
  type GamePartScan,
  type GameScannedFile,
  MAX_SUMMARY_ITEMS,
  summarizeGameScans,
} from '../src/uploads/index.ts';
import { readGameUpload, scanGamePart } from '../src/uploads/read.ts';
import { BROKEN_GAME, EXAMPLE_GAME, gameZip, PNG } from './helpers/game-fixtures.ts';

const enc = (s: string) => new TextEncoder().encode(s);

describe('summary of a web game', () => {
  it('finds the example game, its pictures and sounds, and nothing else to look at', async () => {
    const { summary } = await readGameUpload([{ path: 'farm.zip', bytes: gameZip(EXAMPLE_GAME) }]);
    expect(summary?.games).toEqual([
      { page: 'index.html', title: 'Farm Memory', viewport: true, canvas: true, engines: [] },
    ]);
    expect(summary?.totals.byGroup).toEqual({ page: 1, script: 1, style: 1, picture: 3, sound: 3 });
    expect(summary?.saves).toBe(true);
    expect(summary?.missing).toEqual([]);
    expect(summary?.external).toEqual([]);
    expect(summary?.notices).toEqual([]);
    expect(summary?.leftOut).toEqual([]);
  });

  it('names a missing picture and a library from the internet under Needs a look', async () => {
    const { summary } = await readGameUpload(BROKEN_GAME);
    expect(summary?.missing).toEqual([{ path: 'images/cow.png', from: 'index.html' }]);
    expect(summary?.external).toEqual([
      expect.objectContaining({
        host: 'cdn.jsdelivr.net',
        kind: 'script',
        library: 'phaser',
        from: 'index.html',
      }),
    ]);
    const sentences = summary?.notices.map((n) => n.sentence) ?? [];
    expect(sentences).toContain('"images/cow.png" is used by index.html but was not in your files.');
    expect(sentences).toContain(
      'Loads Phaser from the internet; we will put it inside the app so it works offline.',
    );
    expect(summary?.games[0]?.engines).toEqual(['Phaser']);
  });

  it('finds one game per folder with an index.html, and says when no page starts the game', async () => {
    const two = await readGameUpload([
      { path: 'cats/index.html', bytes: enc('<title>Cats</title>') },
      { path: 'dogs/index.html', bytes: enc('<title>Dogs</title>') },
    ]);
    expect(two.summary?.root).toBeNull();
    expect(two.summary?.games.map((g) => g.title)).toEqual(['Cats', 'Dogs']);

    const none = await readGameUpload([
      { path: 'a.html', bytes: enc('<p>a</p>') },
      { path: 'b.html', bytes: enc('<p>b</p>') },
    ]);
    expect(none.summary?.notices.map((n) => n.code)).toEqual(['no_start_page']);

    const noPage = await readGameUpload([{ path: 'cow.png', bytes: PNG() }]);
    expect(noPage.summary?.notices.map((n) => n.code)).toEqual(['no_page']);
  });

  it('keeps only the first of two files that differ in capital letters, across parts', async () => {
    const a = await scanGamePart({ path: 'index.html', bytes: enc('<title>A</title>') });
    const b = await scanGamePart({ path: 'INDEX.html', bytes: enc('<title>B</title>') });
    if (!a.ok || !b.ok) throw new Error('scan failed');
    const s = summarizeGameScans([a.scan, b.scan]);
    expect(s.ok && s.summary.leftOut.map((l) => [l.path, l.reason])).toEqual([['INDEX.html', 'duplicate']]);
  });

  it('finds a script asset next to the script or at the game root', async () => {
    const { summary } = await readGameUpload([
      { path: 'index.html', bytes: enc('<script src="js/game.js"></script>') },
      { path: 'js/game.js', bytes: enc("load('img/a.png'); load('b.png'); load('gone.png');") },
      { path: 'img/a.png', bytes: PNG() },
      { path: 'js/b.png', bytes: PNG() },
    ]);
    expect(summary?.missing).toEqual([{ path: 'js/gone.png', from: 'js/game.js' }]);
  });

  it('lists links out, fonts and system files', async () => {
    const { summary } = await readGameUpload([
      {
        path: 'index.html',
        bytes: enc(
          '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto"><a href="https://example.com/">more</a><img src="data:image/png;base64,AA">',
        ),
      },
      { path: '.DS_Store', bytes: enc('x') },
    ]);
    expect(summary?.notices.map((n) => n.code)).toEqual(['external_file', 'external_link']);
    expect(summary?.leftOut).toEqual([
      expect.objectContaining({ path: '.DS_Store', reason: 'system', system: true }),
    ]);
  });

  it('refuses the whole upload over the upload-wide limits', () => {
    const scan = { kind: 'file' as const, files: [], leftOut: [], bytes: 600, expandedBytes: 600 };
    expect(summarizeGameScans([scan, scan], { maxUploadBytes: 1000 })).toEqual({
      ok: false,
      reason: 'upload_too_large',
    });
    expect(summarizeGameScans([scan, scan], { maxExpandedBytes: 1000 })).toEqual({
      ok: false,
      reason: 'expanded_too_large',
    });
  });
});

describe('card attachment picker list', () => {
  const accept = ATTACHMENT_ACCEPT.split(',');
  it('holds every allowed extension and no audio, video or wildcard', () => {
    for (const ext of Object.keys(ATTACHMENT_KINDS)) expect(accept).toContain(`.${ext}`);
    expect(accept.some((a) => a.startsWith('audio/') || a.startsWith('video/') || a.endsWith('/*'))).toBe(
      false,
    );
  });
  it('holds only MIME types of allowed kinds', () => {
    const mimes = new Set(Object.values(ATTACHMENT_KINDS).map((k) => k.contentType));
    for (const a of accept.filter((x) => !x.startsWith('.'))) expect(mimes.has(a)).toBe(true);
    expect(accept).toContain('image/jpeg');
  });
});

describe('a summary of very many references', () => {
  const file = (
    path: string,
    refs: string[],
    external: GameScannedFile['external'] = [],
  ): GameScannedFile => ({
    path,
    group: 'page',
    size: 1,
    sha256: 'x',
    refs,
    external,
    saves: false,
  });
  const scan = (files: GameScannedFile[]): GamePartScan => ({
    kind: 'zip',
    files,
    leftOut: [],
    bytes: 1,
    expandedBytes: 1,
  });

  it('names the first missing files and internet addresses and counts the rest, in linear time', () => {
    // 200 pages of 1000 distinct missing pictures and 1000 distinct internet pictures each
    const files = Array.from({ length: 200 }, (_, p) =>
      file(
        `p${p}/index.html`,
        Array.from({ length: 1000 }, (_, i) => `p${p}/${i}.png`),
        Array.from({ length: 1000 }, (_, i) => ({
          url: `https://h${p}.example.com/${i}.png`,
          host: `h${p}.example.com`,
          kind: 'image' as const,
          library: null,
        })),
      ),
    );
    const start = performance.now();
    const result = summarizeGameScans([scan(files)], { maxFiles: 1000 });
    expect(performance.now() - start).toBeLessThan(2000);
    if (!result.ok) throw new Error(result.reason);
    const s = result.summary;
    expect(s.missing).toHaveLength(MAX_SUMMARY_ITEMS);
    expect(s.external).toHaveLength(MAX_SUMMARY_ITEMS);
    const more = s.notices.filter((n) => n.code === 'more').map((n) => n.sentence);
    expect(more).toEqual([
      `${200_000 - MAX_SUMMARY_ITEMS} more files are used by the game but were not in your files.`,
      `The game loads ${200_000 - MAX_SUMMARY_ITEMS} more things from the internet.`,
    ]);
    expect(s.notices.filter((n) => n.code === 'missing')).toHaveLength(MAX_SUMMARY_ITEMS);
  });

  it('says a repeated sentence once, keeping the first', () => {
    const external = ['a', 'b', 'c'].map((x) => ({
      url: `https://site.example.com/${x}`,
      host: 'site.example.com',
      kind: 'link' as const,
      library: null,
    }));
    const result = summarizeGameScans([scan([file('index.html', [], external)])]);
    expect(result.ok && result.summary.notices.map((n) => n.code)).toEqual(['external_link']);
    expect(result.ok && result.summary.external).toHaveLength(3);
  });

  it('counts one more missing file in the singular', () => {
    const refs = Array.from({ length: MAX_SUMMARY_ITEMS + 1 }, (_, i) => `${i}.png`);
    const result = summarizeGameScans([scan([file('index.html', refs)])]);
    expect(result.ok && result.summary.notices.at(-1)?.sentence).toBe(
      '1 more file is used by the game but was not in your files.',
    );
  });
});
