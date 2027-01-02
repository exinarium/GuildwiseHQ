/**
 * What Ada is told about a web-game upload (APP-4 card 2): facts counted by code from the summary, never the text of a
 * file. Only two kinds of strings come from the files (page titles and start pages); they are cut to one line here and
 * are shown to the model only inside an untrusted block. Browser-safe.
 */
import { z } from 'zod';
import { oneLineText } from '../prompt/untrusted.ts';
import { fileInGame, filesForGame } from './files-for-game.ts';
import type { GameUploadSummary } from './index.ts';

/** The ids the reader knows a game library by. */
export const UPLOAD_ENGINES = ['phaser', 'pixi', 'p5', 'three', 'howler'] as const;
export const UPLOAD_EXTERNAL_KINDS = ['script', 'style', 'font', 'image', 'media', 'fetch', 'link'] as const;
const ENGINE_IDS: Record<string, (typeof UPLOAD_ENGINES)[number]> = {
  Phaser: 'phaser',
  PixiJS: 'pixi',
  'p5.js': 'p5',
  'three.js': 'three',
  'howler.js': 'howler',
};

const count = z.number().int().min(0);
export const UploadPlanFactsSchema = z.strictObject({
  games: z
    .array(
      z.strictObject({
        /** From the page's <title>: comes from a file. Null when the page has none. */
        title: z.string().max(80).nullable(),
        /** The start page's path: comes from a file name. */
        entry: z.string().max(240),
        viewport: z.boolean(),
        canvas: z.boolean(),
        engines: z.array(z.enum(UPLOAD_ENGINES)).max(5),
      }),
    )
    .min(1)
    .max(20),
  counts: z.strictObject({
    pages: count,
    scripts: count,
    styles: count,
    pictures: count,
    sounds: count,
    fonts: count,
    videos: count,
    data: count,
  }),
  totalBytes: count,
  /** How many files are missing: never their names. */
  missing: count,
  /** How many things are loaded from the internet: never the addresses. */
  external: count,
  externalKinds: z.array(z.enum(UPLOAD_EXTERNAL_KINDS)).max(7),
  saves: z.boolean(),
  /** Files left out, not counting system files. */
  leftOut: count,
});
export type UploadPlanFacts = z.infer<typeof UploadPlanFactsSchema>;

/** The only string fields of `UploadPlanFacts`; both come from the files. A test pins this list. */
export const UPLOAD_FILE_STRING_FIELDS = ['games[].title', 'games[].entry'] as const;

/** The facts Ada gets for the whole upload (`game` null) or for one game of it. */
export function uploadPlanFacts(summary: GameUploadSummary, game: number | null): UploadPlanFacts {
  const files = filesForGame(summary, game);
  const inGame = (path: string) => fileInGame(summary, game, path);
  const by = (g: string) => files.filter((f) => f.group === g).length;
  const games = (game === null ? summary.games : summary.games.slice(game, game + 1))
    .slice(0, 20)
    .map((g) => ({
      title: g.title === null ? null : oneLineText(g.title, 80) || null,
      entry: oneLineText(g.page, 240),
      viewport: g.viewport,
      canvas: g.canvas,
      engines: [...new Set(g.engines.map((e) => ENGINE_IDS[e]).filter((e) => e !== undefined))],
    }));
  const external = summary.external.filter((x) => inGame(x.from));
  return UploadPlanFactsSchema.parse({
    games,
    counts: {
      pages: by('page'),
      scripts: by('script'),
      styles: by('style'),
      pictures: by('picture'),
      sounds: by('sound'),
      fonts: by('font'),
      videos: by('video'),
      data: by('data'),
    },
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    missing: summary.missing.filter((m) => inGame(m.from)).length,
    external: external.length,
    externalKinds: UPLOAD_EXTERNAL_KINDS.filter((k) => external.some((x) => x.kind === k)),
    saves: summary.saves,
    leftOut: summary.leftOut.filter((l) => !l.system).length,
  });
}
