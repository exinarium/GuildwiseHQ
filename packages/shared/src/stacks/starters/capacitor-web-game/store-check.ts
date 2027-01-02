/**
 * The store check for a children's app: scripts/store-check.mjs, its rules (store-check/rules.json), its help page and
 * its tests with a clean example app and one failing example per rule. The script holds no rule text; see
 * store-rules.ts.
 */
import { STORE_RULES } from './store-rules.ts';

const STORE_CHECK = String.raw`import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The store check for a children's app. It reads files only: no network, no other programs.
// Every rule and every word of the report comes from store-check/rules.json; see store-check/README.md.

const project = join(dirname(fileURLToPath(import.meta.url)), '..');

export const KINDS = ['lines', 'dependency', 'file-present', 'privacy-manifest'];
export const SCOPES = [
  'web',
  'web-code',
  'capacitor-config',
  'npm',
  'android-manifest',
  'android-gradle',
  'ios-plist',
  'ios-code',
  'ios-packages',
];
const TEXT_FILE = /\.(html?|m?js|css|json|svg|txt|xml|webmanifest)$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SECURE = 'https:' + '//';
const FIELD = { title: 'title', message: 'message', whatToDo: 'what-to-do text' };

const posix = (p) => p.split(sep).join('/');

function walk(dir, skip = []) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      const f = join(dir, n);
      if (!statSync(f).isDirectory()) return [f];
      return n === 'node_modules' || skip.includes(n) ? [] : walk(f, skip);
    });
}

/** The files of one scope, as project-relative paths with forward slashes. */
export function scopeFiles(root, scope) {
  const rel = (files) => files.map((f) => posix(relative(root, f)));
  const some = (...paths) => paths.filter((p) => existsSync(join(root, p)));
  const web = () => rel(walk(join(root, 'www'))).filter((p) => TEXT_FILE.test(p));
  switch (scope) {
    case 'web':
      return web();
    case 'web-code':
      return web().filter((p) => !p.startsWith('www/__shell/') && !p.startsWith('www/__vendor/'));
    case 'capacitor-config':
      return some('capacitor.config.json');
    case 'npm':
      return some('package.json');
    case 'android-manifest':
      return [
        ...some('android/app/src/main/AndroidManifest.xml'),
        ...rel(walk(join(root, 'android', 'app', 'build', 'intermediates'))).filter((p) =>
          /\/merged_manifests?[^/]*\/(.*\/)?AndroidManifest\.xml$/.test(p),
        ),
      ];
    case 'android-gradle':
      return rel(walk(join(root, 'android'), ['build', '.gradle'])).filter((p) => /\.gradle(\.kts)?$/.test(p));
    case 'ios-plist':
      return some('ios/App/App/Info.plist');
    case 'ios-code':
      return rel(walk(join(root, 'ios', 'App', 'App'), ['public'])).filter((p) => /\.(swift|m|h)$/.test(p));
    case 'ios-packages':
      return some('ios/App/CapApp-SPM/Package.swift', 'ios/App/Podfile');
    default:
      return [];
  }
}

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const today = () => new Date().toISOString().slice(0, 10);

function regexProblem(pattern, flags) {
  try {
    new RegExp(pattern, flags ?? 'i');
    return '';
  } catch (e) {
    return String(e.message).split('\n')[0];
  }
}

function jsonLine(text, message) {
  const line = /line (\d+)/.exec(message);
  if (line) return Number(line[1]);
  const at = /position (\d+)/.exec(message);
  return at ? text.slice(0, Number(at[1])).split('\n').length : null;
}

function checkTouches(rule, touches, say) {
  if (!Array.isArray(touches) || !touches.length) return say(rule + ' does not say which store rule it touches.');
  const needs = ' Every store rule needs the address where it was read and the date it was read.';
  for (const t of touches) {
    const store = isText(t?.store) ? t.store : 'a store';
    if (!isText(t?.store) || !isText(t?.section) || !isText(t?.name))
      say(rule + ' names a store rule without its store, section or name.');
    if (!isText(t?.source) || !t.source.startsWith(SECURE))
      say(rule + ' has no source address for ' + store + '.' + needs);
    if (!isText(t?.read) || !DATE.test(t.read) || Number.isNaN(Date.parse(t.read)))
      say(rule + ' has no date for ' + store + ', or the date is not written as year-month-day.' + needs);
    else if (t.read > today()) say(rule + ' has a read date in the future for ' + store + ': ' + t.read + '.');
  }
}

function checkLooks(id, r, say) {
  const rule = 'Rule "' + id + '"';
  if (!Array.isArray(r.looksFor) || !r.looksFor.length) return say(rule + ' does not say what it looks for.');
  for (const look of r.looksFor) {
    if (r.kind === 'lines' || r.kind === 'dependency') {
      const known = r.kind === 'dependency' ? ['npm'] : SCOPES;
      if (!known.includes(look?.in))
        say(rule + ' uses "' + look?.in + '", which this check does not know. Known: ' + known.join(', ') + '.');
      const bad = isText(look?.match) ? regexProblem(look.match, look.flags) : 'there is no pattern';
      if (bad) say('The pattern of rule "' + id + '" cannot be used: ' + bad);
      const badUnless = look?.unless === undefined ? '' : regexProblem(String(look.unless), look.flags);
      if (badUnless) say('The pattern of rule "' + id + '" cannot be used: ' + badUnless);
    } else if (KINDS.includes(r.kind) && !isText(look?.file)) say(rule + ' does not name the file it looks at.');
    if (r.kind === 'privacy-manifest' && (!look?.expect || typeof look.expect !== 'object'))
      say(rule + ' does not say what the privacy file must hold.');
  }
}

/** Reads and checks the rules file. Returns { rules, problems }: each problem is one plain sentence. */
export function loadRules(file, shown = file) {
  const name = 'The rules file ' + shown;
  if (!existsSync(file)) return { problems: [name + ' is missing. The store check cannot run without it.'] };
  const text = readFileSync(file, 'utf8');
  let rules;
  try {
    rules = JSON.parse(text);
  } catch (e) {
    const line = jsonLine(text, String(e.message));
    return { problems: [name + ' cannot be read: it is not valid JSON' + (line ? ' (line ' + line + ').' : '.')] };
  }
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return { problems: [name + ' holds no rules.'] };
  const problems = [];
  const say = (s) => problems.push(s + ' (' + shown + ')');
  const report = rules.report ?? {};
  for (const k of ['title', 'notice', 'clean', 'found'])
    if (!isText(report[k])) say('The report has no "' + k + '" text.');
  if (!report.labels || typeof report.labels !== 'object') say('The report has no "labels".');
  if (!Array.isArray(report.notChecked)) say('The report has no "notChecked" list.');
  const drafts = rules.drafts ?? {};
  if (!isText(drafts.heading)) say('The privacy drafts have no "heading" text.');
  if (!drafts.labels || typeof drafts.labels !== 'object') say('The privacy drafts have no "labels".');
  for (const store of ['apple', 'google']) {
    const d = drafts[store];
    if (!d || !isText(d.title) || !Array.isArray(d.questions) || !d.questions.length) {
      say('The privacy draft for "' + store + '" has no title or no questions.');
      continue;
    }
    for (const q of d.questions)
      if (!isText(q?.question) || !(isText(q.always) || isText(q.whenFound) || isText(q.whenClean)))
        say('A question of the privacy draft for "' + store + '" has no text.');
  }
  if (!Array.isArray(rules.rules) || !rules.rules.length) {
    say('There is no list of rules.');
    return { problems };
  }
  const seen = new Set();
  for (const [i, r] of rules.rules.entries()) {
    if (!r || typeof r !== 'object') {
      say('Rule number ' + (i + 1) + ' is not a rule.');
      continue;
    }
    const id = isText(r.id) ? r.id : 'number ' + (i + 1);
    const rule = 'Rule "' + id + '"';
    if (!/^[a-z][a-z0-9-]*$/.test(r.id ?? '')) say(rule + ' has no id made of small letters, digits and dashes.');
    else if (seen.has(r.id)) say(rule + ' appears twice. Every rule needs its own id.');
    seen.add(r.id);
    for (const k of Object.keys(FIELD)) if (!isText(r[k])) say(rule + ' has no ' + FIELD[k] + '.');
    if (!KINDS.includes(r.kind))
      say(rule + ' uses "' + r.kind + '", which this check does not know. Known: ' + KINDS.join(', ') + '.');
    checkLooks(id, r, say);
    checkTouches(rule, r.touches, say);
  }
  return problems.length ? { problems } : { rules, problems };
}

const xmlText = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** A small reader for Apple property lists (XML): dict, array, string, key, true, false, integer, real, date. */
export function readPlist(text) {
  const tokens = [];
  const re = /<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->|<(\/?)([A-Za-z]+)[^>]*?(\/?)>|([^<]+)/g;
  let line = 1;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    line += text.slice(last, m.index).split('\n').length - 1;
    last = m.index;
    if (m[2]) tokens.push({ tag: m[2], close: m[1] === '/', empty: m[3] === '/', line });
    else if (m[4] !== undefined) tokens.push({ text: m[4] });
  }
  let i = 0;
  const fail = () => {
    throw new Error('not a property list');
  };
  const next = () => {
    while (i < tokens.length && tokens[i].text !== undefined && !tokens[i].text.trim()) i++;
    return tokens[i++] ?? fail();
  };
  const inner = (tag) => {
    let s = '';
    for (let t = tokens[i++]; ; t = tokens[i++]) {
      if (!t) fail();
      if (t.text !== undefined) s += t.text;
      else if (t.tag === tag && t.close) return xmlText(s);
      else fail();
    }
  };
  const lines = {};
  const value = (t, top) => {
    if (!t.tag || t.close) fail();
    if (t.tag === 'true' || t.tag === 'false') {
      if (!t.empty) inner(t.tag);
      return t.tag === 'true';
    }
    if (t.empty) return t.tag === 'array' ? [] : t.tag === 'dict' ? {} : '';
    if (t.tag === 'array') {
      const out = [];
      for (let n = next(); !(n.tag === 'array' && n.close); n = next()) out.push(value(n, false));
      return out;
    }
    if (t.tag === 'dict') {
      const out = {};
      for (let k = next(); !(k.tag === 'dict' && k.close); k = next()) {
        if (k.tag !== 'key' || k.close) fail();
        const key = inner('key').trim();
        if (top) lines[key] = k.line;
        out[key] = value(next(), false);
      }
      return out;
    }
    if (['string', 'integer', 'real', 'date', 'data'].includes(t.tag)) {
      const s = inner(t.tag);
      return t.tag === 'integer' || t.tag === 'real' ? Number(s) : s;
    }
    return fail();
  };
  let t = next();
  if (t.tag === 'plist' && !t.close) t = next();
  const root = value(t, true);
  if (!root || typeof root !== 'object' || Array.isArray(root)) fail();
  return { value: root, lines };
}

function allowList(root, rule) {
  const list = [...(rule.allow ?? [])];
  for (const f of rule.allowFiles ?? []) {
    const file = join(root, f);
    if (existsSync(file)) list.push(...JSON.parse(readFileSync(file, 'utf8')));
  }
  return (file, url) =>
    list.some((e) => url.startsWith(e.prefix) && (e.file === '*' || file === e.file || file.startsWith(e.file)));
}

const hostOf = (url) => /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/:?#]+)/i.exec(url ?? '')?.[1] ?? null;

function npmHits(root, look) {
  if (!existsSync(join(root, 'package.json'))) return [];
  const text = readFileSync(join(root, 'package.json'), 'utf8');
  const pkg = JSON.parse(text);
  const lines = text.split('\n');
  const re = new RegExp(look.match, look.flags ?? 'i');
  const names = ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {}));
  return names
    .filter((n) => re.test(n))
    .map((n) => {
      const at = lines.findIndex((l) => l.includes('"' + n + '"'));
      return { file: 'package.json', line: at < 0 ? null : at + 1, setting: n, evidence: n };
    });
}

function lineHits(root, rule, look) {
  if (look.in === 'npm') return npmHits(root, look);
  const flags = (look.flags ?? 'i').replace('g', '');
  const unless = look.unless ? new RegExp(look.unless, flags) : null;
  const allowed = allowList(root, rule);
  const out = [];
  for (const file of scopeFiles(root, look.in)) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    lines.forEach((text, n) => {
      if (unless?.test(text)) return;
      for (const m of text.matchAll(new RegExp(look.match, flags + 'g'))) {
        const url = m.groups?.url;
        if (url && allowed(file, url)) continue;
        const evidence = m[0].trim().slice(0, 200);
        out.push({ file, line: n + 1, setting: m.groups?.setting ?? null, evidence, host: hostOf(url) });
      }
    });
  }
  return out;
}

function manifestHits(root, look) {
  const file = join(root, look.file);
  if (!existsSync(file)) return [];
  let plist;
  try {
    plist = readPlist(readFileSync(file, 'utf8'));
  } catch {
    return [{ file: look.file, line: null, setting: look.file, evidence: '' }];
  }
  const { value, lines } = plist;
  const expect = look.expect;
  const out = [];
  const hit = (key, evidence) =>
    out.push({ file: look.file, line: lines[key] ?? null, setting: key, evidence: String(evidence).slice(0, 200) });
  if (value.NSPrivacyTracking !== expect.tracking) hit('NSPrivacyTracking', value.NSPrivacyTracking);
  const list = (key, allowed) => {
    const v = value[key];
    if (!Array.isArray(v) || v.some((x) => !allowed.includes(typeof x === 'string' ? x : JSON.stringify(x))))
      hit(key, JSON.stringify(v ?? null));
  };
  list('NSPrivacyTrackingDomains', expect.trackingDomains ?? []);
  list('NSPrivacyCollectedDataTypes', expect.collectedDataTypes ?? []);
  const apis = Array.isArray(value.NSPrivacyAccessedAPITypes) ? value.NSPrivacyAccessedAPITypes : [];
  for (const [category, reasons] of Object.entries(expect.requiredReasons ?? {})) {
    const entry = apis.find((a) => a?.NSPrivacyAccessedAPIType === category);
    const has = Array.isArray(entry?.NSPrivacyAccessedAPITypeReasons) ? entry.NSPrivacyAccessedAPITypeReasons : [];
    if (!reasons.every((r) => has.includes(r))) hit('NSPrivacyAccessedAPITypes', category);
  }
  return out;
}

function ruleHits(root, rule) {
  const hits = [];
  for (const look of rule.looksFor) {
    if (rule.kind === 'lines' || rule.kind === 'dependency') hits.push(...lineHits(root, rule, look));
    else if (rule.kind === 'privacy-manifest') hits.push(...manifestHits(root, look));
    else if (!existsSync(join(root, look.file)))
      hits.push({ file: look.file, line: null, setting: look.file, evidence: '' });
  }
  return hits.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

/** Runs every rule over the app in root. Returns { findings } in rule order, then file, then line. */
export function runChecks(root, rules) {
  const findings = [];
  for (const rule of rules.rules) {
    const seen = new Set();
    for (const h of ruleHits(root, rule)) {
      const key = h.file + ':' + (h.line ?? h.setting);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: rule.id,
        message: rule.message,
        whatToDo: rule.whatToDo,
        file: h.file,
        line: h.line,
        setting: h.setting,
        evidence: h.evidence,
        touches: rule.touches,
        host: h.host ?? null,
      });
    }
  }
  return { findings };
}

/** The findings as JSON, for other tools. */
export function findingsJson(result, rules, rulesFile) {
  return {
    version: 1,
    passed: result.findings.length === 0,
    notice: rules.report.notice,
    rulesFile,
    findings: result.findings.map(({ host, ...f }) => f),
  };
}

const fill = (text, values) => text.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));

/** The plain-words report. */
export function renderReport(result, rules) {
  const r = rules.report;
  const l = r.labels;
  const out = [r.title, '', r.notice, ''];
  out.push(result.findings.length ? fill(r.found, { count: result.findings.length }) : r.clean, '');
  result.findings.forEach((f, n) => {
    let where = f.file;
    if (f.line !== null) where += ', ' + l.line + ' ' + f.line;
    if (f.setting && f.setting !== f.file) where += ' (' + l.setting + ' ' + f.setting + ')';
    const stores = f.touches.map((t) => t.store + ', ' + t.section + ' "' + t.name + '"').join('; ');
    out.push(n + 1 + '. ' + f.message);
    out.push('   ' + l.where + ': ' + where);
    out.push('   ' + l.storeRule + ': ' + stores);
    out.push('   ' + l.whatToDo + ': ' + f.whatToDo);
    out.push('');
  });
  out.push(l.notChecked, ...r.notChecked.map((s) => '- ' + s));
  return out.join('\n') + '\n';
}

/** The drafts of Apple's App Privacy answers and Google Play's Data safety answers, as { json, markdown }. */
export function renderDrafts(result, rules) {
  const d = rules.drafts;
  const byId = new Map(rules.rules.map((r) => [r.id, r]));
  const withData = result.findings.filter((f) => byId.get(f.rule)?.privacy);
  const found = withData.length > 0;
  const unique = (a) => [...new Set(a)];
  const stores = ['apple', 'google'].map((store) => {
    const dataTypes = unique(
      withData.flatMap((f) => (byId.get(f.rule).privacy[store] ?? []).map((t) => fill(t, { host: f.host ?? f.file }))),
    );
    const titles = unique(withData.map((f) => byId.get(f.rule).title));
    const values = { dataTypes: dataTypes.join('; '), rules: titles.join(', ') };
    const questions = d[store].questions
      .filter((q) => found || !q.onlyWhenFound)
      .map((q) => ({
        id: q.id,
        question: q.question,
        answer: fill(q.always ?? (found ? (q.whenFound ?? q.whenClean) : (q.whenClean ?? q.whenFound)), values),
      }));
    return { store, title: d[store].title, source: d[store].source, read: d[store].read, questions };
  });
  const json = { version: 1, draft: true, heading: d.heading, stores };
  const md = [d.heading, '', '# ' + d.title, ''];
  for (const s of stores) {
    md.push('## ' + s.title, '', d.labels.source + ': ' + s.source + ' (' + d.labels.read + ' ' + s.read + ')', '');
    for (const q of s.questions) md.push('### ' + q.question, '', d.labels.answer + ': ' + q.answer, '');
  }
  return { json, markdown: md.join('\n') };
}

function option(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? resolve(argv[i + 1]) : fallback;
}

function shownPath(base, file) {
  const r = posix(relative(base, file));
  return r.startsWith('..') || isAbsolute(r) ? file : r;
}

/** Runs the check: 0 when nothing was found, 1 with findings, 2 when the check cannot run. */
export function main(argv) {
  try {
    const root = option(argv, '--root', project);
    const rulesFile = option(argv, '--rules', join(project, 'store-check', 'rules.json'));
    const out = option(argv, '--out', join(root, 'build', 'store-check'));
    const shown = shownPath(project, rulesFile);
    const { rules, problems } = loadRules(rulesFile, shown);
    if (problems.length) {
      for (const p of problems) console.error(p);
      return 2;
    }
    if (!existsSync(join(root, 'www', 'index.html'))) {
      console.error('The app is not built yet, so there is nothing to check. Run pnpm run build:web first.');
      return 2;
    }
    const result = runChecks(root, rules);
    const report = renderReport(result, rules);
    const drafts = renderDrafts(result, rules);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'report.txt'), report);
    writeFileSync(join(out, 'findings.json'), JSON.stringify(findingsJson(result, rules, shown), null, 2) + '\n');
    writeFileSync(join(out, 'privacy-drafts.md'), drafts.markdown);
    writeFileSync(join(out, 'privacy-drafts.json'), JSON.stringify(drafts.json, null, 2) + '\n');
    console.log(report);
    return result.findings.length ? 1 : 0;
  } catch (e) {
    console.error(
      'The store check stopped because of an unexpected problem: ' + String(e?.message ?? e).split('\n')[0],
    );
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
`;

