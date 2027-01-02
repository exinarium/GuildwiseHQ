import { describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_ERROR_CODES,
  BOOTSTRAP_STEPS,
  type BootstrapSpec,
  BUILT_WITH_OPTIONS,
  builtWithOption,
  completeUploadPlan,
  failureText,
  filesForGame,
  gameFileSources,
  ProjectPlanSchema,
  specFromPlan,
  stepSubtitle,
  stepTitle,
  UPLOAD_SETUP_WORDS,
  uploadPlanFacts,
  WEB_GAME_ID,
} from '../src/index.ts';
import { readGamePartFiles, readGameUpload, scanGamePart } from '../src/uploads/read.ts';
import { EXAMPLE_GAME, EXAMPLE_HTML, gameZip, PNG, THREATS } from './helpers/game-fixtures.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const UPLOAD = '4f9c2d1e-6b7a-4c3d-9e8f-0a1b2c3d4e51';
const WS = '4f9c2d1e-6b7a-4c3d-9e8f-0a1b2c3d4e52';
const page = (title: string) => enc(`<!doctype html><title>${title}</title><canvas></canvas>`);
const FACTS = { workstationId: WS, computerName: 'Pat laptop', repoOwner: null, takenKeys: [], seats: null };

/** Two games in folders and a shared sound; optionally under a common top folder. */
const twoGames = (root = '') => [
  { path: `${root}farm/index.html`, bytes: page('Farm') },
  { path: `${root}farm/cow.png`, bytes: PNG() },
  { path: `${root}space/index.html`, bytes: page('Space') },
  { path: `${root}space/ship.png`, bytes: PNG() },
  { path: `${root}sounds/pop.mp3`, bytes: new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0]) },
];

const BANNED = /\b(git|github repo|repositor(y|ies)|commits?|branch(es)?|push(es|ed)?)\b/i;

describe('which files go into which project (APP-4 2.3)', () => {
  it.each(['', 'my-games/'])(
    'per game: the game folder plus shared files; one app: every file (root %j)',
    async (root) => {
      const { summary } = await readGameUpload(twoGames(root));
      if (!summary) throw new Error('refused');
      expect(summary.games).toHaveLength(2);
      const paths = (g: number | null) =>
        filesForGame(summary, g)
          .map((f) => f.path)
          .sort();
      expect(paths(0)).toEqual([`${root}farm/cow.png`, `${root}farm/index.html`, `${root}sounds/pop.mp3`]);
      expect(paths(1)).toEqual([`${root}sounds/pop.mp3`, `${root}space/index.html`, `${root}space/ship.png`]);
      expect(paths(null)).toHaveLength(5);
    },
  );

  it('one game at the top gets every file', async () => {
    const { summary } = await readGameUpload(EXAMPLE_GAME);
    if (!summary) throw new Error('refused');
    expect(filesForGame(summary, 0)).toEqual(summary.files);
  });

  it('finds the first part that holds each file, and null for a file no part holds', async () => {
    const parts = [
      { path: 'a.zip', bytes: gameZip(EXAMPLE_GAME) },
      { path: 'index.html', bytes: EXAMPLE_GAME[0]?.bytes as Uint8Array },
    ];
    const scans = await Promise.all(parts.map((p) => scanGamePart(p)));
    const withN = scans.map((s, i) => ({ n: i + 1, scan: s.ok ? s.scan : ({} as never) }));
    const { summary } = await readGameUpload(parts);
    if (!summary) throw new Error('refused');
    expect(gameFileSources(withN, summary.files).every((n) => n === 1)).toBe(true);
    expect(gameFileSources(withN, [{ path: 'ghost.png', sha256: 'x' }])).toEqual([null]);
  });
});

describe('readGamePartFiles gives exactly the files the scan accepted', () => {
  const parts = [
    { path: 'game.zip', bytes: gameZip(EXAMPLE_GAME) },
    EXAMPLE_HTML,
    ...THREATS.map((t) => t.part),
  ];
  it.each(parts.map((p, i) => [`${i} ${p.path}`, p] as const))('%s', async (_name, part) => {
    const scan = await scanGamePart(part);
    const read = await readGamePartFiles(part);
    expect(read.ok).toBe(scan.ok);
    if (!scan.ok || !read.ok) return;
    expect(read.files.map((f) => f.path)).toEqual(scan.scan.files.map((f) => f.path));
    const { createHash } = await import('node:crypto');
    expect(read.files.map((f) => createHash('sha256').update(f.bytes).digest('hex'))).toEqual(
      scan.scan.files.map((f) => f.sha256),
    );
  });
});

