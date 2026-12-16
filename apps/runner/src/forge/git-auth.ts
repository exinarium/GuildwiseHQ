import { privateGhFor } from './repo-limit.ts';

/** git's credential helper for a host: the private gh's when the host has a record, else the system gh's. */
export function ghCredentialHelper(host: string, ghBin?: string): string {
  return privateGhFor(host)?.helper ?? `!${ghBin ?? 'gh'} auth git-credential`;
}

/** The `-c` arguments that make one git command use gh's login over https for `host`. */
export function ghAuthArgs(host: string, ghBin?: string): string[] {
  return [
    '-c',
    `credential.https://${host}.helper=`,
    '-c',
    `credential.https://${host}.helper=${ghCredentialHelper(host, ghBin)}`,
    ...(privateGhFor(host) ? ['-c', `credential.https://${host}.useHttpPath=true`] : []),
  ];
}

/** The `git config` key/value pairs that keep gh's login for https in a clone (later plain git commands use it). */
export function ghAuthConfig(host: string, ghBin?: string): Array<[string, string]> {
  return [
    [`credential.https://${host}.helper`, ghCredentialHelper(host, ghBin)],
    ...(privateGhFor(host)
      ? ([[`credential.https://${host}.useHttpPath`, 'true']] as Array<[string, string]>)
      : []),
  ];
}