const EXAMPLES = String.raw`// Example apps for the store check: one clean app, and for each rule a change that breaks that rule only.
// Addresses are written in two parts so that no full address sits in this file.

const W3 = 'http:' + '//www.w3.org/2000/svg';
const APPLE_DTD = 'http:' + '//www.apple.com/DTDs/PropertyList-1.0.dtd';
const ANDROID_NS = 'http:' + '//schemas.android.com/apk/res/android';
const TOOLS_NS = 'http:' + '//schemas.android.com/tools';
const CAPACITOR_HELP = 'https:' + '//capacitorjs.com/docs/apis';

const PLIST_HEAD =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "' +
  APPLE_DTD +
  '">\n<plist version="1.0">\n';

export const PRIVACY =
  PLIST_HEAD +
  '<dict>\n\t<key>NSPrivacyTracking</key>\n\t<false/>\n\t<key>NSPrivacyTrackingDomains</key>\n\t<array/>\n' +
  '\t<key>NSPrivacyCollectedDataTypes</key>\n\t<array/>\n\t<key>NSPrivacyAccessedAPITypes</key>\n\t<array>\n' +
  '\t\t<dict>\n\t\t\t<key>NSPrivacyAccessedAPIType</key>\n' +
  '\t\t\t<string>NSPrivacyAccessedAPICategoryUserDefaults</string>\n' +
  '\t\t\t<key>NSPrivacyAccessedAPITypeReasons</key>\n\t\t\t<array>\n\t\t\t\t<string>CA92.1</string>\n' +
  '\t\t\t</array>\n\t\t</dict>\n\t</array>\n</dict>\n</plist>\n';

const INFO_PLIST =
  PLIST_HEAD +
  '<dict>\n\t<key>CFBundleDisplayName</key>\n\t<string>Star Pond</string>\n' +
  '\t<key>UISupportedInterfaceOrientations</key>\n\t<array>\n\t\t<string>UIInterfaceOrientationPortrait</string>\n' +
  '\t</array>\n</dict>\n</plist>\n';

const MANIFEST =
  '<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="' +
  ANDROID_NS +
  '">\n    <application\n        android:allowBackup="false"\n        android:label="@string/app_name">\n' +
  '        <activity android:name=".MainActivity" android:exported="true" />\n    </application>\n</manifest>\n';

const INDEX =
  '<!doctype html>\n<html lang="en">\n  <head>' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; frame-src \'none\'">' +
  '<script src="__shell/lib/capacitor.js"></script><script src="__shell/links.js"></script>\n' +
  '    <title>Star Pond</title>\n  </head>\n  <body>\n' +
  '    <a href="level2.html">Next level</a>\n' +
  '    <button type="button" onclick="GameShell.openLink(\'mailto:hello@example.org\')">Write to us</button>\n' +
  '    <img src="img/star.svg" alt="">\n    <script src="game.js"></script>\n  </body>\n</html>\n';

const GAME =
  "var score = Number(localStorage.getItem('score') || 0);\n" +
  "document.querySelector('button').addEventListener('click', function () {\n" +
  "  score += 1;\n  localStorage.setItem('score', String(score));\n});\n";

const PACKAGE = {
  name: 'star-pond',
  private: true,
  dependencies: { '@capacitor/android': '9.0.0', '@capacitor/core': '9.0.0', '@capacitor/ios': '9.0.0' },
  devDependencies: { '@biomejs/biome': '2.3.0', '@capacitor/cli': '9.0.0', '@playwright/test': '1.56.0' },
};

const URL_ALLOW = [
  { file: '*', prefix: 'http:' + '//www.w3.org/', reason: 'XML names' },
  { file: 'www/__shell/lib/', prefix: 'https:' + '//capacitorjs.com/', reason: 'help addresses' },
];

const APP_GRADLE =
  "apply plugin: 'com.android.application'\n\nandroid {\n    namespace 'com.example.webgame'\n" +
  '    compileSdk rootProject.ext.compileSdkVersion\n}\n\ndependencies {\n' +
  '    implementation "androidx.appcompat:appcompat:$androidxAppCompatVersion"\n' +
  "    implementation project(':capacitor-android')\n}\n";

const PACKAGE_SWIFT =
  '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "CapApp-SPM",\n' +
  '    dependencies: [\n        .package(url: "' +
  'https:' +
  '//github.com/ionic-team/capacitor-swift-pm.git", exact: "9.0.0")\n    ]\n)\n';

const APP_DELEGATE =
  'import UIKit\nimport Capacitor\n\n@UIApplicationMain\nclass AppDelegate: UIResponder, UIApplicationDelegate {\n' +
  '    var window: UIWindow?\n}\n';

/** A built app made from the starter, as path → text. */
export function cleanApp() {
  return {
    'package.json': JSON.stringify(PACKAGE, null, 2) + '\n',
    'capacitor.config.json': JSON.stringify(
      { appId: 'com.example.webgame', appName: 'Star Pond', webDir: 'www' },
      null,
      2,
    ),
    'url-allow.json': JSON.stringify(URL_ALLOW, null, 2) + '\n',
    'www/index.html': INDEX,
    'www/level2.html': '<!doctype html>\n<html lang="en"><body><a href="index.html">Back</a></body></html>\n',
    'www/game.js': GAME,
    'www/img/star.svg': '<svg xmlns="' + W3 + '" viewBox="0 0 10 10"><circle r="4" cx="5" cy="5"/></svg>\n',
    'www/__shell/links.js': 'window.open = function () {\n  return null;\n};\nvar share = navigator.share;\n',
    'www/__shell/lib/capacitor.js': "var help = '" + CAPACITOR_HELP + "';\nwindow.open('about:blank');\n",
    'android/app/src/main/AndroidManifest.xml': MANIFEST,
    'android/app/build.gradle': APP_GRADLE,
    'android/capacitor.settings.gradle':
      "include ':capacitor-android'\nproject(':capacitor-android').projectDir = new File('../node_modules/@capacitor/android/capacitor')\n",
    'android/variables.gradle': 'ext {\n    minSdkVersion = 24\n    compileSdkVersion = 37\n}\n',
    'ios/App/App/Info.plist': INFO_PLIST,
    'ios/App/App/PrivacyInfo.xcprivacy': PRIVACY,
    'ios/App/CapApp-SPM/Package.swift': PACKAGE_SWIFT,
    'ios/App/App/AppDelegate.swift': APP_DELEGATE,
  };
}

const clean = cleanApp();
const withDependency = (name) => {
  const pkg = JSON.parse(clean['package.json']);
  pkg.dependencies[name] = '1.0.0';
  return JSON.stringify(pkg, null, 2) + '\n';
};
const addLine = (path, before, line) => clean[path].replace(before, line + '\n' + before);

/**
 * For each rule: the files to change (text, or null to remove the file) and what the one finding must show.
 * lineWith: the text of the line the finding must point at.
 */
export const FAILING = {
  'internet-address': {
    change: {
      'www/game.js': clean['www/game.js'] + "fetch('" + 'https:' + "//api.example.org/score');\n",
    },
    expect: { file: 'www/game.js', lineWith: 'api.example.org', setting: null },
  },
  'ads-library': {
    change: { 'package.json': withDependency('@capacitor-community/admob') },
    expect: { file: 'package.json', lineWith: '@capacitor-community/admob', setting: '@capacitor-community/admob' },
  },
  'analytics-library': {
    change: {
      'android/app/build.gradle': addLine(
        'android/app/build.gradle',
        "    implementation project(':capacitor-android')",
        "    implementation 'com.google.firebase:firebase-analytics:22.1.0'",
      ),
    },
    expect: { file: 'android/app/build.gradle', lineWith: 'firebase-analytics', setting: null },
  },
  'advertising-id': {
    change: {
      'android/app/src/main/AndroidManifest.xml': addLine(
        'android/app/src/main/AndroidManifest.xml',
        '    <application',
        '    <uses-permission android:name="com.google.android.gms.permission.AD_ID" />',
      ),
    },
    expect: {
      file: 'android/app/src/main/AndroidManifest.xml',
      lineWith: 'AD_ID',
      setting: 'com.google.android.gms.permission.AD_ID',
    },
  },
  'location-permission': {
    change: {
      'ios/App/App/Info.plist': addLine(
        'ios/App/App/Info.plist',
        '\t<key>UISupportedInterfaceOrientations</key>',
        '\t<key>NSLocationWhenInUseUsageDescription</key>\n\t<string>To find the pond near you</string>',
      ),
    },
    expect: {
      file: 'ios/App/App/Info.plist',
      lineWith: 'NSLocationWhenInUseUsageDescription',
      setting: 'NSLocationWhenInUseUsageDescription',
    },
  },
  'link-out-without-gate': {
    change: {
      'www/index.html': addLine('www/index.html', '    <img', '    <a href="mailto:parent@example.org">Mail us</a>'),
    },
    expect: { file: 'www/index.html', lineWith: 'mailto:parent@example.org', setting: null },
  },
  'purchase-library': {
    change: {
      'android/app/build.gradle': clean['android/app/build.gradle'].replace(
        "    implementation project(':capacitor-android')",
        "    implementation project(':capacitor-android')\n    implementation 'com.android.billingclient:billing:7.1.1'",
      ),
    },
    expect: { file: 'android/app/build.gradle', lineWith: 'billingclient', setting: null },
  },
  'privacy-manifest-missing': {
    change: { 'ios/App/App/PrivacyInfo.xcprivacy': null },
    expect: {
      file: 'ios/App/App/PrivacyInfo.xcprivacy',
      lineWith: null,
      setting: 'ios/App/App/PrivacyInfo.xcprivacy',
    },
  },
  'privacy-manifest-wrong': {
    change: {
      'ios/App/App/PrivacyInfo.xcprivacy': PRIVACY.replace(
        '<key>NSPrivacyTracking</key>\n\t<false/>',
        '<key>NSPrivacyTracking</key>\n\t<true/>',
      ),
    },
    expect: { file: 'ios/App/App/PrivacyInfo.xcprivacy', lineWith: 'NSPrivacyTracking<', setting: 'NSPrivacyTracking' },
  },
};

/** More ways to break a rule; each must be found (among other findings). */
export const MORE = [
  {
    rule: 'analytics-library',
    why: 'an analytics script in the game',
    change: { 'www/game.js': clean['www/game.js'] + "gtag('event', 'level');\n" },
  },
  {
    rule: 'ads-library',
    why: 'an advertising library in the iPhone package list',
    change: {
      'ios/App/CapApp-SPM/Package.swift': clean['ios/App/CapApp-SPM/Package.swift'].replace(
        '    dependencies: [',
        '    dependencies: [\n        .package(name: "GoogleMobileAds", path: "../ads"),',
      ),
    },
  },
  {
    rule: 'location-permission',
    why: 'the Android precise location permission',
    change: {
      'android/app/src/main/AndroidManifest.xml': addLine(
        'android/app/src/main/AndroidManifest.xml',
        '    <application',
        '    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />',
      ),
    },
  },
  {
    rule: 'link-out-without-gate',
    why: 'window.open in the game',
    change: { 'www/game.js': clean['www/game.js'] + "window.open('level2.html');\n" },
  },
  {
    rule: 'link-out-without-gate',
    why: 'sharing from the game',
    change: { 'www/game.js': clean['www/game.js'] + "navigator.share({ text: 'My score' });\n" },
  },
  {
    rule: 'advertising-id',
    why: 'the advertising id added by a library, in the merged Android manifest',
    change: {
      'android/app/build/intermediates/merged_manifest/debug/processDebugMainManifest/AndroidManifest.xml': addLine(
        'android/app/src/main/AndroidManifest.xml',
        '    <application',
        '    <uses-permission android:name="com.google.android.gms.permission.AD_ID" />',
      ),
    },
  },
];

/** Changes that must not be reported. */
export const NOT_FOUND = [
  {
    rule: 'advertising-id',
    why: 'the advertising id removed with tools:node="remove"',
    change: {
      'android/app/src/main/AndroidManifest.xml': clean['android/app/src/main/AndroidManifest.xml']
        .replace('<manifest ', '<manifest xmlns:tools="' + TOOLS_NS + '" ')
        .replace(
          '    <application',
          '    <uses-permission android:name="com.google.android.gms.permission.AD_ID" tools:node="remove" />\n    <application',
        ),
    },
  },
  {
    rule: 'internet-address',
    why: 'an address allowed by url-allow.json',
    change: {
      'www/game.js': clean['www/game.js'] + "var credit = '" + 'https:' + "//example.org/credits';\n",
      'url-allow.json':
        JSON.stringify(
          [...URL_ALLOW, { file: 'www/game.js', prefix: 'https:' + '//example.org/credits', reason: 'a name' }],
          null,
          2,
        ) + '\n',
    },
  },
];
`;

