export interface BuiltApp {
  app: string;
  dir: string;
  files: string[];
}
export interface AppBuildState {
  app: string;
  dir: string;
  state: 'current' | 'missing' | 'stale';
  detail?: string;
}
export type FreshBuild =
  | { state: 'current' }
  | { state: 'built'; apps: string[]; ms: number }
  | { state: 'stop'; line: string };

export const BUILT_APPS: BuiltApp[];
export const STAMP_FILE: string;
export const BUILD_COMMAND: string;
export function sourceKey(root: string): { commit: string; key: string } | null;
export function installedLockfile(root: string): { ok: true } | { ok: false; line: string };
export function buildState(root: string, key: string): AppBuildState[];
export function runBuild(root: string): void;
export function ensureFreshBuild(
  root: string,
  opts?: { build?: ((root: string) => void) | false },
): FreshBuild;
export function writeStamp(appDir: string, root: string): boolean;
