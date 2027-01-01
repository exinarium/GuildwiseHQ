/**
 * APP-21: the Seatbelt profile (`sandbox-exec -f`) every child of an Apple build run starts under, as the hidden build
 * user. This is the LOOSE profile of the APP-7 report (section 4.2): `(allow default)` with denials on top, because a
 * `(deny default)` profile that still lets simulators start is not proven.
 *
 * What it holds for the processes it wraps (xcodebuild, build scripts, package plugins, test runners started directly,
 * tar, xcresulttool, the helper): no reading of people's homes, other volumes, the Guildwise folders or the Guildwise
 * app's own home; no writing outside the build user's home, its temp folders and the devices; no LaunchAgents; no
 * keychain and no real-device services; no network beyond this Mac.
 *
 * What it does not hold: processes launchd starts on the build's behalf (CoreSimulator, launchd_sim, the simulated app
 * and its XPC services) are outside it and can reach the network; everything it does not name is allowed (allow
 * default); loopback services of other users are reachable; it does not make results honest. See docs/APPLE-BUILDS.md.
 *
 * Not tested on a Mac here: unit tests check the generated text only; the Mac steps in docs/APPLE-BUILDS.md are required.
 */

export interface MacAppleProfileInput {
  /** the build user's home (`/Library/GuildwiseApple/people/<slot>/home`) */
  home: string;
  /** `/Library/GuildwiseApple` */
  appleRoot: string;
  /** the homes of the Guildwise app users on this Mac, resolved (`/private/var/guildwise-runner...`) */
  runnerHomes: readonly string[];
}

/** SBPL string literal: only plain absolute paths are accepted, so nothing can break out of the quotes. */
function lit(p: string): string {
  if (!/^\/[A-Za-z0-9._/-]{0,500}$/.test(p) || p.includes('//') || p.split('/').includes('..'))
    throw new Error(`not a plain absolute path for the Apple build profile: ${JSON.stringify(p)}`);
  return `"${p}"`;
}

function subpath(p: string): string {
  return `(subpath ${lit(p)})`;
}

/** The loose profile of report section 4.2, one rule per line (the admin tool checks these lines before installing). */
export function macAppleBuildProfile(i: MacAppleProfileInput): string {
  const hidden = ['/Users', '/Volumes', i.appleRoot, ...i.runnerHomes].map(subpath).join(' ');
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read* ${hidden})`,
    `(allow file-read* ${subpath(i.home)})`,
    '(deny file-write*)',
    `(allow file-write* ${subpath(i.home)} (subpath "/private/var/folders") (subpath "/dev"))`,
    `(deny file-write* ${subpath(`${i.home}/Library/LaunchAgents`)})`,
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name-regex #"^com\\.apple\\.CoreDevice\\.") (global-name "com.apple.usbmuxd"))',
    '(deny network-outbound)',
    '(allow network-outbound (remote ip "localhost:*") (remote unix-socket))',
    '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/usbmuxd")))',
    '',
  ].join('\n');
}