const STORE_CHECK_TEST = String.raw`import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanApp, FAILING, MORE, NOT_FOUND } from './examples.mjs';

const project = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(project, 'scripts', 'store-check.mjs');
const rulesFile = join(project, 'store-check', 'rules.json');
const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
const temp = mkdtempSync(join(tmpdir(), 'store-check-'));
after(() => rmSync(temp, { recursive: true, force: true }));

let count = 0;
function writeApp(change = {}) {
  const dir = join(temp, 'app-' + count++);
  const files = { ...cleanApp(), ...change };
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function run(dir, rulesPath = rulesFile) {
  const out = join(dir, 'build', 'store-check');
  const r = spawnSync(process.execPath, [script, '--root', dir, '--rules', rulesPath, '--out', out], {
    encoding: 'utf8',
  });
  const read = (n) => (existsSync(join(out, n)) ? readFileSync(join(out, n), 'utf8') : '');
  const json = (n) => (read(n) ? JSON.parse(read(n)) : null);
  return {
    code: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    report: read('report.txt'),
    findings: json('findings.json'),
    drafts: json('privacy-drafts.json'),
    draftsText: read('privacy-drafts.md'),
  };
}

const answer = (drafts, store, id) =>
  drafts.stores.find((s) => s.store === store).questions.find((q) => q.id === id)?.answer;

const lineOf = (dir, file, text) =>
  text === null
    ? null
    : readFileSync(join(dir, file), 'utf8')
        .split('\n')
        .findIndex((l) => l.includes(text)) + 1;

describe('the store check', () => {
  it('passes the clean app, and drafts "Data Not Collected" and "No data collected"', () => {
    const r = run(writeApp());
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.findings.passed, true);
    assert.deepEqual(r.findings.findings, []);
    assert.ok(r.report.includes(rules.report.clean));
    assert.match(answer(r.drafts, 'apple', 'collects'), /Data Not Collected/);
    assert.match(answer(r.drafts, 'google', 'collects-or-shares'), /No data collected/);
    assert.equal(answer(r.drafts, 'google', 'encrypted'), undefined);
    assert.equal(r.drafts.draft, true);
    assert.equal(r.drafts.heading, rules.drafts.heading);
    assert.ok(r.draftsText.startsWith(rules.drafts.heading));
  });

  for (const rule of rules.rules) {
    it('fails on rule ' + rule.id + ' only, with its own sentence', () => {
      const example = FAILING[rule.id];
      assert.ok(example, 'rule ' + rule.id + ' has no failing example in examples.mjs');
      const dir = writeApp(example.change);
      const r = run(dir);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.equal(r.findings.passed, false);
      assert.equal(r.findings.findings.length, 1, JSON.stringify(r.findings.findings, null, 2));
      const [f] = r.findings.findings;
      assert.equal(f.rule, rule.id);
      assert.equal(f.message, rule.message);
      assert.equal(f.whatToDo, rule.whatToDo);
      assert.deepEqual(f.touches, rule.touches);
      assert.equal(f.file, example.expect.file);
      assert.equal(f.line, lineOf(dir, example.expect.file, example.expect.lineWith));
      assert.equal(f.setting, example.expect.setting);
      for (const s of [rule.message, rule.whatToDo, f.file]) assert.ok(r.report.includes(s), s);
      for (const t of rule.touches) assert.ok(r.report.includes(t.store + ', ' + t.section + ' "' + t.name + '"'));
    });
  }

  it('has a failing example for every rule, and a source and a read date for every store rule', () => {
    const ids = rules.rules.map((r) => r.id);
    assert.deepEqual(Object.keys(FAILING).sort(), [...ids].sort());
    const today = new Date().toISOString().slice(0, 10);
    for (const r of rules.rules)
      for (const t of r.touches) {
        assert.ok(t.source.startsWith('https:' + '//'), r.id);
        assert.match(t.read, /^\d{4}-\d{2}-\d{2}$/, r.id);
        assert.ok(t.read <= today, r.id);
      }
  });

  describe('a broken rules file', () => {
    const broken = (name, edit) => {
      const file = join(temp, name + '.json');
      if (edit !== undefined)
        writeFileSync(file, typeof edit === 'string' ? edit : JSON.stringify(edit(structuredClone(rules))));
      return file;
    };
    const cases = [
      ['missing', undefined, 'is missing. The store check cannot run without it.'],
      ['not-json', '{ "rules": [', 'it is not valid JSON'],
      [
        'no-source',
        (r) => {
          delete r.rules[1].touches[0].source;
          return r;
        },
        'Rule "' + rules.rules[1].id + '" has no source address for',
      ],
      [
        'no-read',
        (r) => {
          delete r.rules[1].touches[0].read;
          return r;
        },
        'Rule "' + rules.rules[1].id + '" has no date for',
      ],
      [
        'unknown-kind',
        (r) => {
          r.rules[0].kind = 'guess';
          return r;
        },
        'uses "guess", which this check does not know.',
      ],
      [
        'bad-pattern',
        (r) => {
          r.rules[0].looksFor[0].match = '(unclosed';
          return r;
        },
        'The pattern of rule "' + rules.rules[0].id + '" cannot be used:',
      ],
      ['not-rules', '[]', 'holds no rules.'],
    ];
    for (const [name, edit, words] of cases)
      it('says so in plain words and stops: ' + name, () => {
        const r = run(writeApp(), broken(name, edit));
        assert.equal(r.code, 2, r.stdout + r.stderr);
        assert.ok(r.stderr.includes(words), r.stderr);
        for (const bad of ['    at ', 'Error:', 'SyntaxError', 'TypeError'])
          assert.ok(!(r.stdout + r.stderr).includes(bad), r.stdout + r.stderr);
        assert.equal(r.findings, null);
      });
  });

  it('says in plain words that the app is not built yet', () => {
    const r = run(writeApp({ 'www/index.html': null }));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /The app is not built yet/);
  });

  it('writes the same findings as JSON and as plain words', () => {
    const dir = writeApp({ ...FAILING['analytics-library'].change, ...FAILING['advertising-id'].change });
    const r = run(dir);
    assert.equal(r.code, 1);
    assert.equal(r.findings.findings.length, 2);
    assert.equal((r.report.match(/^\d+\. /gm) ?? []).length, r.findings.findings.length);
    for (const f of r.findings.findings) {
      for (const s of [f.message, f.whatToDo, f.file]) assert.ok(r.report.includes(s), s);
      for (const k of ['rule', 'message', 'whatToDo', 'file', 'line', 'setting', 'touches']) assert.ok(k in f, k);
    }
    for (const id of Object.keys(FAILING)) {
      const one = run(writeApp(FAILING[id].change));
      assert.equal((one.report.match(/^\d+\. /gm) ?? []).length, one.findings.findings.length, id);
    }
  });

  it('drafts the privacy answers from what was found, marked as a draft', () => {
    const rule = rules.rules.find((r) => r.id === 'analytics-library');
    const r = run(writeApp(FAILING['analytics-library'].change));
    const apple = answer(r.drafts, 'apple', 'collects');
    for (const t of rule.privacy.apple) assert.ok(apple.includes(t), apple);
    assert.doesNotMatch(apple, /Data Not Collected/);
    for (const t of rule.privacy.google) assert.ok(answer(r.drafts, 'google', 'collects-or-shares').includes(t));
    assert.ok(answer(r.drafts, 'google', 'encrypted'));
    assert.ok(answer(r.drafts, 'google', 'deletion'));
    assert.ok(r.draftsText.startsWith(rules.drafts.heading));
    assert.equal(r.drafts.heading, rules.drafts.heading);
  });

  it('names the server of an internet address in the drafts', () => {
    const r = run(writeApp(FAILING['internet-address'].change));
    assert.match(answer(r.drafts, 'apple', 'collects'), /api\.example\.org/);
  });

  it('says that the stores decide, in the report and on the help pages', () => {
    const r = run(writeApp());
    assert.ok(r.report.includes(rules.report.notice));
    assert.equal(r.findings.notice, rules.report.notice);
    for (const page of ['store-check/README.md', 'README.md'])
      assert.ok(readFileSync(join(project, page), 'utf8').includes(rules.report.notice), page);
  });

  for (const m of MORE)
    it('finds ' + m.why, () => {
      const r = run(writeApp(m.change));
      assert.equal(r.code, 1);
      assert.ok(
        r.findings.findings.some((f) => f.rule === m.rule),
        JSON.stringify(r.findings.findings),
      );
    });

  for (const m of NOT_FOUND)
    it('does not report ' + m.why, () => {
      const r = run(writeApp(m.change));
      assert.equal(r.code, 0, r.stdout);
    });

  it('reads files only: no network and no other programs', () => {
    const text = readFileSync(script, 'utf8');
    for (const bad of ['node:http', 'node:https', 'node:net', 'node:dgram', 'fetch(', 'child_process'])
      assert.ok(!text.includes(bad), bad);
  });
});
`;

