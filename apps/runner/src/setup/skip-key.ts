/** Watches the keyboard for the skip key (S) while a sign-in waits. */
export interface SkipWatch {
  /** Resolves when S is pressed; never resolves without a keyboard. */
  readonly pressed: Promise<void>;
  /** Stops watching and gives the terminal back (raw mode off), so a prompt can read a line and the process can exit. */
  stop(): void;
}

/** The part of a TTY input stream the watch uses (process.stdin; a fake in tests). */
export interface SkipKeyInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

const CTRL_C = '\x03';

/**
 * S (either case), one key press without Enter. In raw mode Ctrl+C arrives as a byte, not a signal: it turns raw mode off
 * and exits with 130, so Ctrl+C still stops the installation. Raw mode is turned off on every path (S, stop, Ctrl+C and
 * the process exiting).
 */
export function terminalSkipWatch(
  input: SkipKeyInput = process.stdin,
  exit: (code: number) => void = (code) => process.exit(code),
): SkipWatch {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return { pressed: new Promise<void>(() => {}), stop: () => {} };
  }
  let done = false;
  let resolvePressed: () => void = () => {};
  const pressed = new Promise<void>((r) => {
    resolvePressed = r;
  });
  const rawOff = (): void => {
    try {
      input.setRawMode?.(false);
    } catch {
      // the terminal is already gone
    }
  };
  const stop = (): void => {
    if (done) return;
    done = true;
    input.off('data', onData);
    rawOff();
    input.pause();
    process.off('exit', rawOff);
  };
  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.includes(CTRL_C)) {
      stop();
      exit(130);
      return;
    }
    if (/[sS]/.test(text)) {
      stop();
      resolvePressed();
    }
  };
  process.on('exit', rawOff);
  input.setRawMode(true);
  input.on('data', onData);
  input.resume();
  return { pressed, stop };
}
