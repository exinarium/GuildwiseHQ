import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  catalogOf,
  gradleIncludes,
  type LookupCtx,
  readBuildTools,
  readCompileSdk,
} from '../src/toolchain/android.ts';
import { detectStacks, scanRepoFiles, viewOf } from '../src/toolchain/detect.ts';
import { TOOLS } from '../src/toolchain/stacks.ts';
import type { RepoView } from '../src/toolchain/types.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/** A small example project on disk. */
function fixture(files: Record<string, string>): string {
  const root = tmp('aom-android-');
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}

const android = (files: Record<string, string>) =>
  detectStacks(viewOf(fixture(files), 'linux')).find((d) => d.id === 'android');
const ids = (files: Record<string, string>) => detectStacks(viewOf(fixture(files), 'linux')).map((d) => d.id);

const CATALOG_APP =
  '[versions]\nagp = "9.5.3"\n\n[plugins]\napp = { id = "com.android.application", version.ref = "agp" }\n';

/** Shaped like the devbox find: the app in `android/`, plugins through the catalog, block-form compileSdk. */
const CALLER: Record<string, string> = {
  'README.md': '# caller\n',
  'ios/Caller.xcodeproj/project.pbxproj': '// !$*UTF8*$!\n',
  'android/settings.gradle.kts':
    'pluginManagement {\n  repositories { google(); mavenCentral() } // https://maven.google.com\n}\nrootProject.name = "caller"\ninclude(":shared", ":app")\n',
  'android/build.gradle.kts': 'plugins {\n  alias(libs.plugins.app) apply false\n}\n',
  'android/gradle/libs.versions.toml': CATALOG_APP,
  'android/shared/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
  'android/app/build.gradle.kts':
    'plugins {\n  alias(libs.plugins.app)\n}\n\nandroid {\n  namespace = "com.example.caller"\n  compileSdk {\n    version = release(37) {\n      minorApiLevel = 2\n    }\n  }\n}\n',
  'android/app/src/main/AndroidManifest.xml': '<manifest/>',
};

