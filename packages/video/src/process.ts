import { spawn } from 'node:child_process';
import { basename } from 'node:path';

/** A process that exited with an error (non-zero code or a signal); `stderr` is the tail of what it wrote. */
export class ProcessError extends Error {
  constructor(
    readonly bin: string,
    readonly code: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly stderr: string,
  ) {
    super(`${basename(bin)} exited ${code ?? signal}`);
    this.name = 'ProcessError';
  }
}

export interface RunProcessOptions {
  cwd?: string;
  /** Written to stdin, then stdin is closed (Kokoro reads the text there). */
  input?: string;
  /** 'pipe' keeps only the last `tailBytes`, so a chatty process never grows memory. */
  stdout?: 'ignore' | 'pipe';
  stderr?: 'ignore' | 'pipe' | 'inherit';
  tailBytes?: number;
  /** Kills the process (SIGKILL) after this many ms; it then rejects like any failed exit. */
  timeoutMs?: number;
}

const DEFAULT_TAIL = 64 * 1024;

/** Keeps the last `max` bytes of what it is given. */
export function tail(max: number) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk: Buffer) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > max) buf = buf.subarray(buf.length - max);
    },
    text: () => buf.toString('utf8'),
  };
}

/**
 * Runs a process without blocking the event loop (no shell). Resolves on exit code 0, rejects with a `ProcessError`
 * otherwise (or with the spawn error, for example ENOENT).
 */
export function runProcess(
  bin: string,
  args: string[],
  o: RunProcessOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const max = o.tailBytes ?? DEFAULT_TAIL;
    const outMode = o.stdout ?? 'ignore';
    const errMode = o.stderr ?? 'ignore';
    const child = spawn(bin, args, {
      cwd: o.cwd,
      stdio: [o.input === undefined ? 'ignore' : 'pipe', outMode, errMode],
    });
    const out = tail(max);
    const err = tail(max);
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    const timer = o.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), o.timeoutMs) : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    if (o.input !== undefined && child.stdin) {
      // EPIPE when the child exits before it read everything: the exit code reports the failure
      child.stdin.on('error', () => {});
      child.stdin.end(o.input);
    }
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout: out.text(), stderr: err.text() });
      else reject(new ProcessError(bin, code, signal, err.text()));
    });
  });
}
