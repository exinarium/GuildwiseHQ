import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command, OsKind } from './elevate.ts';
import { installCommand, installerUrl, progressName } from './installer.ts';
import { httpsOrigin } from './server-ca.ts';
import type { ServerFetch } from './server-fetch.ts';

export interface PrepareInstallDeps {
  os: OsKind;
  fetch: ServerFetch;
  /** The saved certificate authority file of an https origin, or null. */
  caFileFor(origin: string): string | null;
  tmpdir(): string;
  user(): string;
  random(n: number): Uint8Array;
}

/**
 * Fetches the app-mode installer and returns the elevated command that runs it, with the name of the progress file it
 * writes. A server with a saved certificate authority gets it as the installer's `--ca-file`.
 */
export function prepareInstall(
  d: PrepareInstallDeps,
): (o: { server: string; pairingCode?: string }) => Promise<{ command: Command; progress: string }> {
  return async (o) => {
    const res = await d.fetch(installerUrl(o.server, d.os));
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const dir = mkdtempSync(join(d.tmpdir(), 'guildwise-'));
    const script = join(dir, d.os === 'win32' ? 'windows.ps1' : 'install.sh');
    writeFileSync(script, await res.text(), { mode: 0o600 });
    // windows.ps1 writes no progress file: its lines wait until the runner answers
    const progress = d.os === 'win32' ? '' : progressName((n) => d.random(n));
    const origin = httpsOrigin(o.server);
    const caFile = origin ? d.caFileFor(origin) : null;
    const command = installCommand(d.os, {
      script,
      forUser: d.user(),
      progress,
      server: o.server,
      ...(caFile ? { caFile } : {}),
      ...(o.pairingCode ? { pairingCode: o.pairingCode } : {}),
    });
    return { command, progress };
  };
}