describe('Android detection (R1)', () => {
  it('a root project with the plugin named directly, Groovy and Kotlin, application and library', () => {
    const groovy = android({
      'settings.gradle': "include ':app'\n",
      'app/build.gradle': "plugins {\n  id 'com.android.application'\n}\nandroid {\n  compileSdk 34\n}\n",
    });
    expect(groovy).toMatchObject({ evidence: 'app/build.gradle', params: { androidApi: '34' } });
    const kts = android({
      'settings.gradle.kts': 'include(":lib")\n',
      'lib/build.gradle.kts': 'plugins {\n  id("com.android.library")\n}\nandroid { compileSdk = 35 }\n',
    });
    expect(kts).toMatchObject({ evidence: 'lib/build.gradle.kts', params: { androidApi: '35' } });
    // a single-module project without a settings file, `apply plugin:`
    const single = android({
      'build.gradle': "apply plugin: 'com.android.application'\nandroid { compileSdkVersion 33 }\n",
    });
    expect(single).toMatchObject({ evidence: 'build.gradle', params: { androidApi: '33' } });
  });

  it('a root project with the plugin through the version catalog (application, and library in string notation)', () => {
    const app = android({
      'settings.gradle.kts': 'include(":app")\n',
      'gradle/libs.versions.toml': CATALOG_APP,
      'app/build.gradle.kts': 'plugins { alias(libs.plugins.app) }\nandroid { compileSdk = 36 }\n',
    });
    expect(app).toMatchObject({
      evidence: 'app/build.gradle.kts',
      params: { androidApi: '36', agpVersion: '9.5.3' },
    });
    const lib = android({
      'settings.gradle.kts': 'include(":core")\n',
      'gradle/libs.versions.toml': '[plugins]\nandroid-library = "com.android.library:8.5.0"\n',
      'core/build.gradle.kts':
        'plugins { alias(libs.plugins.android.library) }\nandroid { compileSdk = 34 }\n',
    });
    expect(lib).toMatchObject({
      evidence: 'core/build.gradle.kts',
      params: { androidApi: '34', agpVersion: '8.5.0' },
    });
  });

  it('the app in a subfolder, its manifest deeper than the 3-level file list: detected, android-37.2', () => {
    const root = fixture(CALLER);
    expect(scanRepoFiles(root)).not.toContain('android/app/src/main/AndroidManifest.xml');
    const d = detectStacks(viewOf(root, 'linux')).find((x) => x.id === 'android');
    expect(d?.evidence).toBe('android/app/build.gradle.kts');
    expect(d?.params).toEqual({
      androidApi: '37.2',
      androidApiFrom: 'android/app/build.gradle.kts',
      agpVersion: '9.5.3',
    });
  });

  it('a module script only reachable through include (deeper than the file list) is read by path', () => {
    const files = {
      'mobile/client/android/settings.gradle': "include ':app'\n",
      'mobile/client/android/app/build.gradle':
        "plugins { id 'com.android.application' }\nandroid { compileSdk 35 }\n",
    };
    expect(scanRepoFiles(fixture(files))).not.toContain('mobile/client/android/app/build.gradle');
    expect(android(files)).toMatchObject({
      evidence: 'mobile/client/android/app/build.gradle',
      params: { androidApi: '35' },
    });
  });

  it('a module with only src/main/AndroidManifest.xml (plugin from a convention plugin) counts, its level unread', () => {
    const d = android({
      'settings.gradle.kts': 'include(":app")\n',
      'app/build.gradle.kts': 'plugins { id("myorg.android.application") }\n',
      'app/src/main/AndroidManifest.xml': '<manifest/>',
    });
    expect(d?.evidence).toBe('app/src/main/AndroidManifest.xml');
    expect(d?.params.androidApiUnread).toBe('app/build.gradle.kts: no compileSdk');
  });

  it('not Android: iPhone-only, plain Java Gradle, Maven, and a stray AndroidManifest.xml outside a source set', () => {
    expect(ids({ 'App.xcodeproj/project.pbxproj': '', Podfile: "platform :ios, '17.0'\n" })).not.toContain(
      'android',
    );
    expect(
      ids({ 'settings.gradle': "include ':app'\n", 'app/build.gradle': "plugins { id 'java' }\n" }),
    ).not.toContain('android');
    expect(
      ids({
        'settings.gradle.kts': 'include(":app")\n',
        'app/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
      }),
    ).not.toContain('android');
    expect(ids({ 'pom.xml': '<project/>' })).not.toContain('android');
    expect(
      ids({
        'settings.gradle': "include ':app'\n",
        'app/build.gradle': "plugins { id 'java' }\n",
        'docs/AndroidManifest.xml': '<manifest/>',
        'samples/AndroidManifest.xml': '<manifest/>',
      }),
    ).not.toContain('android');
    // a catalog alias that maps to something else is not the Android plugin
    expect(
      ids({
        'settings.gradle.kts': 'include(":app")\n',
        'gradle/libs.versions.toml': '[plugins]\napp = { id = "org.jetbrains.kotlin.jvm" }\n',
        'app/build.gradle.kts': 'plugins { alias(libs.plugins.app) }\n',
      }),
    ).not.toContain('android');
  });

  it('bounded: never reads below node_modules, .git, build or .gradle, nor outside the repository; depth 3 unchanged', () => {
    const files: Record<string, string> = {
      'package.json': '{}',
      'settings.gradle':
        "include ':app', '../outside', ':node_modules:react-native', ':build:gen'\nproject(':x').projectDir = new File(rootDir, '../x')\ninclude ':x'\n",
      'app/build.gradle': "plugins { id 'java' }\n",
      'node_modules/react-native/ReactAndroid/build.gradle': "apply plugin: 'com.android.library'\n",
      'node_modules/react-native/ReactAndroid/src/main/AndroidManifest.xml': '<manifest/>',
      'a/b/c/shallow.txt': '',
      'a/b/c/d/deep.txt': '',
    };
    for (let i = 0; i < 200; i++) files[`node_modules/pkg${i}/index.js`] = '';
    const root = fixture(files);
    const listed = scanRepoFiles(root);
    expect(listed).toContain('a/b/c/shallow.txt');
    expect(listed).not.toContain('a/b/c/d/deep.txt');
    expect(listed.some((f) => f.startsWith('node_modules/'))).toBe(false);
    const inner = viewOf(root, 'linux');
    const reads: string[] = [];
    const spy: RepoView = { ...inner, read: (rel, max) => (reads.push(rel), inner.read(rel, max)) };
    expect(detectStacks(spy).map((d) => d.id)).not.toContain('android');
    const androidReads = reads.filter((r) => /gradle|AndroidManifest/.test(r));
    expect(androidReads.length).toBeGreaterThan(0);
    for (const r of reads)
      expect(
        r.split('/').some((s) => ['node_modules', '.git', 'build', '.gradle', '..'].includes(s)),
        r,
      ).toBe(false);
  });

  it('a repository without any Gradle file costs the Android detection no read', () => {
    const inner = viewOf(fixture({ 'package.json': '{}', 'src/index.ts': '' }), 'linux');
    const reads: string[] = [];
    const spy: RepoView = { ...inner, read: (rel, max) => (reads.push(rel), inner.read(rel, max)) };
    detectStacks(spy);
    expect(reads.filter((r) => /gradle|AndroidManifest/.test(r))).toEqual([]);
  });
});

