import { statSync } from 'node:fs';
import { join } from 'node:path';
import { type BoxLevel, boxConfigDir } from '../src/box/config-dir.ts';

/**
 * GWP-665: the two AWS file variables the box's tool pins point at the runner's own empty file (`box/tool-pins.ts`). They
 * hold no credential, so the Bedrock guard tests may allow exactly these names, and only with that file.
 */
export const AWS_PIN_FILE_KEYS: readonly string[] = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE'];

/**
 * The runner's empty file of a DevOps box: `<configDir>.ro/tools/empty`, computed from the box's own inputs (never read from
 * the environment the test is checking).
 */
export function boxEmptyFile(agentDir: string, level: BoxLevel, requestId: string): string {
  return join(`${boxConfigDir(agentDir, level, requestId)}.ro`, 'tools', 'empty');
}

/** Size in bytes of a regular file on disk, or undefined when it is missing or not a regular file. */
export function sizeOnDisk(path: string): number | undefined {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The credential variables the guard refuses: every name `credKey` matches. The one exception is exactly AWS_CONFIG_FILE and
 * AWS_SHARED_CREDENTIALS_FILE, and only when the value is `emptyFile` itself and that file is empty (`sizeOf` is 0). Any other
 * value, a non-empty or missing runner file, or any other name stays refused.
 */
export function refusedCredentialKeys(
  env: Record<string, string | undefined>,
  credKey: RegExp,
  emptyFile: string,
  sizeOf: (path: string) => number | undefined,
): string[] {
  const runnerEmpty = sizeOf(emptyFile) === 0;
  return Object.keys(env).filter(
    (k) => credKey.test(k) && !(AWS_PIN_FILE_KEYS.includes(k) && env[k] === emptyFile && runnerEmpty),
  );
}
