// Extractors that find the texts people read in a source file. Pure: the TypeScript module is passed in.
import type * as TS from 'typescript';

export type TextKind = 'prose' | 'literal';

export interface HumanText {
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  text: string;
  kind: TextKind;
}

export interface Rules {
  /** Object keys whose values are code or search synonyms. */
  ignoredProperties: readonly string[];
  /** JSX attributes whose values are code. */
  ignoredAttributes: readonly string[];
  /** JSX elements whose content is a shown command or file name. */
  codeElements: readonly string[];
  /** Calls whose arguments are code or logs (`name` or `object.name`; `object.*` for every method). */
  ignoredCalls: readonly string[];
  /** Console calls skipped in browser code only (elsewhere they print to a person's terminal). */
  consoleCalls: readonly string[];
  /** True for browser code (web app, desktop window, app window). */
  browser: boolean;
  /** When set, only texts inside these functions, methods (`Class.method`) or `const` initialisers count. */
  only?: readonly string[];
}

export const IGNORED_PROPERTIES: readonly string[] = [
  'formerly',
  'keywords',
  'aliases',
  'id',
  'key',
  'slug',
  'href',
  'to',
  'path',
  'route',
  'url',
  'icon',
  'className',
  'testId',
  'type',
  'kind',
  'code',
  'command',
  'cmd',
  'file',
  'fileName',
  'filename',
  'event',
  'name',
  'value',
  'variant',
  'tag',
  'tags',
  'prompt',
  'systemPrompt',
  'instructions',
];

export const IGNORED_ATTRIBUTES: readonly string[] = [
  'className',
  'class',
  'id',
  'href',
  'to',
  'src',
  'key',
  'name',
  'type',
  'value',
  'htmlFor',
  'for',
  'role',
  'icon',
  'variant',
  'command',
  'code',
  'testId',
  'path',
  'target',
  'rel',
];

export const CODE_ELEMENTS: readonly string[] = ['code', 'pre', 'kbd', 'samp', 'LocalCommand'];

export const IGNORED_CALLS: readonly string[] = [
  'log.*',
  'logger.*',
  'debug',
  'console.debug',
  'querySelector',
  'querySelectorAll',
  'getElementById',
  'localStorage.*',
  'sessionStorage.*',
  'addEventListener',
  'removeEventListener',
  'require',
  'mock',
  'header',
  'setHeader',
  'getItem',
  'setItem',
  'removeItem',
  'searchParams.get',
  'emit',
  'on',
  'spawn',
  'execFile',
  'execFileSync',
  'spawnSync',
  'join',
  'resolve',
];

export const CONSOLE_CALLS: readonly string[] = [
  'console.log',
  'console.info',
  'console.warn',
  'console.error',
];

const STRING_METHODS = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'indexOf',
  'lastIndexOf',
  'split',
  'replace',
  'replaceAll',
  'match',
  'matchAll',
  'search',
  'test',
  'has',
  'get',
  'set',
  'delete',
]);

// A whole query, or a fragment of one (a sub-select, a join, an id list) built up in pieces.
const SQL =
  /^(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE)\s|\bSELECT\b[\s\S]*\bFROM\b|\bJOIN\s+\w+\s+\w+\s+ON\b|\b\w+_id\s+(?:IN|=)\s/;

export const DEFAULT_RULES: Rules = {
  ignoredProperties: IGNORED_PROPERTIES,
  ignoredAttributes: IGNORED_ATTRIBUTES,
  codeElements: CODE_ELEMENTS,
  ignoredCalls: IGNORED_CALLS,
  consoleCalls: CONSOLE_CALLS,
  browser: false,
};