describe('gradleIncludes and catalogOf', () => {
  it('reads every include form and refuses paths that leave the repository or enter skipped folders', () => {
    expect(
      gradleIncludes(
        'include(":app", ":wear")\ninclude ":feature:login"\ninclude(\n  ":lib"\n)\n// include(":commented")\nincludeBuild("build-logic")\nproject(":wear").projectDir = file("watch/wear")\n',
      ),
    ).toEqual([
      { name: ':app', dir: 'app' },
      { name: ':wear', dir: 'watch/wear' },
      { name: ':feature:login', dir: 'feature/login' },
      { name: ':lib', dir: 'lib' },
    ]);
    expect(gradleIncludes("include '../x', '/etc', ':node_modules:y', ':ok'")).toEqual([
      { name: ':ok', dir: 'ok' },
    ]);
    expect(gradleIncludes('include(":a")\nproject(":a").projectDir = file("../../a")\n')).toEqual([]);
  });

  it('normalises catalog keys like Gradle accessors and resolves version.ref', () => {
    const c = catalogOf(
      '[plugins]\nandroid-application = { id = "com.android.application", version.ref = "agp" }\nkotlin_android = "org.jetbrains.kotlin.android:2.1.0"\n\n[versions]\nagp = "8.7.0" # comment\ncompile-sdk = "35"\n',
    );
    expect(c.plugins.get('android.application')).toBe('com.android.application');
    expect(c.pluginVersions.get('android.application')).toBe('8.7.0');
    expect(c.plugins.get('kotlin.android')).toBe('org.jetbrains.kotlin.android');
    expect(c.versions.get('compile.sdk')).toBe('35');
  });
});

describe('API level and build-tools (R2)', () => {
  const ctx = (over: Partial<LookupCtx> = {}): LookupCtx => ({
    catalog: catalogOf('[versions]\ncompileSdk = "36"\nsdk = "37"\nsdkMinor = "1"\nbuildTools = "36.0.0"\n'),
    rootScript: '',
    gradleProperties: '',
    ...over,
  });

  it.each([
    ['android { compileSdk 34 }', '34'],
    ['android {\n  compileSdk = 34\n}', '34'],
    ['android {\n  compileSdkVersion 34\n}', '34'],
    ['android {\n  compileSdkVersion(34)\n}', '34'],
    ['android {\n  compileSdkVersion "android-34"\n}', '34'],
    ['android {\n  compileSdk = 36\n  compileSdkMinor = 1\n}', '36.1'],
    ['android { compileSdk { version = release(37) { minorApiLevel = 2 } } }', '37.2'],
    [
      'android {\n  compileSdk {\n    version = release(37) {\n      minorApiLevel = 2\n    }\n  }\n}',
      '37.2',
    ],
    ['android {\n  compileSdk {\n    version = release(36)\n  }\n}', '36'],
    ['android {\n  compileSdk {\n    version = release(37) { minorApiLevel = 0 }\n  }\n}', '37'],
    ['android { compileSdk = libs.versions.compileSdk.get().toInt() }', '36'],
    ['android { compileSdk libs.versions.compileSdk.get().toInteger() }', '36'],
    [
      'android { compileSdk { version = release(libs.versions.sdk.get().toInt()) { minorApiLevel = libs.versions.sdkMinor.get().toInt() } } }',
      '37.1',
    ],
  ])('%s -> %s', (script, api) => {
    expect(readCompileSdk(script, ctx())).toEqual({ api });
  });

  it('reads root ext values (React Native templates) and gradle.properties', () => {
    const rn = ctx({ rootScript: 'buildscript {\n  ext {\n    compileSdkVersion = 35\n  }\n}\n' });
    expect(readCompileSdk('android { compileSdkVersion rootProject.ext.compileSdkVersion }', rn)).toEqual({
      api: '35',
    });
    const props = ctx({ gradleProperties: 'android.compileSdk=34\n' });
    expect(
      readCompileSdk('android { compileSdk = property("android.compileSdk").toString().toInt() }', props),
    ).toEqual({
      api: '34',
    });
    expect(
      readCompileSdk(
        'android { compileSdk = providers.gradleProperty("android.compileSdk").get().toInt() }',
        props,
      ),
    ).toEqual({ api: '34' });
  });

  it('unreadable forms give the raw text, never a level; no compileSdk gives nothing', () => {
    expect(readCompileSdk('android { compileSdk = Versions.compileSdk }', ctx())).toEqual({
      raw: 'compileSdk Versions.compileSdk',
    });
    expect(
      readCompileSdk('android { compileSdk { version = preview("Baklava") } }', ctx()).api,
    ).toBeUndefined();
    expect(
      readCompileSdk('android { compileSdk = libs.versions.missing.get().toInt() }', ctx()).api,
    ).toBeUndefined();
    expect(readCompileSdk('android { compileSdk rootProject.ext.nope }', ctx()).api).toBeUndefined();
    expect(readCompileSdk('android { namespace = "x" }', ctx())).toEqual({});
  });

  it('reads buildToolsVersion in both script forms and from the catalog; absent stays absent', () => {
    expect(readBuildTools('android {\n  buildToolsVersion "34.0.0"\n}', ctx())).toBe('34.0.0');
    expect(readBuildTools("android {\n  buildToolsVersion '35.0.1'\n}", ctx())).toBe('35.0.1');
    expect(readBuildTools('android {\n  buildToolsVersion = "36.0.0"\n}', ctx())).toBe('36.0.0');
    expect(readBuildTools('android {\n  buildToolsVersion("37.0.0")\n}', ctx())).toBe('37.0.0');
    expect(readBuildTools('android { buildToolsVersion = libs.versions.buildTools.get() }', ctx())).toBe(
      '36.0.0',
    );
    expect(readBuildTools('android { compileSdk 34 }', ctx())).toBeUndefined();
  });

  it('detection: the highest readable level and build-tools over the modules; an unreadable module is named', () => {
    const d = android({
      'settings.gradle.kts': 'include(":app", ":lib", ":legacy")\n',
      'app/build.gradle.kts':
        'plugins { id("com.android.application") }\nandroid { compileSdk = 35\n buildToolsVersion = "35.0.0" }\n',
      'lib/build.gradle.kts':
        'plugins { id("com.android.library") }\nandroid { compileSdk = 34\n buildToolsVersion = "34.0.0" }\n',
      'legacy/build.gradle.kts':
        'plugins { id("com.android.library") }\nandroid { compileSdk = Versions.sdk }\n',
    });
    expect(d?.params).toMatchObject({
      androidApi: '35',
      androidApiFrom: 'app/build.gradle.kts',
      buildTools: '35.0.0',
      buildToolsFrom: 'app/build.gradle.kts',
      androidApiUnread: 'legacy/build.gradle.kts: compileSdk Versions.sdk',
    });
  });
});

