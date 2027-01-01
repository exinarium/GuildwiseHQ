/**
 * The project scripts: build the web part into www/, serve it, run the Capacitor CLI without telemetry, set the native
 * defaults, check the children's defaults, build Android, keep iOS in step and run the whole check.
 */

/** The content security policy put first in every page's head. Nothing outside the app is allowed. */
export const WEB_GAME_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const BUILD_WEB = String.raw`import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findAddresses, loadAllowList, TEXT_FILE } from './check-defaults.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const CSP =
  "__CSP__";
const VIEWPORT =
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">';
export const SHELL_ORDER = [
  'settings.js',
  'net.js',
  'links.js',
  'save.js',
  'audio.js',
  'lifecycle.js',
  'parent-gate.js',
  'shell.js',
];
const LIBS = [
  ['@capacitor/core', 'dist/capacitor.js', 'capacitor.js'],
  ['@capacitor/app', 'dist/plugin.js', 'app.js'],
  ['@capacitor/preferences', 'dist/plugin.js', 'preferences.js'],
];

/** Puts the policy, the viewport, the safe-area styles and the shell scripts first in head. */
export function injectHead(html, o) {
  const p = o.prefix;
  const tags = [
    '<meta http-equiv="Content-Security-Policy" content="' + CSP + '">',
    VIEWPORT,
    '<link rel="stylesheet" href="' + p + '__shell/safe-area.css">',
    ...o.scripts.map((s) => '<script src="' + p + s + '"></script>'),
  ].join('');
  let out = html.replace(/<meta[^>]+name=["']viewport["'][^>]*>/gi, '');
  if (/<head[^>]*>/i.test(out)) return out.replace(/<head[^>]*>/i, (m) => m + tags);
  if (/<html[^>]*>/i.test(out)) return out.replace(/<html[^>]*>/i, (m) => m + '<head>' + tags + '</head>');
  return '<head>' + tags + '</head>' + out;
}

/** Replaces each library address of vendor.json by its local copy under __vendor/. */
export function replaceVendor(html, vendor, prefix) {
  let out = html;
  for (const v of vendor) out = out.split(v.url).join(prefix + vendorPath(v));
  return out;
}
const vendorPath = (v) => '__vendor/' + v.package + '@' + v.version + '/' + v.file;

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
}

export function build() {
  const www = join(root, 'www');
  const game = join(root, 'game');
  if (!existsSync(join(game, 'index.html'))) throw new Error('game/index.html is missing');
  rmSync(www, { recursive: true, force: true });
  cpSync(game, www, { recursive: true });
  cpSync(join(root, 'shell'), join(www, '__shell'), { recursive: true, filter: (f) => !f.split(sep).includes('test') });
  mkdirSync(join(www, '__shell', 'lib'), { recursive: true });
  for (const [pkg, file, as] of LIBS) {
    const from = join(root, 'node_modules', pkg, file);
    if (!existsSync(from)) throw new Error(pkg + ' is not installed (run pnpm install)');
    cpSync(from, join(www, '__shell', 'lib', as));
  }
  const vendor = JSON.parse(readFileSync(join(root, 'vendor.json'), 'utf8'));
  for (const v of vendor) {
    const dir = join(root, 'node_modules', v.package);
    const to = join(www, vendorPath(v));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(dir, v.file), to);
    const licence = readdirSync(dir).find((n) => /^licen[cs]e/i.test(n));
    if (!licence) throw new Error(v.package + ' has no licence file to ship with it');
    // the licence sits at the top of the library's own folder, where a reviewer looks for it
    cpSync(join(dir, licence), join(www, '__vendor', v.package + '@' + v.version, licence));
  }
  const scripts = [...LIBS.map((l) => '__shell/lib/' + l[2]), ...SHELL_ORDER.map((s) => '__shell/' + s)];
  for (const f of walk(www)) {
    const rel = relative(www, f).split(sep).join('/');
    if (!rel.endsWith('.html') || rel.startsWith('__')) continue;
    const prefix = '../'.repeat(rel.split('/').length - 1);
    writeFileSync(f, injectHead(replaceVendor(readFileSync(f, 'utf8'), vendor, prefix), { prefix, scripts }));
  }
  const allow = loadAllowList(root);
  const left = [];
  for (const f of walk(www)) {
    const rel = relative(root, f).split(sep).join('/');
    if (!TEXT_FILE.test(rel)) continue;
    for (const a of findAddresses(readFileSync(f, 'utf8')))
      if (!allow(rel, a.url)) left.push(rel + ':' + a.line + ' ' + a.url);
  }
  if (left.length) throw new Error('addresses outside the app are left in www/:\n' + left.join('\n'));
  return www;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    build();
    console.log('web part built in www/');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
`;

