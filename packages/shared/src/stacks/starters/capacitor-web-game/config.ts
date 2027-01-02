/** The project's configuration files, its placeholder game and its readme. */
import {
  CAPACITOR_WEB_GAME_PINS,
  WEB_GAME_MIN_RELEASE_AGE_MINUTES,
  WEB_GAME_NODE_VERSION,
  WEB_GAME_PNPM_VERSION,
} from './pins.ts';

const versions = (role: 'dependency' | 'devDependency') =>
  Object.fromEntries(
    CAPACITOR_WEB_GAME_PINS.filter((p) => p.role === role)
      .map((p) => [p.package, p.version] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: '{name}',
    private: true,
    version: '0.1.0',
    type: 'module',
    packageManager: `pnpm@${WEB_GAME_PNPM_VERSION}`,
    engines: { node: `>=${WEB_GAME_NODE_VERSION}` },
    gameApp: { orientation: 'any' },
    scripts: {
      lint: 'biome check shell scripts tests store-check/test',
      'test:unit': 'node --test "shell/test/*.test.mjs" "store-check/test/*.test.mjs"',
      'build:web': 'node scripts/build-web.mjs',
      'check:defaults': 'node scripts/check-defaults.mjs',
      'check:store': 'node scripts/build-web.mjs && node scripts/store-check.mjs',
      'test:browser': 'playwright test',
      'android:debug': 'node scripts/android.mjs debug',
      'ios:sync': 'node scripts/ios.mjs sync',
      'ios:build': 'node scripts/ios.mjs build',
      check: 'node scripts/check.mjs',
    },
    dependencies: versions('dependency'),
    devDependencies: versions('devDependency'),
  },
  null,
  2,
)}\n`;

const WORKSPACE = `# Packages must be at least one day old before they are installed.
minimumReleaseAge: ${WEB_GAME_MIN_RELEASE_AGE_MINUTES}
`;

const CAPACITOR_CONFIG = `${JSON.stringify(
  {
    appId: 'com.example.webgame',
    appName: '{name}',
    webDir: 'www',
    android: { allowMixedContent: false, captureInput: false, webContentsDebuggingEnabled: false },
    ios: { contentInset: 'never', scrollEnabled: false },
    plugins: { CapacitorHttp: { enabled: false }, CapacitorCookies: { enabled: false } },
  },
  null,
  2,
)}\n`;

const BIOME = `${JSON.stringify(
  {
    files: { includes: ['shell/**', 'scripts/**', 'tests/**', 'store-check/test/**', '*.ts', '*.json'] },
    formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 120 },
    javascript: { formatter: { quoteStyle: 'single' } },
    linter: {
      rules: {
        preset: 'recommended',
        complexity: { useArrowFunction: 'off' },
        style: { useTemplate: 'off' },
      },
    },
    // The shell runs as classic scripts in old WebViews too: 'use strict' in each, var and plain functions, no ?.
    overrides: [
      {
        includes: ['shell/*.js'],
        linter: {
          rules: {
            complexity: { noArguments: 'off', useOptionalChain: 'off' },
            correctness: { noInnerDeclarations: 'off' },
            suspicious: { noAssignInExpressions: 'off', noRedundantUseStrict: 'off' },
          },
        },
      },
    ],
  },
  null,
  2,
)}\n`;

const GITIGNORE = `node_modules/
www/
build/
test-results/
playwright-report/
`;

const PLAYWRIGHT_CONFIG = String.raw`import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.GAME_PORT || 4181);
const origin = ['http:', '', '127.0.0.1:' + port].join('/');
const chromium = { ...devices['Desktop Chrome'], launchOptions: { args: ['--autoplay-policy=user-gesture-required'] } };
const sizes = [
  { name: 'phone-portrait', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  { name: 'phone-landscape', viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  { name: 'tablet', viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
];
const projects = sizes.map(({ name, ...use }) => ({ name, use: { ...chromium, ...use } }));
if (process.env.PW_WEBKIT === '1')
  for (const { name, ...use } of sizes) projects.push({ name: 'webkit-' + name, use: { ...devices['Desktop Safari'], ...use } });

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: origin },
  projects,
  webServer: {
    command: 'node scripts/serve.mjs --build --port ' + port,
    url: origin + '/',
    reuseExistingServer: false,
    timeout: 60000,
  },
});
`;

const GAME_INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>My game</title>
    <style>
      #tap { display: block; margin: 20vh auto 0; min-width: 200px; min-height: 120px; font: 32px system-ui, sans-serif; border-radius: 24px; }
      #score { text-align: center; font: 28px system-ui, sans-serif; }
    </style>
  </head>
  <body>
    <button id="tap" type="button">Tap me</button>
    <p id="score">0</p>
    <script>
      var score = Number(localStorage.getItem('placeholder.score') || 0);
      var out = document.getElementById('score');
      out.textContent = String(score);
      document.getElementById('tap').addEventListener('click', function () {
        score += 1;
        localStorage.setItem('placeholder.score', String(score));
        out.textContent = String(score);
      });
    </script>
  </body>
</html>
`;