describe('the SDK tools never guess (R2)', () => {
  const platform = TOOLS['android-platform'];
  const buildTools = TOOLS['android-build-tools'];

  it('platform: an unknown or unread level is failed with the file; a read level names android-<api>', () => {
    expect(platform?.undetermined?.({})).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('unknown'),
    });
    const mixed = platform?.undetermined?.({
      androidApi: '37.2',
      androidApiFrom: 'android/app/build.gradle.kts',
      androidApiUnread: 'android/legacy/build.gradle.kts: compileSdk Versions.sdk',
    });
    expect(mixed?.status).toBe('failed');
    expect(mixed?.detail).toContain('android/legacy/build.gradle.kts');
    expect(mixed?.detail).toContain('platforms;android-37.2 read from android/app/build.gradle.kts');
    expect(platform?.undetermined?.({ androidApi: '37.2' })).toBeNull();
    expect(platform?.manual?.({ androidApi: '37.2' }, 'linux')).toBe('sdkmanager "platforms;android-37.2"');
  });

  it('build-tools: absent is skipped as the plugin default; set is checked', () => {
    expect(buildTools?.undetermined?.({ androidApiFrom: 'app/build.gradle' })).toEqual({
      status: 'skipped',
      detail:
        'buildToolsVersion is not set in app/build.gradle: the Android Gradle plugin uses its default build-tools',
    });
    expect(buildTools?.undetermined?.({ buildTools: '36.0.0' })).toBeNull();
    expect(buildTools?.manual?.({ buildTools: '36.0.0' }, 'linux')).toBe('sdkmanager "build-tools;36.0.0"');
  });

  it('no default API level or invented build-tools is left in the stack table', () => {
    const src = readFileSync(join(__dirname, '../src/toolchain/stacks.ts'), 'utf8');
    expect(src).not.toMatch(/\?\?\s*'34'/);
    expect(src).not.toMatch(/p\.buildTools \?\? `\$\{/);
  });

  it('MAUI: build-tools <API>.0.0 stated explicitly; a target framework from a property is an unread level', () => {
    const maui = (tfms: string) =>
      detectStacks(
        viewOf(
          fixture({
            'App.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>${tfms}</TargetFrameworks><UseMaui>true</UseMaui></PropertyGroup></Project>`,
          }),
          'linux',
        ),
      ).find((d) => d.id === 'dotnet-maui');
    expect(maui('net8.0-android;net8.0-ios')?.params).toMatchObject({
      androidApi: '34',
      buildTools: '34.0.0',
    });
    const prop = maui('$(MyTargets)')?.params;
    expect(prop?.androidApi).toBeUndefined();
    expect(prop?.androidApiUnread).toBe('App.csproj: the Android target framework comes from a property');
  });
});
