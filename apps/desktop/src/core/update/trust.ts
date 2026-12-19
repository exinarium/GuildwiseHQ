import { isPlaceholderReleaseKey, OFFICIAL_RUNNER_RELEASE_PUBKEY } from '@aom/shared';

declare const __GUILDWISE_DESKTOP_RELEASE_PUBKEY__: string | undefined;
declare const __GUILDWISE_DESKTOP_VERSION__: string | undefined;

/**
 * The key the app trusts for its updates: the official release key, or the one given at build time
 * (`GUILDWISE_DESKTOP_RELEASE_PUBKEY`, for test builds signed with a test key). Null while it is the placeholder:
 * updates are then off.
 */
export function desktopReleasePubkey(
  built: string | undefined = typeof __GUILDWISE_DESKTOP_RELEASE_PUBKEY__ === 'string'
    ? __GUILDWISE_DESKTOP_RELEASE_PUBKEY__
    : undefined,
  official: string = OFFICIAL_RUNNER_RELEASE_PUBKEY,
): string | null {
  const key = built?.trim() || official;
  return isPlaceholderReleaseKey(key) ? null : key;
}

/** The app's version, from package.json at build time. */
export const DESKTOP_VERSION: string =
  typeof __GUILDWISE_DESKTOP_VERSION__ === 'string' ? __GUILDWISE_DESKTOP_VERSION__ : '0.0.0';
