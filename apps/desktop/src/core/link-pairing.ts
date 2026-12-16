import { desktopLinkServer, type PairResult, parseDesktopOpenUrl } from '@aom/shared';

/**
 * Pairing by the download link: the web page opens `guildwise://connect?server=…&token=…`, the system hands the link to
 * the app, and the app pairs its runner with the token through the runner's app API. The token stays in the main
 * process: the window only ever sees the host and the state below.
 */
export type LinkFailure = 'used' | 'expired' | 'unknown' | 'relink' | 'signed' | 'other';

export interface LinkView {
  /** The server's host name, for the words; never the token. */
  host: string;
  /** The server's origin (not a secret): fills the server field. */
  server: string;
  state: 'confirm' | 'waiting' | 'pairing' | 'failed' | 'already';
  reason?: LinkFailure;
}

export interface PendingLink {
  server: string;
  token: string;
}

/** The `guildwise://` link among command-line arguments (Windows and Linux hand it over that way); null when none. */
export function linkFromArgv(argv: readonly string[]): PendingLink | null {
  for (const a of argv) {
    if (!a.toLowerCase().startsWith('guildwise:')) continue;
    const p = parseDesktopOpenUrl(a);
    if (p) return p;
  }
  return null;
}

/** The servers the app connects to without asking: the build's default and its trusted list (comma separated). */
export function trustedServers(env: {
  GUILDWISE_DEFAULT_SERVER?: string;
  GUILDWISE_TRUSTED_SERVERS?: string;
}): string[] {
  const raw = [env.GUILDWISE_DEFAULT_SERVER ?? '', ...(env.GUILDWISE_TRUSTED_SERVERS ?? '').split(',')];
  const out = new Set<string>();
  for (const r of raw) {
    const s = desktopLinkServer(r.trim());
    if (s) out.add(s);
  }
  return [...out];
}

export const hostOf = (server: string): string => {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
};

/** Why the runner's pairing by link failed, in the app's terms (an older runner answers 400: unknown). */
export function linkFailure(r: PairResult): LinkFailure {
  if (r.error === 'pairing_link_refused') return r.reason ?? 'unknown';
  if (r.error === 'relink_refused') return 'relink';
  if (r.error === 'signed_runner_required') return 'signed';
  if (r.error === 'pairing_failed') return 'other';
  return 'unknown';
}

/** The Linux handler for `guildwise://` links (AppImage: written at start, then `xdg-mime default`). */
export const URL_HANDLER_DESKTOP_FILE = 'guildwise-url.desktop';
export function urlHandlerEntry(exe: string): string {
  const quoted = `"${exe.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Guildwise',
    `Exec=${quoted} %u`,
    'MimeType=x-scheme-handler/guildwise;',
    'NoDisplay=true',
    '',
  ].join('\n');
}
