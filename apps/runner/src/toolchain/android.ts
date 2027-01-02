/**
 * Native Android projects (docs/RUNNER.md "Toolchain and environment"): where the Android modules of a Gradle build are,
 * and which SDK platform and build-tools they ask for. Pure functions over a `RepoView`: no directory is walked here.
 * The Gradle roots come from the `settings.gradle(.kts)` files in the depth-limited file list; the modules they
 * `include` are read by path, so a module deeper than that list (`android/app/src/main/AndroidManifest.xml`) is still
 * found while `node_modules`, `.git`, `build` and the like are never entered.
 */

import { SKIP_DIRS } from './skip-dirs.ts';
import type { Detection, Params, RepoView } from './types.ts';
import { versionAtLeast } from './version.ts';

const ANDROID_PLUGINS = new Set(['com.android.application', 'com.android.library']);
/** Gradle roots looked at (shallow first) and modules per root: bounds the reads on any repository. */
const MAX_ROOTS = 5;
const MAX_MODULES = 64;
/** Longest `compileSdk { ... }` block read, and longest raw text quoted in a message. */
const MAX_BLOCK = 600;
const MAX_RAW = 80;

/** A parsed `gradle/libs.versions.toml`: keys normalised like Gradle's accessors (`-` and `_` become `.`). */
export interface Catalog {
  /** `[plugins]` alias -> plugin id. */
  plugins: Map<string, string>;
  /** `[versions]` alias -> version. */
  versions: Map<string, string>;
  /** `[plugins]` alias -> its version (direct or through `version.ref`), when the entry names one. */
  pluginVersions: Map<string, string>;
}

/** Where a reference in a build script is looked up: the catalog, the root build script and `gradle.properties`. */
export interface LookupCtx {
  catalog: Catalog;
  rootScript: string;
  gradleProperties: string;
}

const EMPTY_CTX: LookupCtx = {
  catalog: { plugins: new Map(), versions: new Map(), pluginVersions: new Map() },
  rootScript: '',
  gradleProperties: '',
};

/** The SDK package of an API level: `platforms;android-37.2`, `platforms;android-34`. */
export const platformPackage = (api: string): string => `platforms;android-${api}`;

const at = (dir: string, file: string): string => (dir ? `${dir}/${file}` : file);
const folderOf = (file: string): string => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
const depthOf = (dir: string): number => (dir ? dir.split('/').length : 0);
const normKey = (key: string): string => key.replace(/[-_]/g, '.');
const clipRaw = (s: string): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > MAX_RAW ? `${one.slice(0, MAX_RAW - 3)}...` : one;
};

/** Build script text without comments (`//` after `:` is kept, so `https://` survives). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * A module folder relative to the repository, or null when it must not be read: absolute, a `..` segment (`repo.read`
 * joins onto the repository root, so it would leave it) or a build/dependency folder.
 */
function safeDir(dir: string): string | null {
  const d = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^\//.test(d) || /^[A-Za-z]:/.test(d)) return null;
  const parts = d.split('/').filter((s) => s !== '' && s !== '.');
  if (parts.some((s) => s === '..' || SKIP_DIRS.has(s))) return null;
  return parts.join('/');
}