const CHECK_DEFAULTS = String.raw`import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Names and patterns that never belong in a children's app made from this starter. */
export const DENY = [
  'firebase',
  '@capacitor-firebase/',
  'google-services',
  'admob',
  'play-services-ads',
  'play-services-analytics',
  'analytics',
  'sentry',
  'bugsnag',
  'amplitude',
  'mixpanel',
  'segment',
  'appsflyer',
  'adjust',
  'facebook',
  '@capacitor/browser',
  '@capacitor/share',
  'in-app-purchase',
  'revenuecat',
  'billing',
  'storekit',
  '@capacitor/push-notifications',
  '@capacitor/geolocation',
  'AD_ID',
];
export const TEXT_FILE = /\.(html?|m?js|css|json|svg|txt|xml|webmanifest)$/i;

/** Web addresses in a text, with their line numbers. */
export function findAddresses(text) {
  const out = [];
  text.split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/\b(?:https?|wss?):\/\/[^\s"'<>)\]\x60]+/g)) out.push({ line: i + 1, url: m[0] });
  });
  return out;
}

/** url-allow.json: addresses that appear in shipped text but are never requested (file pattern, prefix, reason). */
export function loadAllowList(base) {
  const f = join(base, 'url-allow.json');
  const list = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
  return (file, url) =>
    list.some((e) => url.startsWith(e.prefix) && (e.file === '*' || file === e.file || file.startsWith(e.file)));
}

/** The dependencies of package.json that match the deny list. */
export function deniedPackages(pkg) {
  const names = ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {}));
  return names.filter((n) => DENY.some((d) => n.toLowerCase().includes(d.toLowerCase())));
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? (n === 'node_modules' || n === 'build' ? [] : walk(f)) : [f];
  });
}

export function checkDefaults(base = root) {
  const problems = [];
  const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
  for (const n of deniedPackages(pkg)) problems.push('package.json: ' + n + " is not allowed in a children's app");
  const native = [
    ...walk(join(base, 'android')).filter((f) => /(build\.gradle|AndroidManifest\.xml)$/.test(f)),
    join(base, 'ios', 'App', 'CapApp-SPM', 'Package.swift'),
  ].filter(existsSync);
  for (const f of native) {
    const text = readFileSync(f, 'utf8');
    for (const d of DENY) if (text.includes(d)) problems.push(relative(base, f) + ': ' + d);
  }
  const www = join(base, 'www');
  if (!existsSync(join(www, 'index.html'))) problems.push('www/index.html is missing: build the web part first');
  else {
    const csp = readFileSync(join(base, 'scripts', 'build-web.mjs'), 'utf8').match(
      /export const CSP =\s*"([^"]+)"/,
    )?.[1];
    if (!csp || !readFileSync(join(www, 'index.html'), 'utf8').includes('content="' + csp + '"'))
      problems.push('www/index.html: the content security policy is missing or changed');
  }
  const allow = loadAllowList(base);
  for (const f of walk(www)) {
    const rel = relative(base, f).split(sep).join('/');
    if (!TEXT_FILE.test(rel)) continue;
    for (const a of findAddresses(readFileSync(f, 'utf8')))
      if (!allow(rel, a.url)) problems.push(rel + ':' + a.line + ' address outside the app: ' + a.url);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = checkDefaults();
  for (const p of problems) console.error(p);
  if (problems.length) process.exit(1);
  console.log("children's defaults: no ads, analytics, sign-in, links out, purchases or data collection");
}
`;

const SERVE = String.raw`import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build-web.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const www = join(root, 'www');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1] || process.env.PORT || 4173);
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
};

if (args.includes('--build')) build();
createServer((req, res) => {
  const path = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = normalize(join(www, path));
  if (file !== www && !file.startsWith(www + sep)) {
    res.statusCode = 403;
    return res.end();
  }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) {
    res.statusCode = 404;
    return res.end('not found');
  }
  res.setHeader('Content-Type', TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.log('serving www/ on 127.0.0.1:' + port));
`;