const GAME_README = `# Your game

Your game's own files. The app shell is outside this folder.

Put your game here as you made it: index.html, pictures, sounds and scripts. Nothing in this folder is changed when
the app is built.
`;

const VENDOR = '[]\n';

const URL_ALLOW = `${JSON.stringify(
  [
    {
      file: '*',
      prefix: 'http://www.w3.org/',
      reason: 'XML namespaces in pictures and pages; a name, never loaded',
    },
    {
      file: 'www/__shell/lib/',
      prefix: 'https://capacitorjs.com/',
      reason: 'help addresses in Capacitor error messages; never loaded',
    },
  ],
  null,
  2,
)}\n`;

const README = `# {name}

A game made as a web page, turned into an app for iPhone, iPad and Android. It works without a network and is made
for children: no ads, no analytics, no sign-in, no links out, no purchases and no data collected.

## Where things are

- \`game/\`: the game's own files, kept as they were made. The build never changes them.
- \`shell/\`: the app shell that runs in the page (saves, sound, safe areas, back button, no network).
- \`scripts/\`: build, checks, Android and iOS steps.
- \`tests/e2e/\`: browser tests at phone and tablet sizes.
- \`android/\`, \`ios/\`: the native projects, made by Capacitor and kept in step.
- \`docs/PLAYBOOK.md\`: how this project is worked on.

## Checks

\`pnpm run check\` runs the lint, the unit tests, the web build, the defaults checks, the browser tests, the Android
debug build, the store check, the iOS sync and the iPhone/iPad step. Without a Mac the last one says "waiting for a Mac"; that is not a
failure.

The Android build needs what Capacitor 9 needs: JDK 21 (\`JAVA_HOME\`) and the Android SDK (\`ANDROID_HOME\`) with the
platform that \`android/variables.gradle\` names, \`platforms;android-37.0\`. The Android step checks for both first and
names the one that is missing. Gradle does not read the \`*_proxy\` variables: behind a proxy, pass it with
\`JAVA_TOOL_OPTIONS\`.

\`pnpm run check:store\` builds the web part and runs the store check on its own: it reads the app's files and says
in plain words what would stop or endanger the app in a children's category of the App Store or Google Play, with
draft answers for the stores' privacy forms, in \`build/store-check/\`. See \`store-check/README.md\`.

The App Store and Google Play decide whether an app is accepted. Passing this check is no promise that they will accept this app.

The app id \`com.example.webgame\` in \`capacitor.config.json\` is a placeholder; the real id is set when the app is
prepared for the stores.
`;

export const CONFIG_FILES: Readonly<Record<string, string>> = {
  '.gitignore': GITIGNORE,
  '.nvmrc': `${WEB_GAME_NODE_VERSION}\n`,
  'package.json': PACKAGE_JSON,
  'pnpm-workspace.yaml': WORKSPACE,
  'capacitor.config.json': CAPACITOR_CONFIG,
  'biome.json': BIOME,
  'playwright.config.ts': PLAYWRIGHT_CONFIG,
  'vendor.json': VENDOR,
  'url-allow.json': URL_ALLOW,
  'README.md': README,
  'game/index.html': GAME_INDEX,
  'game/README.md': GAME_README,
};
