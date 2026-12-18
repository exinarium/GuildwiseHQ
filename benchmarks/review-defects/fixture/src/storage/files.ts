import path from 'node:path';
import { ForbiddenError, NotFoundError } from '../util/errors.ts';

export interface FileSystem {
  read(file: string): string | undefined;
  write(file: string, data: string): void;
}

export function memoryFileSystem(initial: Record<string, string> = {}): FileSystem & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: (file) => files.get(file),
    write: (file, data) => {
      files.set(file, data);
    },
  };
}

/** Joins the parts onto `base` and throws when the result is outside `base`. */
export function safeJoin(base: string, ...parts: string[]): string {
  const root = path.posix.resolve('/', base);
  const target = path.posix.resolve(root, ...parts);
  if (target !== root && !target.startsWith(`${root}/`)) throw new ForbiddenError('Path leaves the storage folder');
  return target;
}

export function saveExport(fs: FileSystem, base: string, shopId: string, name: string, data: string): string {
  const file = safeJoin(base, 'exports', shopId, name);
  fs.write(file, data);
  return file;
}

export function readExport(fs: FileSystem, base: string, shopId: string, name: string): string {
  const data = fs.read(safeJoin(base, 'exports', shopId, name));
  if (data === undefined) throw new NotFoundError(`No export named ${name}`);
  return data;
}