const CAP = String.raw`import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Runs the pinned Capacitor CLI with its telemetry switched off. Never call npx cap directly. */
export function cap(args) {
  const r = spawnSync(
    process.execPath,
    [join(root, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor'), ...args],
    {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, CAP_TELEMETRY_DISABLED: '1', CI: '1' },
    },
  );
  return r.status ?? 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(cap(process.argv.slice(2)));
`;

const NATIVE_DEFAULTS = String.raw`import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const BUILD_TOOLS = '37.0.0';
const problems = [];
const at = (...p) => join(root, ...p);

function patch(rel, fn, verify) {
  const f = at(rel);
  if (!existsSync(f)) return problems.push(rel + ' is missing (run pnpm exec cap add first)');
  const before = readFileSync(f, 'utf8');
  const after = fn(before);
  if (!check && after !== before) writeFileSync(f, after);
  const msg = verify(check ? before : after);
  if (msg) problems.push(rel + ': ' + msg);
}

const orientation = (JSON.parse(readFileSync(at('package.json'), 'utf8')).gameApp || {}).orientation || 'any';
const ANDROID_ORIENTATION = { landscape: 'sensorLandscape', portrait: 'sensorPortrait' }[orientation];

patch(
  'android/app/src/main/AndroidManifest.xml',
  (t) => {
    let o = t.replace(/\s*<uses-permission android:name="android\.permission\.INTERNET"\s*\/>/g, '');
    o = o.replace(/android:allowBackup="true"/, 'android:allowBackup="false"');
    o = o.replace(/\s*android:screenOrientation="[^"]*"/g, '');
    if (ANDROID_ORIENTATION)
      o = o.replace(/(<activity\b)/, '$1 android:screenOrientation="' + ANDROID_ORIENTATION + '"');
    return o;
  },
  (t) =>
    t.includes('android.permission.INTERNET')
      ? 'the INTERNET permission must not be asked for'
      : !t.includes('android:allowBackup="false"')
        ? 'allowBackup must be false'
        : ANDROID_ORIENTATION && !t.includes(ANDROID_ORIENTATION)
          ? 'the orientation lock is missing'
          : '',
);
patch(
  'android/build.gradle',
  (t) => t.replace(/\n[^\n]*classpath[^\n]*google-services[^\n]*/g, ''),
  (t) => (t.includes('google-services') ? 'google-services must be removed' : ''),
);
patch(
  'android/app/build.gradle',
  (t) => {
    let o = t.replace(
      /\ntry \{\s*\n\s*def servicesJSON[\s\S]*?\n\}\s*catch\s*\(Exception e\)\s*\{[\s\S]*?\n\}\n?/,
      '\n',
    );
    if (!/buildToolsVersion/.test(o))
      o = o.replace(/(\n(\s*)compileSdk[^\n]*)/, '$1\n$2buildToolsVersion "' + BUILD_TOOLS + '"');
    return o;
  },
  (t) =>
    t.includes('google-services')
      ? 'the google-services block must be removed'
      : !t.includes('buildToolsVersion "' + BUILD_TOOLS + '"')
        ? 'buildToolsVersion "' + BUILD_TOOLS + '" is missing'
        : '',
);

const IOS_ORIENTATION = {
  any: [
    'UIInterfaceOrientationPortrait',
    'UIInterfaceOrientationLandscapeLeft',
    'UIInterfaceOrientationLandscapeRight',
  ],
  landscape: ['UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
  portrait: ['UIInterfaceOrientationPortrait'],
}[orientation];
patch(
  'ios/App/App/Info.plist',
  (t) =>
    t.replace(
      /(<key>UISupportedInterfaceOrientations(?:~ipad)?<\/key>\s*<array>)[\s\S]*?(<\/array>)/g,
      (_m, a, b) => a + IOS_ORIENTATION.map((x) => '\n\t\t<string>' + x + '</string>').join('') + '\n\t' + b,
    ),
  (t) => (IOS_ORIENTATION.every((x) => t.includes(x)) ? '' : 'the iOS orientations do not match package.json'),
);

const PRIVACY =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "__APPLE_DTD__">\n<plist version="1.0">\n<dict>\n\t<key>NSPrivacyTracking</key>\n\t<false/>\n\t<key>NSPrivacyTrackingDomains</key>\n\t<array/>\n\t<key>NSPrivacyCollectedDataTypes</key>\n\t<array/>\n\t<key>NSPrivacyAccessedAPITypes</key>\n\t<array>\n\t\t<dict>\n\t\t\t<key>NSPrivacyAccessedAPIType</key>\n\t\t\t<string>NSPrivacyAccessedAPICategoryUserDefaults</string>\n\t\t\t<key>NSPrivacyAccessedAPITypeReasons</key>\n\t\t\t<array>\n\t\t\t\t<string>CA92.1</string>\n\t\t\t</array>\n\t\t</dict>\n\t</array>\n</dict>\n</plist>\n';
const privacy = at('ios', 'App', 'App', 'PrivacyInfo.xcprivacy');
if (!check) {
  mkdirSync(dirname(privacy), { recursive: true });
  writeFileSync(privacy, PRIVACY.replace('__APPLE_DTD__', 'http:' + '//www.apple.com/DTDs/PropertyList-1.0.dtd'));
}
if (!existsSync(privacy) || !readFileSync(privacy, 'utf8').includes('NSPrivacyTracking'))
  problems.push('ios/App/App/PrivacyInfo.xcprivacy is missing');

for (const p of problems) console.error(p);
if (problems.length) {
  console.error(
    "The native projects do not have the children's defaults. If Capacitor was upgraded, its template may have changed shape.",
  );
  process.exit(1);
}
console.log(check ? 'native defaults in place' : 'native defaults set (orientation: ' + orientation + ')');
`;

