/** One line of a unified diff, with the file it belongs to and its line number in the new version of that file. */
export interface DiffRow {
  /** The original diff line. */
  text: string;
  /** `header`: any line outside a hunk; `hunk`: an `@@` line; `meta`: "\ No newline at end of file". */
  type: 'header' | 'hunk' | 'add' | 'context' | 'del' | 'meta';
  /** The new-file path; null for a deleted file or before the first `+++` line. */
  path: string | null;
  /** Set for `add` and `context` rows only. */
  newLine: number | null;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Walks a unified diff (`git diff`). Each hunk is counted from the line counts in its `@@` header, so an added line
 * whose text starts with `++ ` (shown as `+++ …`) stays a hunk line and is never read as a file header.
 */
export function walkDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let path: string | null = null;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = text[0];
      if (c === '+') {
        rows.push({ text, type: 'add', path, newLine: path === null ? null : next });
        next++;
        newLeft--;
        continue;
      }
      if (c === ' ' || (text === '' && oldLeft > 0 && newLeft > 0)) {
        rows.push({ text, type: 'context', path, newLine: path === null ? null : next });
        next++;
        oldLeft--;
        newLeft--;
        continue;
      }
      if (c === '-') {
        rows.push({ text, type: 'del', path, newLine: null });
        oldLeft--;
        continue;
      }
      if (c === '\\') {
        rows.push({ text, type: 'meta', path, newLine: null });
        continue;
      }
      // anything else ends the hunk early
      oldLeft = 0;
      newLeft = 0;
    }
    // "\ No newline at end of file" directly after the last line of a hunk
    if (text.startsWith('\\')) {
      rows.push({ text, type: 'meta', path, newLine: null });
      continue;
    }
    const h = HUNK.exec(text);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      next = Number(h[2]);
      newLeft = h[3] === undefined ? 1 : Number(h[3]);
      rows.push({ text, type: 'hunk', path, newLine: null });
      continue;
    }
    if (text.startsWith('diff --git ')) path = null;
    else if (text.startsWith('+++ ')) {
      const p = text.slice(4).trim();
      path = p === '/dev/null' ? null : p.startsWith('b/') ? p.slice(2) : p;
    }
    rows.push({ text, type: 'header', path, newLine: null });
  }
  return rows;
}

/** Added and context lines of the new file, per path: the lines a review comment can be attached to. */
export function anchoredLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const row of walkDiff(diff)) {
    if (row.path === null) continue;
    let file = out.get(row.path);
    if (row.type === 'header' && row.text.startsWith('+++ ') && !file) {
      file = new Set<number>();
      out.set(row.path, file);
    }
    if (file && row.newLine !== null) file.add(row.newLine);
  }
  return out;
}

const BLANK = ' '.repeat(6);

/**
 * The diff as the reviewer reads it: each added or context line of a hunk starts with its line number in the new
 * file, then ` | `; removed and "\ No newline" lines get a blank column. File headers and `@@` lines are unchanged.
 */
export function numberDiffForReviewer(diff: string): string {
  return walkDiff(diff)
    .map((r) => {
      if (r.type === 'add' || r.type === 'context')
        return `${r.newLine === null ? BLANK : String(r.newLine).padStart(6)} | ${r.text}`;
      if (r.type === 'del' || r.type === 'meta') return `${BLANK} | ${r.text}`;
      return r.text;
    })
    .join('\n');
}
