import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SignOffDetection {
  required: boolean;
  /** What asked for the sign-off, for the notice on the desk. */
  reason?: string;
}

const DCO_TEXT = /Developer Certificate of Origin|Signed-off-by/i;

/** Where the repository's files are read from: a checkout, or a commit of a git repository. */
export interface FileReader {
  read(path: string): Promise<string | null>;
  /** Names in a directory (`.github/workflows`); empty when there is none. */
  list(path: string): Promise<string[]>;
}

const fsReader = (dir: string): FileReader => ({
  async read(path) {
    try {
      return await readFile(join(dir, path), 'utf8');
    } catch {
      return null;
    }
  },
  async list(path) {
    try {
      return await readdir(join(dir, path));
    } catch {
      return [];
    }
  },
});

/**
 * Whether the repository at `dir` (a checkout) asks for a Developer Certificate of Origin sign-off: a DCO bot
 * configuration, a CI workflow that checks for `Signed-off-by`, or a contributing guide that names the DCO.
 */
export async function detectSignOff(source: string | FileReader): Promise<SignOffDetection> {
  const fs = typeof source === 'string' ? fsReader(source) : source;
  const read = (p: string) => fs.read(p);
  if ((await read('.github/dco.yml')) !== null) return { required: true, reason: '.github/dco.yml' };
  const names = (await fs.list('.github/workflows')).filter((n) => /\.ya?ml$/i.test(n)).sort();
  for (const n of names) {
    const text = await read(`.github/workflows/${n}`);
    if (text !== null && /Signed-off-by/i.test(text))
      return { required: true, reason: `.github/workflows/${n}` };
  }
  const gitlab = await read('.gitlab-ci.yml');
  if (gitlab !== null && /Signed-off-by/i.test(gitlab)) return { required: true, reason: '.gitlab-ci.yml' };
  for (const f of ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md']) {
    const text = await read(f);
    if (text !== null && DCO_TEXT.test(text)) return { required: true, reason: f };
  }
  return { required: false };
}
