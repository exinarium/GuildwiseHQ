import type { HouseRulesUsed } from '@aom/shared';
import { git } from '../git/git.ts';

/**
 * A repository's house rules for reviews: `REVIEW.md` at the repository root, read from git objects in the review
 * checkout (the head of the change, else the base). Only a regular file counts; a symlink or submodule is "none". A
 * missing REVIEW.md is never an error.
 */

export const HOUSE_RULES_FILE = 'REVIEW.md';
/** What the reviewer gets at most. */
export const HOUSE_RULES_MAX_BYTES = 16 * 1024;
/** A blob larger than this is not read at all (only its first 16 KB would be used anyway). */
const READ_LIMIT_BYTES = 4 * 1024 * 1024;

export interface HouseRules extends HouseRulesUsed {
  text: string;
}

interface BlobEntry {
  oid: string;
  size: number;
}

/** The REVIEW.md entry of `git ls-tree -l` output when it is a regular file; null otherwise. */
export function parseLsTreeEntry(out: string): BlobEntry | null {
  for (const line of out.split('\n')) {
    const m = /^(\d+) (\w+) ([0-9a-f]+)\s+(-|\d+)\t(.+)$/.exec(line);
    if (!m || m[5] !== HOUSE_RULES_FILE) continue;
    if (m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755')) return null;
    return { oid: m[3] as string, size: m[4] === '-' ? 0 : Number(m[4]) };
  }
  return null;
}

/**
 * The text the reviewer gets: decoded as UTF-8, NULs dropped, cut at the last line end before 16 KB when the file is
 * larger, with a note saying so.
 */
export function shapeHouseRules(raw: Buffer | string, size: number): { text: string; truncated: boolean } {
  const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
  const truncated = size > HOUSE_RULES_MAX_BYTES || buf.length > HOUSE_RULES_MAX_BYTES;
  let text = new TextDecoder('utf-8', { fatal: false })
    .decode(buf.subarray(0, HOUSE_RULES_MAX_BYTES))
    .replace(/\0/g, '');
  if (truncated) {
    const end = text.lastIndexOf('\n');
    if (end > 0) text = text.slice(0, end);
    text = `${text.trimEnd()}\n[REVIEW.md is ${Math.ceil(size / 1024)} KB; only the first 16 KB is used.]`;
  }
  return { text, truncated };
}

export interface HouseRulesGit {
  lsTree: (ref: string) => Promise<string | null>;
  readBlob: (oid: string) => Promise<Buffer | string>;
}

function gitIn(checkout: string): HouseRulesGit {
  return {
    lsTree: async (ref) => {
      const r = await git(checkout, ['ls-tree', '-l', ref, '--', HOUSE_RULES_FILE]);
      return r.exitCode === 0 ? r.stdout : null;
    },
    readBlob: async (oid) => {
      const r = await git(checkout, ['cat-file', 'blob', oid]);
      if (r.exitCode !== 0) throw new Error(r.stderr.trim().slice(0, 200) || 'git cat-file blob failed');
      return r.stdout;
    },
  };
}

/** REVIEW.md on the head (`refs/review/head`), else on the base (`refs/review/base`); null when neither has one. */
export async function readHouseRules(
  checkout: string,
  g: HouseRulesGit = gitIn(checkout),
): Promise<HouseRules | null> {
  const at = async (ref: string) => {
    const out = await g.lsTree(ref);
    return out === null ? null : parseLsTreeEntry(out);
  };
  const [head, base] = await Promise.all([at('refs/review/head'), at('refs/review/base')]);
  const pick = head ?? base;
  if (!pick) return null;
  const changed = (head?.oid ?? null) !== (base?.oid ?? null);
  const source = head ? 'head' : 'base';
  if (pick.size > READ_LIMIT_BYTES)
    return {
      text: `[REVIEW.md is ${Math.ceil(pick.size / 1024)} KB, too large to read; it was not used.]`,
      source,
      bytes: pick.size,
      truncated: true,
      changed,
    };
  const raw = await g.readBlob(pick.oid);
  const shaped = shapeHouseRules(raw, pick.size);
  return { text: shaped.text, source, bytes: pick.size, truncated: shaped.truncated, changed };
}
