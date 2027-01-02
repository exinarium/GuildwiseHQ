import { readFileSync, statSync } from 'node:fs';
import { type FoundSignIn, FoundSignInSchema } from '@aom/shared';
import type { Executor } from '../toolchain/exec.ts';

/**
 * "Found on this computer": a sign-in of the logged-in user to Claude Code or Codex, offered as "Use this" on the AI screen.
 * Only facts cross (provider, e-mail, plan, time): never a token, a key or a path. Choosing "Use this" never copies the
 * user's login; it starts the provider's own login for the runner (`ai-connect.ts`).
 *
 * - `current` runner-user mode: the runner is the user, so it asks the CLIs (`claude auth status --json`,
 *   `codex login status`). It never opens a credential file.
 * - `dedicated` mode: the runner is another OS user and cannot see the user's home. A process that runs as the user (the
 *   terminal installer now, the Guildwise app later) writes the hint file `<runner data>/found-sign-ins.json`; the runner
 *   reads it as untrusted input.
 */

export type FoundProvider = 'claude-code' | 'codex';
export const FOUND_PROVIDERS: readonly FoundProvider[] = ['claude-code', 'codex'];
export type FoundSignIns = Partial<Record<FoundProvider, FoundSignIn>>;

/** The hint file name, in the runner's data folder. */
export const FOUND_HINT_FILE = 'found-sign-ins.json';
/** Limits on the hint file (it is written by another process). */
export const FOUND_HINT_MAX_BYTES = 4096;
export const FOUND_HINT_MAX_ENTRIES = 4;
export const FOUND_HINT_MAX_AGE_DAYS = 30;

const CONTROL_RE = /[\p{Cc}\p{Cf}]/gu;

/** A short, printable label, or undefined. */
function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(CONTROL_RE, '').trim();
  if (!s || s.length > max) return undefined;
  return s;
}

/**
 * Reads the hint file. Untrusted: at most 4 KB and 4 entries, a known provider, a label of at most 120 printable
 * characters, a plan of at most 60, entries older than 30 days dropped, any other field ignored. Anything wrong: nothing
 * found (the screen then offers the normal sign-in).
 */
export function readFoundHint(file: string, now: Date): FoundSignIns {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > FOUND_HINT_MAX_BYTES) return {};
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { found?: unknown }).found)
        ? (raw as { found: unknown[] }).found
        : [];
    const out: FoundSignIns = {};
    for (const e of list.slice(0, FOUND_HINT_MAX_ENTRIES)) {
      if (!e || typeof e !== 'object') continue;
      const o = e as Record<string, unknown>;
      const provider = o.provider;
      if (provider !== 'claude-code' && provider !== 'codex') continue;
      const at = typeof o.checkedAt === 'string' ? Date.parse(o.checkedAt) : Number.NaN;
      if (!Number.isFinite(at)) continue;
      if (now.getTime() - at > FOUND_HINT_MAX_AGE_DAYS * 86_400_000) continue;
      const source = o.source === 'app' ? 'app' : 'installer';
      const label = cleanText(o.label, 120);
      const plan = cleanText(o.plan, 60);
      const parsed = FoundSignInSchema.safeParse({
        ...(label ? { label } : {}),
        ...(plan ? { plan } : {}),
        source,
        checkedAt: new Date(at).toISOString(),
      });
      if (parsed.success && !out[provider]) out[provider] = parsed.data;
    }
    return out;
  } catch {
    return {};
  }
}

/** The environment the status commands get: the user's own, minus anything that would stand in for the login. */
export function statusEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const drop = new Set([
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'OPENAI_API_KEY',
  ]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !drop.has(k)) env[k] = v;
  return env;
}

/**
 * `current` mode: asks the CLIs, as this user, whether a sign-in exists. Never reads a credential file. A CLI that is
 * missing, fails, or says it is not signed in: nothing found for it.
 */
export async function detectOwnSignIns(
  exec: Executor,
  bins: { claude?: string | undefined; codex?: string | undefined },
  now: Date,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<FoundSignIns> {
  const out: FoundSignIns = {};
  const env = statusEnv(baseEnv);
  const checkedAt = now.toISOString();
  if (bins.claude) {
    const r = await exec.run(bins.claude, ['auth', 'status', '--json'], {
      timeoutMs: 15_000,
      env,
      exactEnv: true,
    });
    if (r.exitCode === 0) {
      try {
        const j = JSON.parse(r.stdout) as { loggedIn?: unknown; email?: unknown; subscriptionType?: unknown };
        if (j.loggedIn === true) {
          const label = cleanText(j.email, 120);
          const plan = cleanText(j.subscriptionType, 60);
          out['claude-code'] = {
            ...(label ? { label } : {}),
            ...(plan ? { plan } : {}),
            source: 'runner',
            checkedAt,
          };
        }
      } catch {
        // not JSON: nothing found
      }
    }
  }
  if (bins.codex) {
    const r = await exec.run(bins.codex, ['login', 'status'], { timeoutMs: 15_000, env, exactEnv: true });
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.exitCode === 0 && /logged in/i.test(text) && !/not logged in/i.test(text))
      out.codex = { source: 'runner', checkedAt };
  }
  return out;
}
