import { GAME_UPLOAD_LIMITS, gameRefusalSentence } from '@aom/shared';

/** A chosen or dropped file with the path it had inside its folder (the file name when it came alone). */
export type PickedFile = { file: File; path: string };

/** Files from an `<input type="file">` (a folder input gives each file its `webkitRelativePath`). */
export const fromInput = (list: FileList | File[]): PickedFile[] =>
  [...list].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

type Entry = {
  isFile: boolean;
  isDirectory: boolean;
  fullPath: string;
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (e: Entry[]) => void, fail: (e: unknown) => void) => void };
};

async function walk(entry: Entry, out: PickedFile[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, fail) => entry.file?.(ok, fail));
    out.push({ file, path: entry.fullPath.replace(/^\//, '') });
    return;
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    // readEntries answers in batches: call it until it returns nothing.
    for (;;) {
      const batch = await new Promise<Entry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (batch.length === 0) break;
      for (const e of batch) await walk(e, out);
    }
  }
}

/** Files from a drop: folders are walked so every file keeps its path inside the dropped folder. */
export async function fromDrop(data: DataTransfer): Promise<PickedFile[]> {
  const entries = [...data.items]
    .map((i) => (i as { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.() ?? null)
    .filter((e): e is Entry => e !== null);
  if (entries.length === 0) return fromInput(data.files);
  const out: PickedFile[] = [];
  for (const e of entries) await walk(e, out);
  return out;
}

/** The sentence for a file too big to send (the server would refuse it with the same words). */
export const tooLarge = (f: File): string | null =>
  f.size > GAME_UPLOAD_LIMITS.maxFileBytes ? gameRefusalSentence('file_too_large') : null;