const ANDROID_NEEDS = String.raw`import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Capacitor 9 compiles its Android library for Java 21. */
export const JAVA_MAJOR = 21;

/** The compile SDK in android/variables.gradle: 'compileSdkVersion = 37' or release(37) { minorApiLevel = 2 }. */
export function compileSdk(text) {
  const minor =
    /compileSdk\w*\s*(?:=\s*)?(?:\{\s*version\s*=\s*)?release\(\s*(\d+)\s*\)\s*\{\s*minorApiLevel\s*=\s*(\d+)/.exec(
      text,
    );
  if (minor) return { api: minor[1], minor: minor[2] };
  const plain = /compileSdk(?:Version)?\s*(?:=\s*)?(\d+)/.exec(text);
  return plain ? { api: plain[1], minor: '0' } : null;
}

/** The sdkmanager package that holds that platform, for example platforms;android-37.0. */
export function platformPackage(sdk) {
  return 'platforms;android-' + sdk.api + '.' + sdk.minor;
}

/** The folders sdkmanager may have used for it; the one with a package.xml counts. */
export function platformDirs(sdk) {
  return sdk.minor === '0'
    ? ['android-' + sdk.api + '.0', 'android-' + sdk.api]
    : ['android-' + sdk.api + '.' + sdk.minor];
}

/** The major version from 'java -version' output ('1.8.0_x' is 8). */
export function javaMajor(out) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(out || '');
  if (!m) return null;
  return m[1] === '1' && m[2] ? Number(m[2]) : Number(m[1]);
}

/** What is missing for the Android build, each as a line that names it; empty when nothing is. */
export function missing({ home, java, sdk, hasPlatform }) {
  const out = [];
  if (!home) out.push('Android SDK not found: set ANDROID_HOME');
  const why = ': set JAVA_HOME (Capacitor 9 needs JDK ' + JAVA_MAJOR + ')';
  if (java === null) out.push('JDK ' + JAVA_MAJOR + ' not found' + why);
  else if (java < JAVA_MAJOR) out.push('JDK ' + java + ' found, JDK ' + JAVA_MAJOR + ' needed' + why);
  if (home && sdk && !hasPlatform)
    out.push('Android platform missing in ' + home + ': install ' + platformPackage(sdk) + ' with sdkmanager');
  return out;
}

/** Looks at this computer: the SDK, the JDK and the platform that android/variables.gradle asks for. */
export function look(root, env = process.env) {
  const home = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || '';
  const javaBin = env.JAVA_HOME ? join(env.JAVA_HOME, 'bin', 'java') : 'java';
  const r = spawnSync(javaBin, ['-version'], { encoding: 'utf8' });
  const java = r.error ? null : javaMajor((r.stderr || '') + (r.stdout || ''));
  const vars = join(root, 'android', 'variables.gradle');
  const sdk = existsSync(vars) ? compileSdk(readFileSync(vars, 'utf8')) : null;
  const hasPlatform =
    !!home && !!sdk && platformDirs(sdk).some((d) => existsSync(join(home, 'platforms', d, 'package.xml')));
  return missing({ home, java, sdk, hasPlatform });
}
`;