function calleeName(ts: typeof TS, expr: TS.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = calleeName(ts, expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  if (ts.isCallExpression(expr)) return calleeName(ts, expr.expression);
  return '';
}

function matchesCall(list: readonly string[], name: string): boolean {
  if (!name) return false;
  const parts = name.split('.');
  const last = parts[parts.length - 1] as string;
  const obj = parts.length > 1 ? (parts[parts.length - 2] as string) : '';
  for (const entry of list) {
    if (entry === name || entry === last) return true;
    if (entry.endsWith('.*') && obj === entry.slice(0, -2)) return true;
    if (entry.includes('.') && name.endsWith(`.${entry}`)) return true;
  }
  return false;
}

function propertyNameText(ts: typeof TS, name: TS.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return '';
}

function jsxTagName(ts: typeof TS, node: TS.JsxOpeningLikeElement): string {
  return node.tagName.getText();
}

function scriptKind(ts: typeof TS, fileName: string): TS.ScriptKind {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Texts people read in a TS, TSX or JS source: JSX text, JSX attribute values and string literals outside code. */
export function humanTexts(
  ts: typeof TS,
  fileName: string,
  code: string,
  rules: Partial<Rules> = {},
): HumanText[] {
  const r: Rules = { ...DEFAULT_RULES, ...rules };
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
  const out: HumanText[] = [];
  const ignoredProps = new Set(r.ignoredProperties);
  const ignoredAttrs = new Set(r.ignoredAttributes);
  const codeElements = new Set(r.codeElements);
  const only = r.only ? new Set(r.only) : undefined;

  const push = (node: TS.Node, text: string, kind: TextKind, offset = node.getStart(source)) => {
    if (!text.trim()) return;
    const { line, character } = source.getLineAndCharacterOfPosition(offset);
    out.push({ line: line + 1, column: character + 1, text, kind });
  };

  const isSkippedContext = (node: TS.Node): boolean => {
    const parent = node.parent;
    if (!parent) return false;
    if (
      (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
      parent.moduleSpecifier === node
    ) {
      return true;
    }
    if (ts.isExternalModuleReference(parent)) return true;
    if (ts.isLiteralTypeNode(parent)) return true;
    if (ts.isImportTypeNode(parent)) return true;
    if (
      (ts.isPropertyAssignment(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isEnumMember(parent)) &&
      parent.name === node
    ) {
      return true;
    }
    if (ts.isComputedPropertyName(parent)) return true;
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return true;
    if (ts.isCaseClause(parent) && parent.expression === node) return true;
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken
      ) {
        return true;
      }
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
      if (ignoredProps.has(propertyNameText(ts, parent.name))) return true;
    }
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      const args = parent.arguments ?? ts.factory.createNodeArray();
      if (args.includes(node as TS.Expression)) {
        if (parent.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
        const name = calleeName(ts, parent.expression);
        if (ts.isNewExpression(parent) && (name === 'URL' || name === 'RegExp')) return true;
        if (matchesCall(r.ignoredCalls, name)) return true;
        if (r.browser && matchesCall(r.consoleCalls, name)) return true;
        const last = name.split('.').pop() ?? '';
        if (name.includes('.') && STRING_METHODS.has(last) && args[0] === node) return true;
      }
    }
    return false;
  };

  const isInCodeElement = (node: TS.Node): boolean => {
    for (let p: TS.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isJsxElement(p) && codeElements.has(jsxTagName(ts, p.openingElement))) return true;
      if (ts.isJsxSelfClosingElement(p) && codeElements.has(jsxTagName(ts, p))) return true;
    }
    return false;
  };

  const enclosingNames = (node: TS.Node): string[] => {
    const names: string[] = [];
    for (let p: TS.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name) names.push(p.name.text);
      else if (ts.isMethodDeclaration(p) && p.name) {
        const method = propertyNameText(ts, p.name);
        const cls = p.parent;
        if (ts.isClassLike(cls) && cls.name) names.push(`${cls.name.text}.${method}`);
        names.push(method);
      } else if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) names.push(p.name.text);
    }
    return names;
  };

  const visit = (node: TS.Node): void => {
    if (isSkippedContext(node)) return;
    if (ts.isJsxElement(node) && codeElements.has(jsxTagName(ts, node.openingElement))) return;
    if (ts.isJsxSelfClosingElement(node) && codeElements.has(jsxTagName(ts, node))) return;
    if (ts.isJsxAttribute(node)) {
      const attr = node.name.getText(source);
      if (ignoredAttrs.has(attr) || attr.startsWith('data-')) return;
      if (node.initializer && ts.isStringLiteral(node.initializer)) {
        if (inScope(node)) push(node.initializer, node.initializer.text, 'prose');
        return;
      }
    }
    if (ts.isJsxText(node)) {
      if (inScope(node) && !isInCodeElement(node)) {
        const raw = node.getFullText(source);
        const lead = raw.length - raw.trimStart().length;
        push(node, raw.replace(/\s+/g, ' ').trim(), 'prose', node.getFullStart() + lead);
      }
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!SQL.test(node.text.trim()) && inScope(node)) push(node, node.text, 'literal');
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const parts = [node.head, ...node.templateSpans.map((s) => s.literal)];
      const whole = parts.map((p) => p.text).join(' ');
      if (!SQL.test(whole.trim()) && inScope(node)) {
        for (const part of parts) {
          if (part.text.trim()) push(part, part.text, 'prose', part.getStart(source) + 1);
        }
      }
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };

  const inScope = (node: TS.Node): boolean => {
    if (!only) return true;
    return enclosingNames(node).some((n) => only.has(n));
  };

  visit(source);
  return out;
}

