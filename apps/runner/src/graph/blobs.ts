import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import type { TreeEntry } from './types.ts';

/**
 * The parts of reading a repository that run in the graph worker process (src/graph/worker.ts): parsing the `git ls-tree`
 * text the runner already read, and the `git cat-file --batch` reader. Nothing here may import `git/git.ts`: its guards
 * depend on state that only the runner process has, so every `git()` call stays in the runner (src/graph/gitio.ts).
 */

/** Every blob in the output of `git ls-tree -r -z -l --full-tree <commit>` (symlinks and submodules left out) with its size. */
export function parseTree(stdout: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of stdout.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(/\s+/);
    const [mode, type, blob, size] = meta;
    if (type !== 'blob' || mode === '120000' || !blob) continue;
    out.push({ path: rec.slice(tab + 1), blob, size: Number(size) || 0 });
  }
  return out;
}

/** A long-running `git cat-file --batch`: blobs are read one request at a time over one process. */
export class BlobReader {
  private child: ChildProcessWithoutNullStreams;
  private buf = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private ended = false;

  constructor(repoPath: string) {
    this.child = spawn('git', hardenedGitArgs(['cat-file', '--batch']), {
      cwd: repoPath,
      env: { ...process.env, ...GIT_HARDEN_ENV },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.waiter?.();
    });
    this.child.on('close', () => {
      this.ended = true;
      this.waiter?.();
    });
    this.child.on('error', () => {
      this.ended = true;
      this.waiter?.();
    });
    this.child.stdin.on('error', () => undefined);
    this.child.stderr.on('data', () => undefined);
  }

  private async need(pred: () => boolean): Promise<boolean> {
    while (!pred()) {
      if (this.ended) return false;
      await new Promise<void>((res) => {
        this.waiter = () => {
          this.waiter = null;
          res();
        };
      });
    }
    return true;
  }

  /** The blob's bytes, or null when it is missing. */
  read(blob: string): Promise<Buffer | null> {
    const run = async (): Promise<Buffer | null> => {
      this.child.stdin.write(`${blob}\n`);
      if (!(await this.need(() => this.buf.includes(0x0a)))) return null;
      const nl = this.buf.indexOf(0x0a);
      const header = this.buf.subarray(0, nl).toString('utf8');
      const m = /^[0-9a-f]+ \w+ (\d+)$/.exec(header);
      if (!m) {
        this.buf = this.buf.subarray(nl + 1);
        return null; // "<sha> missing"
      }
      const size = Number(m[1]);
      if (!(await this.need(() => this.buf.length >= nl + 1 + size + 1))) return null;
      const body = Buffer.from(this.buf.subarray(nl + 1, nl + 1 + size));
      this.buf = this.buf.subarray(nl + 1 + size + 1);
      return body;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  close(): void {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // already gone
    }
  }
}

/** True when the buffer is probably binary (a NUL byte in the first 8 KB). */
export const looksBinary = (b: Buffer): boolean => b.subarray(0, 8192).includes(0);
