import { sha256Hex } from '../graph/sha256.ts';

/**
 * The identity of an environment problem ("the test Postgres on 127.0.0.1:5433 ran out of shared memory"): the same
 * target and the same failure, whoever asks and however they word it. Cards that hit the same problem share one Desk
 * question and one answer.
 */
export interface EnvironmentProblem {
  /** `env:<workstation>:<target>:<signature>` */
  key: string;
  target: string;
  signature: string;
}

/** Ordered, most specific first. */
const SIGNATURES: ReadonlyArray<[string, RegExp]> = [
  [
    'shm_exhausted',
    /could not resize shared memory segment|shared memory (?:segment )?resiz|\/dev\/shm[^\n]{0,80}no space/i,
  ],
  ['disk_full', /no space left on device/i],
  ['conn_refused', /econnrefused|connection refused/i],
  ['auth_failed', /password authentication failed/i],
  ['db_missing', /database\s+["'][^"']+["']\s+does not exist/i],
  ['timeout', /etimedout|timed out/i],
];

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '[::1]']);

const FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'md',
  'sql',
  'yml',
  'yaml',
  'toml',
  'cs',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'rb',
  'php',
  'sh',
  'css',
  'scss',
  'html',
  'vue',
  'svelte',
  'c',
  'h',
  'cpp',
  'hpp',
  'txt',
  'lock',
  'xml',
  'csproj',
  'sln',
]);

function targetOf(text: string): string | undefined {
  const m =
    /(?<![\w.-])((?:\d{1,3}(?:\.\d{1,3}){3})|(?:\[::1\])|(?:[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*)):(\d{2,5})(?!\d)/i.exec(
      text,
    );
  if (!m?.[1] || !m[2]) return undefined;
  const host = m[1].toLowerCase();
  const last = host.split('.').pop() ?? '';
  if (!/^\d+$/.test(last) && FILE_EXTENSIONS.has(last)) return undefined; // "testing.ts:468" is a file, not a host
  return `${LOOPBACK.has(host) ? '127.0.0.1' : host}:${m[2]}`;
}

function signatureOf(text: string): string | undefined {
  for (const [name, re] of SIGNATURES) if (re.test(text)) return name;
  const quoted = /(?:"([^"\n]{12,})"|'([^'\n]{12,})')/.exec(text);
  const raw = quoted?.[1] ?? quoted?.[2];
  if (!raw) return undefined;
  const norm = raw
    .toLowerCase()
    .replace(/(?:\/[\w.-]+){2,}/g, '')
    .replace(/\b[0-9a-f]{8,}\b/g, '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!norm) return undefined;
  return `err_${sha256Hex(norm).slice(0, 8)}`;
}

/** null: no confident key (needs both a target and a signature). */
export function environmentProblemOf(text: string, workstationId: string): EnvironmentProblem | null {
  // a handoff check that timed out on an overloaded workstation (GWP-744): one problem per workstation, whatever the check
  if (/the machine was overloaded/i.test(text))
    return {
      key: `env:${workstationId}:machine:overloaded`,
      target: 'machine',
      signature: 'machine_overloaded',
    };
  const target = targetOf(text);
  if (!target) return null;
  const signature = signatureOf(text);
  if (!signature) return null;
  return { key: `env:${workstationId}:${target}:${signature}`, target, signature };
}

/** The two fixed options of an environment question; their ids are stable. */
export const ENV_OPTION_FIXED = 'env-fixed';
export const ENV_OPTION_DEVOPS = 'env-devops';