function lineTexts(src: string, pick: (line: string) => string[]): HumanText[] {
  const out: HumanText[] = [];
  src.split('\n').forEach((line, i) => {
    for (const text of pick(line)) {
      if (!text.trim()) continue;
      const column = Math.max(0, line.indexOf(text)) + 1;
      out.push({ line: i + 1, column, text, kind: 'prose' });
    }
  });
  return out;
}

/** The Markdown a reader sees, with the same line count: frontmatter keys other than title, summary and
 * description, fenced blocks, comments, inline code, link targets and URLs are blanked with spaces. */
export function visibleMarkdown(md: string): string {
  const lines = md.split('\n');
  let i = 0;
  if (lines[0]?.trim() === '---') {
    lines[0] = '';
    for (i = 1; i < lines.length; i++) {
      const l = lines[i] as string;
      if (l.trim() === '---') {
        lines[i] = '';
        i++;
        break;
      }
      const m = /^(title|summary|description):\s*(.*)$/.exec(l);
      lines[i] = m ? ' '.repeat(l.length - (m[2] as string).length) + m[2] : ' '.repeat(l.length);
    }
  }
  let fence = false;
  let comment = false;
  for (; i < lines.length; i++) {
    let l = lines[i] as string;
    if (/^\s*(```|~~~)/.test(l)) {
      fence = !fence;
      lines[i] = '';
      continue;
    }
    if (fence) {
      lines[i] = '';
      continue;
    }
    if (comment) {
      const end = l.indexOf('-->');
      if (end < 0) {
        lines[i] = '';
        continue;
      }
      l = ' '.repeat(end + 3) + l.slice(end + 3);
      comment = false;
    }
    l = l.replace(/<!--.*?-->/g, (m) => ' '.repeat(m.length));
    const open = l.indexOf('<!--');
    if (open >= 0) {
      l = l.slice(0, open);
      comment = true;
    }
    l = l
      .replace(/`[^`]*`/g, (m) => ' '.repeat(m.length))
      .replace(/\]\([^)]*\)/g, (m) => `]${' '.repeat(m.length - 1)}`)
      .replace(/<https?:[^>]*>/g, (m) => ' '.repeat(m.length))
      .replace(/\{#[^}]*\}/g, (m) => ' '.repeat(m.length))
      .replace(/https?:\/\/\S+/g, (m) => ' '.repeat(m.length));
    lines[i] = l;
  }
  return lines.join('\n');
}

/** The visible Markdown texts, one per non-empty line. */
export function markdownTexts(md: string): HumanText[] {
  return lineTexts(visibleMarkdown(md), (l) => [l]);
}

export const SHELL_OUTPUT_FUNCTIONS: readonly string[] = [
  'say',
  'note',
  'good',
  'warn',
  'step',
  'step_ok',
  'step_warn',
  'die',
  'ask_yn',
  'ask_typed_yes',
  'ask_text',
  'ask_secret',
  'echo',
  'printf',
  'print_help',
  'summary',
  'help_footer',
];

export const PS_OUTPUT_FUNCTIONS: readonly string[] = [
  'Write-Host',
  'Write-Output',
  'Write-Warning',
  'Write-Info',
  'Write-Good',
  'Write-Warn',
  'Start-Step',
  'Complete-Step',
  'Stop-Install',
  'Stop-Office',
  'Request-Restart',
  'Show-NeedsYou',
  'Read-Host',
  'Format-WslFailure',
];

function quotedArgs(line: string): string[] {
  const args: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  for (let m = re.exec(line); m; m = re.exec(line)) args.push((m[1] ?? m[2]) as string);
  return args;
}

/** A lone lowercase word or key in a quoted argument is a code value, not a text. */
function isText(arg: string): boolean {
  const t = arg.trim();
  if (!t) return false;
  if (/\s/.test(t)) return true;
  return /^[A-Z][a-z]/.test(t);
}

function shellArgs(
  line: string,
  fns: readonly string[],
  report: string,
  blankVars: (s: string) => string,
): string[] {
  const trimmed = line.trim();
  if (trimmed.startsWith('#')) return [];
  // The first command of the line, after an optional `if`, `then`, `else`, `||` or `&&`.
  const cmd = /^(?:(?:if|then|else|elif|do|!)\s+)*([\w-]+)\b(.*)$/.exec(trimmed);
  const segments: Array<[string, string]> = [];
  if (cmd) segments.push([cmd[1] as string, cmd[2] as string]);
  for (const m of trimmed.matchAll(/(?:\|\||&&|;)\s*([\w-]+)\b([^|&;]*)/g))
    segments.push([m[1] as string, m[2] as string]);
  const out: string[] = [];
  for (const [name, rest] of segments) {
    const ci = (a: string) => a.toLowerCase();
    if (ci(name) === ci(report)) {
      // The step key and the state come first, quoted or not; only the detail is a text.
      const words = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)];
      const third = words[2];
      if (third && third[3] === undefined) out.push(blankVars((third[1] ?? third[2]) as string));
      continue;
    }
    if (!fns.some((f) => ci(f) === ci(name))) continue;
    for (const arg of quotedArgs(rest)) out.push(blankVars(arg));
  }
  return out.filter(isText);
}

