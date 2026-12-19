import type { PendingLink } from './link-pairing.ts';
import type { WinSetupState } from './windows-setup.ts';

/**
 * Windows setup's saved state across the one restart (%LOCALAPPDATA%\Guildwise\setup-state.json). The download link's
 * token is kept only while the resume entry is armed, and only encrypted for this Windows user (Electron safeStorage,
 * DPAPI). Without encryption it is not kept at all, and the pairing code is the way on after the restart.
 */
export interface SetupStateStore {
  read(): string | null;
  write(text: string): void;
  remove(): void;
}

export interface LinkCrypto {
  available(): boolean;
  /** base64 of the encrypted text */
  encrypt(text: string): string;
  decrypt(base64: string): string;
}

interface SavedFile {
  version: 1;
  state: WinSetupState;
  /** The server setup was started for (no secret). */
  server: string;
  pendingLink?: string;
}

/** Saves the setup state; the link only when the resume entry is armed and encryption is there. */
export function saveSetupState(
  store: SetupStateStore,
  crypto: LinkCrypto,
  state: WinSetupState,
  server: string,
  link: PendingLink | null,
): void {
  const file: SavedFile = { version: 1, state, server };
  if (link && crypto.available()) {
    try {
      file.pendingLink = crypto.encrypt(JSON.stringify({ server: link.server, token: link.token }));
    } catch {
      // not kept: the code is the way on after the restart
    }
  }
  store.write(`${JSON.stringify(file)}\n`);
}

/**
 * Reads the saved state once, at resume: the link is decrypted and the file is deleted at once, so the token is on
 * disk no longer than the restart.
 */
export function takeSetupState(
  store: SetupStateStore,
  crypto: LinkCrypto,
): { state: WinSetupState; server: string; link: PendingLink | null } | null {
  let text: string | null;
  try {
    text = store.read();
  } catch {
    return null;
  }
  forgetSetupState(store);
  if (!text) return null;
  let file: SavedFile;
  try {
    file = JSON.parse(text) as SavedFile;
  } catch {
    return null;
  }
  if (file?.version !== 1 || !file.state || typeof file.state.phase !== 'string') return null;
  let link: PendingLink | null = null;
  if (typeof file.pendingLink === 'string' && crypto.available()) {
    try {
      const l = JSON.parse(crypto.decrypt(file.pendingLink)) as Partial<PendingLink>;
      if (typeof l.server === 'string' && typeof l.token === 'string')
        link = { server: l.server, token: l.token };
    } catch {
      // unreadable (another user, another PC): no link
    }
  }
  return { state: file.state, server: typeof file.server === 'string' ? file.server : '', link };
}

/** Every disarm point: the state and any saved link are gone. */
export function forgetSetupState(store: SetupStateStore): void {
  try {
    store.remove();
  } catch {
    // already gone
  }
}