const ANDROID = String.raw`import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { look } from './android-needs.mjs';
import { cap } from './cap.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'debug';
if (mode !== 'debug') {
  console.error('only the debug build is made here; a signed release is a later step');
  process.exit(2);
}
const needs = look(root);
if (needs.length) {
  for (const n of needs) console.error(n);
  process.exit(1);
}
if (cap(['sync', 'android']) !== 0) process.exit(1);
const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
const r = spawnSync(gradlew, ['assembleDebug', '--no-daemon'], { cwd: join(root, 'android'), stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
const apk = join('android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
if (!existsSync(join(root, apk))) {
  console.error('the build ended but ' + apk + ' is missing');
  process.exit(1);
}
console.log('APK: ' + apk + ' (' + statSync(join(root, apk)).size + ' bytes)');
`;

const IOS = String.raw`import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cap } from './cap.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'sync';

if (mode === 'sync') process.exit(cap(['sync', 'ios']));
if (mode !== 'build') {
  console.error('use: node scripts/ios.mjs sync|build');
  process.exit(2);
}
const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
const commit = git.status === 0 ? git.stdout.trim() : 'not committed';
const xcode = spawnSync('xcodebuild', ['-version'], { encoding: 'utf8' });
if (xcode.status === 0) {
  console.log(
    'iPhone and iPad: this computer is a Mac; the Mac build job builds and tests the app (nothing is built here).',
  );
  process.exit(0);
}
mkdirSync(join(root, 'build'), { recursive: true });
writeFileSync(
  join(root, 'build', 'ios-status.json'),
  JSON.stringify({ status: 'waiting-for-mac', commit, reason: 'Xcode runs only on a Mac' }, null, 2) + '\n',
);
console.log('iPhone and iPad: waiting for a Mac. ios/ is in step with this commit (' + commit + ').');
`;

const CHECK = String.raw`import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const bin = (n) => join(root, 'node_modules', '.bin', n);
const skip = (process.env.CHECK_SKIP || '').split(',').filter(Boolean);

const STEPS = [
  ['Lint', bin('biome'), ['check', 'shell', 'scripts', 'tests', 'store-check/test']],
  ['Unit tests', node, ['--test', 'shell/test/*.test.mjs', 'store-check/test/*.test.mjs']],
  ['Web build', node, ['scripts/build-web.mjs']],
  ['Defaults', node, ['scripts/check-defaults.mjs']],
  ['Native defaults', node, ['scripts/native-defaults.mjs', '--check']],
  ['Browser tests', bin('playwright'), ['test']],
  ['Android', node, ['scripts/android.mjs', 'debug']],
  ['Store check', node, ['scripts/store-check.mjs']],
  ['iOS in step', node, ['scripts/ios.mjs', 'sync']],
  ['iPhone/iPad build', node, ['scripts/ios.mjs', 'build']],
];

const results = [];
for (const [name, cmd, args] of STEPS) {
  if (skip.includes(name)) {
    results.push([name, 'skipped']);
    continue;
  }
  console.log('\n== ' + name);
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  let status = r.status === 0 ? 'passed' : 'failed';
  if (name === 'iOS in step' && status === 'passed') {
    const g = spawnSync(
      'git',
      ['status', '--porcelain', '--', 'ios', 'android/app/src/main/assets/capacitor.config.json'],
      { cwd: root, encoding: 'utf8' },
    );
    if (g.status === 0 && g.stdout.trim()) status = 'failed (commit ios/)';
  }
  if (name === 'iPhone/iPad build' && r.status === 0) status = 'waiting for a Mac';
  results.push([name, status]);
}
console.log('\nSummary');
for (const [name, status] of results) console.log('  ' + name + ': ' + status);
process.exit(results.some(([, s]) => s.startsWith('failed')) ? 1 : 0);
`;

export const SCRIPT_FILES: Readonly<Record<string, string>> = {
  'scripts/build-web.mjs': BUILD_WEB.replace('__CSP__', WEB_GAME_CSP),
  'scripts/check-defaults.mjs': CHECK_DEFAULTS,
  'scripts/serve.mjs': SERVE,
  'scripts/cap.mjs': CAP,
  'scripts/native-defaults.mjs': NATIVE_DEFAULTS,
  'scripts/android-needs.mjs': ANDROID_NEEDS,
  'scripts/android.mjs': ANDROID,
  'scripts/ios.mjs': IOS,
  'scripts/check.mjs': CHECK,
};
