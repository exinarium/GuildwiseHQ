import {
  DESKTOP_MANIFEST_FILE,
  DESKTOP_MANIFEST_MAX_BYTES,
  DESKTOP_MINISIG_FILE,
  DESKTOP_MINISIG_MAX_BYTES,
  DESKTOP_UPDATES_PAUSED_HEADER,
  type DesktopReleaseManifest,
  DesktopReleaseManifestSchema,
  desktopTrustedComment,
} from '@aom/shared';
import { verifyMinisign } from '@aom/shared/minisign';

/** The release files on the server the app is paired with. */
export const desktopReleaseUrl = (server: string, file: string): string =>
  `${server.replace(/\/+$/, '')}/api/desktop/releases/${encodeURIComponent(file)}`;

export type ManifestResult =
  | { ok: true; manifest: DesktopReleaseManifest; paused: boolean }
  | { ok: false; reason: 'unreachable' | 'missing_signature' | 'bad_signature' | 'bad_manifest' };

export type Fetch = (url: string) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

async function body(
  fetchFn: Fetch,
  url: string,
  max: number,
): Promise<{ status: number; bytes: Buffer; paused: boolean } | null> {
  try {
    const r = await fetchFn(url);
    const bytes = Buffer.from(await r.arrayBuffer());
    if (bytes.length > max) return { status: 413, bytes: Buffer.alloc(0), paused: false };
    return { status: r.status, bytes, paused: r.headers.get(DESKTOP_UPDATES_PAUSED_HEADER) === 'true' };
  } catch {
    return null;
  }
}

/**
 * The server's desktop manifest, accepted only when the minisign signature verifies with the compiled-in key and the
 * trusted comment is `guildwise-desktop <version>` (a runner manifest signature never passes).
 */
export async function fetchSignedManifest(
  server: string,
  pubkey: string,
  fetchFn: Fetch,
): Promise<ManifestResult> {
  const m = await body(fetchFn, desktopReleaseUrl(server, DESKTOP_MANIFEST_FILE), DESKTOP_MANIFEST_MAX_BYTES);
  if (!m || m.status >= 500) return { ok: false, reason: 'unreachable' };
  if (m.status !== 200) return { ok: false, reason: 'bad_manifest' };
  const s = await body(fetchFn, desktopReleaseUrl(server, DESKTOP_MINISIG_FILE), DESKTOP_MINISIG_MAX_BYTES);
  if (!s || s.status >= 500) return { ok: false, reason: 'unreachable' };
  if (s.status !== 200 || s.bytes.length === 0) return { ok: false, reason: 'missing_signature' };
  const sig = verifyMinisign(m.bytes, s.bytes.toString('utf8'), pubkey);
  if (!sig.ok) return { ok: false, reason: 'bad_signature' };
  let manifest: DesktopReleaseManifest;
  try {
    const parsed = DesktopReleaseManifestSchema.safeParse(JSON.parse(m.bytes.toString('utf8')));
    if (!parsed.success) return { ok: false, reason: 'bad_manifest' };
    manifest = parsed.data;
  } catch {
    return { ok: false, reason: 'bad_manifest' };
  }
  if (sig.trustedComment !== desktopTrustedComment(manifest.version))
    return { ok: false, reason: 'bad_signature' };
  return { ok: true, manifest, paused: m.paused };
}
