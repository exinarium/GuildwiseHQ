import { z } from 'zod';
import { IsoTime } from './common.ts';
import { InstallerOsSchema } from './installer.ts';

/**
 * Pairing the desktop app by its download link. The Add workstation page mints a one-time link token (`gwpl_…`, 30
 * minutes, single use) for the signed-in user; the page opens `guildwise://connect?server=…&token=…` and the app hands the
 * token to its runner, which pairs with it instead of a typed code.
 */
export const PAIRING_LINK_TOKEN_PATTERN = /^gwpl_[A-Za-z0-9_-]{40,64}$/;
export const PAIRING_LINK_TOKEN_PREFIX = 'gwpl_';
export const DESKTOP_LINK_SCHEME = 'guildwise';

export const PairingLinkTokenSchema = z.string().regex(PAIRING_LINK_TOKEN_PATTERN);

/** Why a link token was refused (`401 pairing_link_refused`, `details.reason`). */
export const PairingLinkRefusalSchema = z.enum(['used', 'expired', 'unknown']);
export type PairingLinkRefusal = z.infer<typeof PairingLinkRefusalSchema>;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A server address the app accepts from a link: an https origin (http only for this computer), nothing after it. */
export function desktopLinkServer(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return u.origin;
  return null;
}

/** `guildwise://connect?server=<origin>&token=<token>`: what the page opens for the app. */
export function buildDesktopOpenUrl(input: { server: string; token: string }): string {
  const q = new URLSearchParams({ server: input.server, token: input.token });
  return `${DESKTOP_LINK_SCHEME}://connect?${q.toString()}`;
}

/** The server and token of a `guildwise://connect` link; null for anything else. */
export function parseDesktopOpenUrl(raw: string): { server: string; token: string } | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== `${DESKTOP_LINK_SCHEME}:`) return null;
  // `guildwise://connect?…` parses with host `connect`; `guildwise:connect?…` with path `connect`
  const target = u.host || u.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  if (target !== 'connect' || (u.host && u.pathname !== '' && u.pathname !== '/')) return null;
  const server = desktopLinkServer(u.searchParams.get('server') ?? '');
  const token = u.searchParams.get('token') ?? '';
  if (!server || !PAIRING_LINK_TOKEN_PATTERN.test(token)) return null;
  return { server, token };
}

/** `POST /api/workstations/desktop-links`: mint a download link for the desktop app. */
export const CreateDesktopLinkRequestSchema = z.object({
  os: InstallerOsSchema,
  name: z.string().trim().max(80).optional(),
});
export type CreateDesktopLinkRequest = z.infer<typeof CreateDesktopLinkRequestSchema>;

export const DesktopReleaseInfoSchema = z.object({
  version: z.string(),
  size: z.number().int().nonnegative(),
});

export const DesktopLinkSessionSchema = z.object({
  /** The installer session (`GET /api/workstations/installers/:id` follows it). */
  id: z.uuid(),
  os: InstallerOsSchema,
  expiresAt: IsoTime,
  /** `/desktop/download/<os>?token=…`: the download; it never spends the token. */
  downloadUrl: z.string(),
  /** `guildwise://connect?server=…&token=…`: opens the installed app. */
  openUrl: z.string(),
  release: DesktopReleaseInfoSchema.nullable(),
  /** The fallback: an ordinary pairing code made with the link (same 30 minutes); one of the two pairs, once. */
  code: z.object({ code: z.string(), expiresAt: IsoTime }),
});
export type DesktopLinkSession = z.infer<typeof DesktopLinkSessionSchema>;

/** `GET /api/desktop/release/:os` (public): whether the server offers the desktop app for a system. */
export const DesktopReleaseResponseSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  size: z.number().int().nonnegative().nullable(),
  /** True for a release from the signed manifest; false for a hand-made test build (`latest.json`). */
  verified: z.boolean().optional(),
  fileName: z.string().nullable().optional(),
  sha256: z.string().nullable().optional(),
  /**
   * The offered file carries the system's code signature (Windows Authenticode, macOS Developer ID), from the signed
   * manifest. False, or missing, for a file without a signing record (a test build, an older server): treat as unsigned.
   */
  signed: z.boolean().optional(),
  /** The platform administrator paused runner and app updates. */
  autoUpdatePaused: z.boolean().optional(),
  /** What else can be downloaded for this system (Linux: deb or rpm, x64 or Arm). */
  choices: z
    .array(
      z.object({
        arch: z.enum(['x64', 'arm64', 'universal']),
        kind: z.enum(['nsis', 'dmg', 'mac-zip', 'deb', 'rpm', 'legacy']),
        size: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});
export type DesktopReleaseResponse = z.infer<typeof DesktopReleaseResponseSchema>;
