/**
 * Which accepted files of a web-game upload go into which project (APP-4 2.3). Pure and browser-safe.
 */
import type { GamePartScan, GameUploadSummary } from './index.ts';

export type GameUploadFile = GameUploadSummary['files'][number];

const dirOf = (path: string): string => {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
};
const under = (path: string, folder: string): boolean => folder === '' || path.startsWith(`${folder}/`);

/**
 * The files of game `game`, or of the whole upload when `game` is null. A game's folder is the folder of its page; the
 * game gets the files under that folder plus the files under no game's folder (shared files). A game whose page is at
 * the top gets every file.
 */
export function filesForGame(summary: GameUploadSummary, game: number | null): GameUploadFile[] {
  if (game === null) return summary.files;
  const page = summary.games[game];
  if (!page) return [];
  const folder = dirOf(page.page);
  if (folder === '') return summary.files;
  const folders = summary.games.map((g) => dirOf(g.page)).filter((f) => f !== '');
  return summary.files.filter((f) => under(f.path, folder) || !folders.some((x) => under(f.path, x)));
}

/** True when `path` (a file of the upload) belongs to the files of `game` (null: every file). */
export function fileInGame(summary: GameUploadSummary, game: number | null, path: string): boolean {
  if (game === null) return true;
  const page = summary.games[game];
  if (!page) return false;
  const folder = dirOf(page.page);
  if (folder === '') return true;
  const folders = summary.games.map((g) => dirOf(g.page)).filter((f) => f !== '');
  return under(path, folder) || !folders.some((x) => under(path, x));
}

/**
 * For each file, the part `n` it came from: the first part (in `n` order) whose scan holds the same path and sha256,
 * as the summary keeps the first of two same files. Null for a file no part holds (the upload changed).
 */
export function gameFileSources(
  parts: readonly { n: number; scan: GamePartScan }[],
  files: readonly { path: string; sha256: string }[],
): (number | null)[] {
  const first = new Map<string, number>();
  for (const p of [...parts].sort((a, b) => a.n - b.n))
    for (const f of p.scan.files) {
      const k = `${f.path}\u0000${f.sha256}`;
      if (!first.has(k)) first.set(k, p.n);
    }
  return files.map((f) => first.get(`${f.path}\u0000${f.sha256}`) ?? null);
}
