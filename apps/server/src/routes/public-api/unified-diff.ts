import { PUBLIC_DIFF_FILES_MAX, PUBLIC_PATCH_MAX, type PublicDiff } from '@aom/shared';

/** Parses a stored unified patch (`diff --git` sections) into per-file entries. Pure. */
export function parseUnifiedDiff(
  body: string,
  withPatch: boolean,
): { files: PublicDiff['files']; filesTruncated: boolean } {
  const sections: string[] = [];
  let cur: string[] | null = null;
  for (const line of body.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (cur) sections.push(cur.join('\n'));
      cur = [line];
    } else if (cur) cur.push(line);
  }
  if (cur) sections.push(cur.join('\n'));
  const files: PublicDiff['files'] = [];
  for (const sec of sections.slice(0, PUBLIC_DIFF_FILES_MAX)) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/m.exec(sec.split('\n')[0] ?? '');
    const path = head?.[2] ?? head?.[1] ?? '';
    let additions = 0;
    let deletions = 0;
    let inHunk = false;
    for (const l of sec.split('\n')) {
      if (l.startsWith('@@')) inHunk = true;
      else if (inHunk && l.startsWith('+')) additions++;
      else if (inHunk && l.startsWith('-')) deletions++;
    }
    const f: PublicDiff['files'][number] = { path, additions, deletions };
    if (withPatch) {
      f.patch = sec.length > PUBLIC_PATCH_MAX ? sec.slice(0, PUBLIC_PATCH_MAX) : sec;
      if (sec.length > PUBLIC_PATCH_MAX) f.patchTruncated = true;
    }
    files.push(f);
  }
  return { files, filesTruncated: sections.length > PUBLIC_DIFF_FILES_MAX };
}