/** From `(` at `open`, the text up to its matching `)` or `}` (the same kind), or null when it does not close soon. */
function balanced(text: string, open: number, max: number): string | null {
  const o = text[open];
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < Math.min(text.length, open + max); i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

/**
 * The modules a settings script includes: `include(":app", ":wear")`, `include ':app', ':lib'`, nested `:feature:login`
 * (folder `feature/login`), and `project(":x").projectDir = file("path")`. `includeBuild` is not a module. Unsafe folders
 * are dropped (see `safeDir`).
 */
export function gradleIncludes(settings: string): Array<{ name: string; dir: string }> {
  const text = stripComments(settings);
  const names: string[] = [];
  const re = /\binclude\b\s*(\()?/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const args = m[1]
      ? (balanced(text, m.index + m[0].length - 1, 4000) ?? '')
      : (text.slice(m.index + m[0].length).split('\n')[0] ?? '');
    for (const q of args.matchAll(/["']([^"'\n]+)["']/g)) if (q[1]) names.push(q[1]);
    if (names.length > MAX_MODULES * 2) break;
  }
  const dirOf = new Map<string, string>();
  const pd =
    /project\(\s*["']([^"']+)["']\s*\)\.projectDir\s*=\s*(?:new\s+File\(\s*(?:rootDir|settingsDir)\s*,\s*|file\(\s*)["']([^"']+)["']/g;
  for (const m of text.matchAll(pd)) if (m[1] && m[2]) dirOf.set(m[1].replace(/^:/, ''), m[2]);
  const out: Array<{ name: string; dir: string }> = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.replace(/^:/, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const dir = safeDir(dirOf.get(name) ?? name.replace(/:/g, '/'));
    if (dir === null || dir === '') continue;
    out.push({ name: `:${name}`, dir });
    if (out.length >= MAX_MODULES) break;
  }
  return out;
}

/** The first quoted string of a TOML value, or of `key = "..."` inside an inline table. */
function tomlString(value: string, key?: string): string | undefined {
  if (key) return new RegExp(`(?:^|[{,\\s])${key.replace(/\./g, '\\.')}\\s*=\\s*"([^"]*)"`).exec(value)?.[1];
  return /^\s*"([^"]*)"/.exec(value)?.[1];
}

/** A small line parser of the `[versions]` and `[plugins]` tables of a version catalog. */
export function catalogOf(toml: string): Catalog {
  const catalog: Catalog = { plugins: new Map(), versions: new Map(), pluginVersions: new Map() };
  const refs = new Map<string, string>();
  let table = '';
  for (const line of toml.split('\n')) {
    const l = line.replace(/\s+#.*$/, '').trim();
    if (!l || l.startsWith('#')) continue;
    const head = /^\[([^\]]+)\]$/.exec(l);
    if (head?.[1]) {
      table = head[1].trim();
      continue;
    }
    const kv = /^"?([A-Za-z0-9_.-]+)"?\s*=\s*(.+)$/.exec(l);
    if (!kv?.[1] || !kv[2]) continue;
    const key = normKey(kv[1]);
    const value = kv[2];
    if (table === 'versions') {
      const v = tomlString(value) ?? tomlString(value, 'strictly') ?? tomlString(value, 'require');
      if (v !== undefined) catalog.versions.set(key, v);
    } else if (table === 'plugins') {
      const plain = tomlString(value);
      if (plain !== undefined) {
        const [id, version] = plain.split(':');
        if (id) catalog.plugins.set(key, id);
        if (version) catalog.pluginVersions.set(key, version);
        continue;
      }
      const id = tomlString(value, 'id');
      if (!id) continue;
      catalog.plugins.set(key, id);
      const version = tomlString(value, 'version');
      const ref = tomlString(value, 'version.ref');
      if (version) catalog.pluginVersions.set(key, version);
      else if (ref) refs.set(key, normKey(ref));
    }
  }
  for (const [key, ref] of refs) {
    const v = catalog.versions.get(ref);
    if (v) catalog.pluginVersions.set(key, v);
  }
  return catalog;
}

/** `<key> = <value>` in the root build script (an `ext` block) or `key=value` in `gradle.properties`. */
function lookupProperty(key: string, ctx: LookupCtx): string | undefined {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prop = new RegExp(`^\\s*${k}\\s*[=:]\\s*(\\S+)\\s*$`, 'm').exec(ctx.gradleProperties)?.[1];
  if (prop) return prop;
  return new RegExp(`(?:^|[^\\w.])${k}\\s*=\\s*["']?([\\w.]+)["']?`, 'm').exec(
    stripComments(ctx.rootScript),
  )?.[1];
}

/**
 * The value of a build-script expression: a literal (`34`, `"34.0.0"`), a catalog version (`libs.versions.sdk.get()`,
 * with or without `.toInt()`), a root `ext`/`extra` value or a Gradle property. Undefined when it cannot be read.
 */
export function resolveValue(expr: string, ctx: LookupCtx): string | undefined {
  const e = expr
    .trim()
    .replace(/\s+as\s+(?:Integer|int)$/, '')
    .replace(/(?:\.toInt(?:eger)?\(\)|\.toString\(\))+$/, '')
    .replace(/\.get\(\)$/, '')
    .trim();
  const lit = /^["']?([\d.]+)["']?$/.exec(e)?.[1];
  if (lit) return lit;
  const cat = /^\w+\.versions\.([\w.]+)$/.exec(e)?.[1];
  if (cat) return ctx.catalog.versions.get(normKey(cat));
  const ext =
    /^(?:rootProject\.|project\.)?(?:ext|extra)\.(\w+)$/.exec(e)?.[1] ??
    /^(?:rootProject\.|project\.)?(?:ext|extra)\s*\[\s*["'](\w+)["']\s*\]$/.exec(e)?.[1] ??
    /^(?:project\.)?(?:property|findProperty)\(\s*["']([\w.]+)["']\s*\)$/.exec(e)?.[1] ??
    /^providers\.gradleProperty\(\s*["']([\w.]+)["']\s*\)$/.exec(e)?.[1] ??
    /^rootProject\.(\w+)$/.exec(e)?.[1];
  if (ext) return lookupProperty(ext, ctx);
  return undefined;
}

/**
 * The value set for a property in any of the forms `name 34`, `name = 34`, `name(34)` (first occurrence), up to the end of
 * the line, a `;` or a closing `}`; undefined when the property is not set.
 */
function assignedValue(text: string, name: RegExp): string | undefined {
  const re = new RegExp(`${name.source}\\s*(=|\\(|[ \\t]+)\\s*([^\\n;}]+)`);
  const m = re.exec(text);
  if (!m?.[2]) return undefined;
  const value = m[2].trim();
  return m[1] === '(' ? value.replace(/\)$/, '').trim() : value;
}

const isInt = (v: string | undefined): v is string => v !== undefined && /^\d+$/.test(v);

/** `37` and minor `2` -> `37.2`; minor 0 or none -> `37`. */
const withMinor = (major: string, minor: string | undefined): string =>
  minor && Number(minor) > 0 ? `${Number(major)}.${Number(minor)}` : `${Number(major)}`;

/**
 * The API level one build script compiles against: `api` (`34`, `37.2`) when readable; `raw` (the unreadable text)
 * when `compileSdk` is set in a way this cannot read; neither when the script has no `compileSdk` at all.
 */
export function readCompileSdk(script: string, ctx: LookupCtx = EMPTY_CTX): { api?: string; raw?: string } {
  const text = stripComments(script);
  const minorOf = (): { ok: boolean; minor?: string } => {
    const m = /\bcompileSdkMinor\b\s*(?:=\s*|\(\s*|\s+)([^\s;)]+)/.exec(text)?.[1];
    if (m === undefined) return { ok: true };
    const v = resolveValue(m, ctx);
    return isInt(v) ? { ok: true, minor: v } : { ok: false };
  };

  // The block form (AGP 8.13+): compileSdk { version = release(37) { minorApiLevel = 2 } }
  const block = /\bcompileSdk\s*\{/.exec(text);
  if (block) {
    const inner = balanced(text, block.index + block[0].length - 1, MAX_BLOCK);
    if (inner === null) return { raw: clipRaw(text.slice(block.index, block.index + MAX_RAW)) };
    const release = /\brelease\(/.exec(inner);
    const major = release
      ? (balanced(inner, release.index + release[0].length - 1, MAX_BLOCK) ?? undefined)
      : undefined;
    const minorExpr = assignedValue(inner, /\bminorApiLevel\b/);
    const majorV = major === undefined ? undefined : resolveValue(major, ctx);
    const minorV = minorExpr === undefined ? undefined : resolveValue(minorExpr, ctx);
    if (isInt(majorV) && (minorExpr === undefined || isInt(minorV)))
      return { api: withMinor(majorV, minorV) };
    return { raw: clipRaw(`compileSdk { ${inner} }`) };
  }

  // The classic forms: compileSdk 34, compileSdk = 34, compileSdkVersion 34, compileSdkVersion(34), "android-34"
  const expr = assignedValue(text, /\bcompileSdk(?:Version)?\b/);
  if (expr === undefined) return {};
  const named = /^["']android-(\d+)(?:\.(\d+))?["']$/.exec(expr);
  if (named?.[1]) {
    const mi = minorOf();
    return mi.ok ? { api: withMinor(named[1], named[2] ?? mi.minor) } : { raw: clipRaw(expr) };
  }
  const v = resolveValue(expr, ctx);
  if (!isInt(v)) return { raw: clipRaw(`compileSdk ${expr}`) };
  const mi = minorOf();
  return mi.ok ? { api: withMinor(v, mi.minor) } : { raw: clipRaw(`compileSdk ${expr}`) };
}

/** `buildToolsVersion` of one build script (`"34.0.0"`, `= "34.0.0"`, `("34.0.0")`, a catalog reference), if set. */
export function readBuildTools(script: string, ctx: LookupCtx = EMPTY_CTX): string | undefined {
  const expr = assignedValue(stripComments(script), /\bbuildToolsVersion\b/);
  if (expr === undefined) return undefined;
  const v = resolveValue(expr, ctx);
  return v && /^\d+(\.\d+)*$/.test(v) ? v : undefined;
}

/** Whether a build script applies the Android plugin, or only declares it (`apply false`, a root build script). */
export function androidPluginUse(script: string, catalog: Catalog): { applied: boolean; declared: boolean } {
  const text = stripComments(script);
  let applied = false;
  let declared = false;
  const note = (index: number) => {
    const rest = text.slice(index).split('\n')[0] ?? '';
    if (/\bapply\s*\(?\s*false\b/.test(rest)) declared = true;
    else applied = true;
  };
  for (const m of text.matchAll(/\bcom\.android\.(?:application|library)\b(?![.:\w-])/g)) note(m.index ?? 0);
  for (const m of text.matchAll(/\balias\(\s*\w+\.plugins\.([\w.]+?)\s*\)/g)) {
    const id = m[1] ? catalog.plugins.get(normKey(m[1])) : undefined;
    if (id && ANDROID_PLUGINS.has(id)) note(m.index ?? 0);
  }
  return { applied, declared: declared || applied };
}

/** The Gradle roots: folders of the settings scripts, else of the build scripts (shallow first, bounded). */
export function gradleRoots(repo: RepoView): { roots: string[]; withSettings: boolean } {
  const settings = repo.files.filter((f) => /(^|\/)settings\.gradle(\.kts)?$/.test(f));
  const pick = (files: string[]) =>
    [...new Set(files.map(folderOf))]
      .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))
      .slice(0, MAX_ROOTS);
  if (settings.length) return { roots: pick(settings), withSettings: true };
  return {
    roots: pick(repo.files.filter((f) => /(^|\/)build\.gradle(\.kts)?$/.test(f))),
    withSettings: false,
  };
}

const readScript = (repo: RepoView, dir: string): { path: string; text: string } | null => {
  for (const name of ['build.gradle.kts', 'build.gradle']) {
    const path = at(dir, name);
    const text = repo.read(path);
    if (text !== null) return { path, text };
  }
  return null;
};

/**
 * A native Android project: a module that applies the Android application or library plugin (named directly or
 * through `gradle/libs.versions.toml`) or has `src/main/AndroidManifest.xml`. Params: `androidApi` (the highest level
 * read), `androidApiFrom`, `androidApiUnread` (`<file>: <what could not be read>`), `buildTools`, `buildToolsFrom`,
 * `agpVersion`.
 */
export function detectAndroid(repo: RepoView): Detection | null {
  const { roots, withSettings } = gradleRoots(repo);
  if (!roots.length) return null;
  let evidence: string | undefined;
  let declaredIn: string | undefined;
  let api: { value: string; from: string } | undefined;
  let buildTools: { value: string; from: string } | undefined;
  let unread: string | undefined;
  let agpVersion: string | undefined;
  let androidModules = 0;

  for (const root of roots) {
    const tomlText = repo.read(at(root, 'gradle/libs.versions.toml'));
    const catalog = tomlText === null ? EMPTY_CTX.catalog : catalogOf(tomlText);
    const rootScript = readScript(repo, root);
    const ctx: LookupCtx = {
      catalog,
      rootScript: rootScript?.text ?? '',
      gradleProperties: repo.read(at(root, 'gradle.properties')) ?? '',
    };
    for (const [key, id] of catalog.plugins)
      if (ANDROID_PLUGINS.has(id)) agpVersion ??= catalog.pluginVersions.get(key);

    // The modules: the root itself, what settings includes, and build scripts already in the file list below the root.
    const modules = new Set<string>([root]);
    if (withSettings) {
      const settings =
        repo.read(at(root, 'settings.gradle.kts')) ?? repo.read(at(root, 'settings.gradle')) ?? '';
      for (const m of gradleIncludes(settings)) {
        const dir = safeDir(at(root, m.dir));
        if (dir !== null) modules.add(dir);
      }
    }
    for (const f of repo.files) {
      if (modules.size >= MAX_MODULES + 1) break;
      if (!/(^|\/)build\.gradle(\.kts)?$/.test(f)) continue;
      const dir = folderOf(f);
      if (withSettings ? root === '' || dir === root || dir.startsWith(`${root}/`) : dir === root)
        modules.add(dir);
    }

    for (const dir of [...modules].slice(0, MAX_MODULES + 1)) {
      const script = dir === root ? rootScript : readScript(repo, dir);
      const manifestPath = at(dir, 'src/main/AndroidManifest.xml');
      const hasManifest = repo.files.includes(manifestPath) || repo.read(manifestPath, 1) !== null;
      const use = script ? androidPluginUse(script.text, catalog) : { applied: false, declared: false };
      if (use.declared && script) declaredIn ??= script.path;
      if (!use.applied && !hasManifest) continue;
      androidModules++;
      if (use.applied && script) evidence ??= script.path;
      const from = script?.path ?? manifestPath;
      const level = script ? readCompileSdk(script.text, ctx) : {};
      if (level.api) {
        if (!api || !versionAtLeast(api.value, level.api)) api = { value: level.api, from };
      } else unread ??= `${from}: ${level.raw ?? 'no compileSdk'}`;
      const bt = script ? readBuildTools(script.text, ctx) : undefined;
      if (bt && (!buildTools || !versionAtLeast(buildTools.value, bt))) buildTools = { value: bt, from };
      if (!evidence && hasManifest) evidence = manifestPath;
    }
  }

  if (!androidModules && !declaredIn) return null;
  if (!androidModules && declaredIn)
    unread ??= `${declaredIn}: the Android plugin is declared, but no module that applies it was found`;
  const params: Params = {
    ...(api ? { androidApi: api.value, androidApiFrom: api.from } : {}),
    ...(unread ? { androidApiUnread: unread } : {}),
    ...(buildTools ? { buildTools: buildTools.value, buildToolsFrom: buildTools.from } : {}),
    ...(agpVersion ? { agpVersion } : {}),
  };
  return { id: 'android', name: 'Android', evidence: evidence ?? (declaredIn as string), params };
}