/** Texts printed by the output helpers of a shell script. */
export function shellTexts(src: string, fns: readonly string[] = SHELL_OUTPUT_FUNCTIONS): HumanText[] {
  const blankVars = (s: string) =>
    s
      .replace(/\$\([^)]*\)/g, (m) => ' '.repeat(m.length))
      .replace(/\$\{[^}]*\}/g, (m) => ' '.repeat(m.length))
      .replace(/\$\w+/g, (m) => ' '.repeat(m.length));
  return lineTexts(src, (l) => shellArgs(l, fns, 'report', blankVars));
}

/** Texts printed by the output helpers of a PowerShell script. */
export function powerShellTexts(src: string, fns: readonly string[] = PS_OUTPUT_FUNCTIONS): HumanText[] {
  const blankVars = (s: string) =>
    s
      .replace(/\$\([^)]*\)/g, (m) => ' '.repeat(m.length))
      .replace(/\$env:\w+/gi, (m) => ' '.repeat(m.length))
      .replace(/\$\{[^}]*\}/g, (m) => ' '.repeat(m.length))
      .replace(/\$\w+/g, (m) => ' '.repeat(m.length));
  return lineTexts(src, (l) => shellArgs(l, fns, 'Send-Report', blankVars));
}

/** Texts between tags and in title, aria-label, placeholder and alt values of an HTML page. */
export function htmlTexts(src: string): HumanText[] {
  const keepLines = (m: string) => m.replace(/[^\n]/g, ' ');
  const visible = src
    .replace(/<!--[\s\S]*?-->/g, keepLines)
    .replace(/<(script|style|code|pre)\b[\s\S]*?<\/\1>/gi, keepLines);
  return lineTexts(visible, (l) => {
    const texts: string[] = [];
    for (const m of l.matchAll(/\b(?:title|aria-label|placeholder|alt)\s*=\s*"([^"]*)"/g))
      texts.push(m[1] as string);
    const between = l.replace(/<[^>]*>/g, (m) => ' '.repeat(m.length));
    if (between.trim()) texts.push(between.trim());
    return texts;
  });
}