describe('the plan of a game from an upload', () => {
  const answer = {
    kind: 'upload_plan' as const,
    name: 'Farm Memory',
    key: 'FARM',
    crew: { preset: 'product', reason: 'A small team.' },
    firstCards: [{ title: 'Put the game in an app shell', description: 'iPhone, iPad and Android.' }],
  };

  it('is built with the hidden web game option and kept on this computer by default', () => {
    const r = completeUploadPlan(answer, FACTS, { uploadId: UPLOAD, game: null });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.repository).toEqual({ kind: 'local', name: 'farm-memory' });
    expect(r.plan.builtWith.chosen).toBe(WEB_GAME_ID);
    expect(builtWithOption(WEB_GAME_ID)?.tools).toEqual([]);
    expect(BUILT_WITH_OPTIONS.some((o) => o.id === WEB_GAME_ID)).toBe(false);
  });

  it('is never kept in an existing place or without code, and installs no tools', () => {
    const r = completeUploadPlan(answer, FACTS, { uploadId: UPLOAD, game: null });
    if (!r.ok) throw new Error(r.reason);
    const bad = [
      { ...r.plan, repository: { kind: 'existing', remote: 'https://github.com/a/b', name: 'b' } },
      { ...r.plan, repository: { kind: 'none' } },
      { ...r.plan, tools: [{ id: 'node', install: true }] },
      { ...r.plan, builtWith: { ...r.plan.builtWith, chosen: 'nextjs' } },
    ];
    for (const p of bad) expect(ProjectPlanSchema.safeParse(p).success).toBe(false);
    expect(
      ProjectPlanSchema.safeParse({ ...r.plan, repository: { kind: 'new', owner: null, name: 'farm' } })
        .success,
    ).toBe(true);
  });

  it('carries the files into the spec only when given at Start; without them the spec is as before', () => {
    const r = completeUploadPlan(answer, FACTS, { uploadId: UPLOAD, game: null });
    if (!r.ok) throw new Error(r.reason);
    expect(specFromPlan(r.plan).upload).toBeUndefined();
    expect('upload' in specFromPlan(r.plan)).toBe(false);
  });
});

describe('the facts Ada gets', () => {
  it('count the files of the chosen game and name no file beyond titles and start pages', async () => {
    const { summary } = await readGameUpload(twoGames());
    if (!summary) throw new Error('refused');
    const f = uploadPlanFacts(summary, 1);
    expect(f.games).toEqual([
      { title: 'Space', entry: 'space/index.html', viewport: false, canvas: true, engines: [] },
    ]);
    expect(f.counts).toMatchObject({ pages: 1, pictures: 1, sounds: 1 });
    expect(JSON.stringify(f)).not.toContain('ship.png');
    expect(JSON.stringify(f)).not.toContain('pop.mp3');
  });
});

describe('the setting-up words of a game from an upload', () => {
  const spec = (kind: 'local' | 'github'): BootstrapSpec =>
    ({
      projectName: 'Farm',
      projectKey: 'FARM',
      workingBranch: 'main',
      repository:
        kind === 'local' ? { kind: 'local', name: 'farm' } : { kind: 'github', owner: 'pat', name: 'farm' },
      builtWith: { id: WEB_GAME_ID, name: 'Web game in an app shell' },
      starter: { id: null },
      tools: [],
      workstationId: WS,
      crewId: 'product',
      firstCards: [{ title: 'A', description: '' }],
      upload: {
        uploadId: UPLOAD,
        game: null,
        ageBand: '6_8',
        parts: [{ n: 1, path: 'index.html', size: 1, sha256: 'a'.repeat(64) }],
        files: [{ part: 1, path: 'index.html', size: 1, sha256: 'a'.repeat(64) }],
      },
    }) as BootstrapSpec;

  it.each(['local', 'github'] as const)(
    'never speak of git, repositories, commits, branches or pushes (%s)',
    (kind) => {
      const s = spec(kind);
      const texts: string[] = [
        ...Object.values(UPLOAD_SETUP_WORDS).map((w) => (typeof w === 'function' ? w('x') : w)),
      ];
      for (const step of BOOTSTRAP_STEPS) {
        texts.push(stepTitle(step, s, 'Pat laptop', 'Ben'));
        texts.push(stepSubtitle(step, s, { computer: 'Pat laptop', crewNames: ['Ben'], ba: 'Ben' }));
      }
      for (const code of BOOTSTRAP_ERROR_CODES) {
        const t = failureText(code, {}, s, 'Pat laptop');
        texts.push(t.title, t.body);
      }
      for (const t of texts) expect(t, t).not.toMatch(BANNED);
      expect(stepTitle('starter', s, 'Pat laptop')).toBe('Put your game files in place');
    },
  );
});
