import { dirname, isAbsolute } from 'node:path';
import { insideAny } from '../browser/box.ts';
import { MAC_SYSTEM_READ, MACH_ALLOW, MACH_NEVER } from './macos-profile.ts';

/**
 * The macOS browser box (docs/RUNNER.md, "Runner browser tool"): the Seatbelt profile `sandbox-exec` applies to the runner's
 * Chromium. `(deny default)`; it reads the Chromium build and the system folders, writes only its own data folder, and
 * reaches the network only through the TCP bridge to the browser's own egress proxy (every request, loopback included, goes
 * there). The account home, the runner data folder and the shift's agent folders are denied after the system allows; the
 * browser's own grants come after that denial (Seatbelt applies the last matching rule).
 *
 * Not run on a Mac here: the unit tests check the generated text only; Mac QA confirms the mach list with the Sandbox log.
 */

export interface MacBrowserProfileInput {
  /** Real path of the Chromium build folder (`browserDirOf(executable)`). */
  browserDir: string;
  /** Real path of `<sessionDir>/box`: Chromium's profile, HOME and TMPDIR; the only folder the box writes. */
  dataDir: string;
  /** The TCP bridge to the browser's egress proxy: the only network destination. */
  proxyPort: number;
  /** Real path of the account home. */
  home: string;
  /** Real paths denied on top of the home: the runner data folder, the shift's agent folders. */
  deny: string[];
}

/** The mach services Chromium needs on top of `MACH_ALLOW` (fonts and preferences); Mac QA trims or extends it. */
export const MACH_BROWSER: readonly string[] = [
  ...MACH_ALLOW,
  'com.apple.fonts',
  'com.apple.FontObjectsServer',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent',
];

/** Never reachable from the browser box, on top of `MACH_NEVER`: clipboard, quarantine, window server, privacy (TCC). */
export const MACH_BROWSER_NEVER: readonly string[] = [
  'com.apple.pasteboard.1',
  'com.apple.coreservices.quarantine-resolver',
  'com.apple.windowserver.active',
  'com.apple.tccd',
];

const lit = (p: string): string => JSON.stringify(p);

/** Chromium's own rendezvous service between the browser and its child processes. */
const RENDEZVOUS = '(global-name-regex #"\\.MachPortRendezvousServer\\.[0-9]+$")';

/** Every ancestor of `p` (not `p` itself), "/" included. */
export function ancestorsOf(p: string): string[] {
  const out: string[] = [];
  let d = dirname(p);
  for (;;) {
    out.push(d);
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return out;
}

export function macBrowserProfile(i: MacBrowserProfileInput): string {
  if (!Number.isInteger(i.proxyPort) || i.proxyPort < 1 || i.proxyPort > 65535)
    throw new Error('the browser proxy port is not a valid port');
  if (![i.browserDir, i.dataDir, i.home, ...i.deny].every((p) => isAbsolute(p) && p !== '/'))
    throw new Error('the browser box folders must be absolute paths');
  if (insideAny(i.browserDir, i.deny) || insideAny(i.dataDir, i.deny))
    throw new Error('the browser box folders must not be inside a denied folder');
  const denied = [i.home, ...i.deny];
  const meta = [...new Set([...ancestorsOf(i.browserDir), ...ancestorsOf(i.dataDir)])];
  const sys = [...MAC_SYSTEM_READ, '/Library/Fonts'];
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    `(allow process-exec (subpath ${lit(i.browserDir)}))`,
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow file-read* ${sys.map((p) => `(subpath ${lit(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (subpath "/dev/fd"))`,
    `(allow mach-lookup ${MACH_BROWSER.map((n) => `(global-name ${lit(n)})`).join(' ')})`,
    `(allow mach-lookup ${RENDEZVOUS})`,
    `(allow mach-register ${RENDEZVOUS})`,
    '(allow system-socket)',
    `(allow network-outbound (remote ip "localhost:${i.proxyPort}"))`,
    `(allow network-bind network-outbound (local unix-socket (subpath ${lit(i.dataDir)})) (remote unix-socket (subpath ${lit(i.dataDir)})))`,
    ';; denied after the allows: the account home, the runner data folder, the shift agent folders',
    `(deny file-read* file-write* ${denied.map((p) => `(subpath ${lit(p)})`).join(' ')})`,
    ';; the browser own grants, after the home denial (the build lives under the home)',
    ';; stat of the folders above the build and the data folder (Chromium resolves its own path with realpath)',
    `(allow file-read-metadata ${meta.map((p) => `(literal ${lit(p)})`).join(' ')})`,
    `(allow file-read* (subpath ${lit(i.browserDir)}))`,
    `(allow file-read* file-write* (subpath ${lit(i.dataDir)}) (literal "/dev/null"))`,
    ';; never, whatever was allowed above',
    `(deny file-write* (subpath ${lit(`${i.home}/Library/LaunchAgents`)}))`,
    `(deny mach-lookup ${[...MACH_NEVER, ...MACH_BROWSER_NEVER].map((n) => `(global-name ${lit(n)})`).join(' ')} (global-name-prefix "com.apple.lsd."))`,
  ];
  return `${lines.join('\n')}\n`;
}