const README = `# Store check

Before the app goes to the App Store or Google Play, this check reads the app's files and tells you in plain words what
would stop or endanger it in a children's category. It runs on Linux, without a Mac and without a network. It only
reads files: it never sends anything to a store or anywhere else.

The App Store and Google Play decide whether an app is accepted. Passing this check is no promise that they will accept this app.

## How to run it

\`\`\`
pnpm run check:store
\`\`\`

This builds the web part of the app (\`www/\`) and then checks it. \`pnpm run check\` runs it too, as the step "Store
check", after the Android build. The check ends with 0 when nothing was found, with 1 when something was found, and
with 2 when it cannot run (the rules file is broken, or the app is not built yet).

## What it looks at

| Rule | What it looks for |
|---|---|
| Internet address | an address on the internet (\`http\`, \`https\`, \`ws\`, \`wss\` or \`//name\`) in the app's pages, scripts, styles, pictures and in \`capacitor.config.json\`. An address that is only a name and is never loaded can be listed in \`url-allow.json\` with the reason. |
| Advertising library | a library that shows advertising, in \`package.json\`, the Android build files, the iPhone package list or the app's pages and scripts. |
| Analytics or crash report library | a library that counts how the app is used or sends crash reports, in the same places. |
| Advertising id | the advertising id: the Android \`AD_ID\` permission or the library that adds it, the iPhone tracking question or advertising code. |
| Location | the Android location permissions, the iPhone location questions, a location plugin, or \`navigator.geolocation\` in the game. |
| Link out of the app | a link or a button that leaves the app (a web site, a store, mail, a phone number, sharing) in the game's own files. |
| Purchases | a library for buying things inside the app. |
| Apple privacy file missing | \`ios/App/App/PrivacyInfo.xcprivacy\` is not there. |
| Apple privacy file not right | the privacy file says the app tracks people or collects data, or does not give the reason for saving progress on the device. |

The files it reads: everything in \`www/\` (the built game, the shell in \`www/__shell/\` and libraries in
\`www/__vendor/\`), \`capacitor.config.json\`, \`package.json\`, the Android manifest (and the merged one that an Android
build leaves in \`android/app/build/\`), the Android build files, \`ios/App/App/Info.plist\`, the iPhone code in
\`ios/App/App/\` and the iPhone package lists. The copies of the game inside \`android/\` and \`ios/\` are not read.

Only the grown-up question that comes with this app counts as a parental gate: a link opened with \`GameShell.openLink\`
asks a grown-up first. A question you made yourself is not recognised, so a person must judge it. The shell's own files
and the libraries in \`www/__vendor/\` are not searched for links.

## What it does not look at

The report lists them under "Not checked here": the age band and category, the rating questions, the words of the
store page, the privacy policy itself, lasting value, the Android version the app is made for, Google's closed test,
and whether the Mac build puts the Apple privacy file into the app.

## What it writes

In \`build/store-check/\`:

- \`report.txt\`: the findings in plain words, also printed on screen. Each says what was found, where (file and line,
  or the setting), which rule of which store it touches and what to do.
- \`findings.json\`: the same findings for other tools.
- \`privacy-drafts.md\` and \`privacy-drafts.json\`: draft answers for Apple's App Privacy label and Google Play's Data
  safety form, question by question. They are drafts for a person to read, change and fill in by hand. Nothing is sent
  to any store.

## Changing or adding a rule

Every rule, every sentence of the report and every draft question is in \`store-check/rules.json\`, with for each store
rule the address where it was read and the date it was read. To change a sentence, edit that file. To add a rule of a
kind the check already knows (\`lines\`, \`dependency\`, \`file-present\`, \`privacy-manifest\`), add it to that file and add
an example that breaks it in \`store-check/test/examples.mjs\`. A rule without an example, a source address or a read
date makes the tests fail. A broken rules file is reported in plain words.
`;

export const STORE_CHECK_FILES: Readonly<Record<string, string>> = {
  'scripts/store-check.mjs': STORE_CHECK,
  'store-check/rules.json': `${JSON.stringify(STORE_RULES, null, 2)}\n`,
  'store-check/README.md': README,
  'store-check/test/examples.mjs': EXAMPLES,
  'store-check/test/store-check.test.mjs': STORE_CHECK_TEST,
};
