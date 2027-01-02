import { redactSecrets } from '../secrets/redact.ts';
import { cleanTerminal } from './terminal.ts';

/** The page and the installer show a failed sign-in's sentence cut to this length (`LoginSession.end`). */
export const FAILURE_LIMIT = 300;

const LINE_MAX = 120;
/** A wrapped piece of a token (or another long secret) on its own line: no spaces, token characters only. */
const TOKEN_PIECE = /^[A-Za-z0-9_-]{16,}$/;

/** The last meaningful lines a login CLI printed, with links, token pieces and secrets removed. */
export function relevantOutput(text: string, lines = 2): string[] {
  const kept: string[] = [];
  for (const raw of cleanTerminal(text).split('\n').reverse()) {
    if (kept.length >= lines) break;
    const line = raw.trim();
    if (!/[A-Za-z0-9]/.test(line) || TOKEN_PIECE.test(line)) continue;
    const clean = redactSecrets(line.replace(/https?:\/\/\S+/g, '(link)'))
      .replace(/sk-ant-[A-Za-z0-9_*-]*/g, '***')
      .trim();
    if (!/[A-Za-z0-9]/.test(clean.replace(/\*\*\*|\(link\)/g, ''))) continue;
    kept.unshift(clean.length > LINE_MAX ? `${clean.slice(0, LINE_MAX - 1)}…` : clean);
  }
  return kept;
}

/**
 * Why a login CLI ended, in words: "claude setup-token stopped (exit code 1): script: tcgetattr/ioctl: Operation not
 * supported on socket". The output part is the last two meaningful lines, never a token, a code or a link.
 */
export function exitReason(r: {
  what: string;
  exitCode: number | null;
  signal?: string | undefined;
  text: string;
}): string {
  const how = r.signal
    ? `stopped by ${r.signal}`
    : r.exitCode === 0
      ? 'ended without printing a token'
      : r.exitCode === null
        ? 'stopped'
        : `stopped (exit code ${r.exitCode})`;
  const said = relevantOutput(r.text);
  return `${r.what} ${how}: ${said.length > 0 ? said.join(' / ') : 'it printed nothing'}`;
}

/** The one next step that works on this platform when a Claude sign-in fails: make a token by hand and paste it. */
export function claudeNextStep(platform: NodeJS.Platform = process.platform): string {
  const where = platform === 'darwin' ? 'Terminal' : platform === 'win32' ? 'PowerShell' : 'a terminal';
  return `Next: open ${where}, run \`claude setup-token\`, then paste the token under "A token made elsewhere" on the AI sign-in page.`;
}

/** `reason` and `next`, with the reason cut so the whole fits in `limit` characters and the next step is kept whole. */
export function failureMessage(reason: string, next: string, limit = FAILURE_LIMIT): string {
  const room = limit - next.length - 1;
  const r = reason.length > room ? `${reason.slice(0, Math.max(0, room - 2))}….` : reason;
  return `${r} ${next}`;
}
