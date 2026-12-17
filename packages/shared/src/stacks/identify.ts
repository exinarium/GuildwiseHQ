import { type IdentifyRule, STARTERS, type Starter, type StarterId } from './catalogue.ts';

/** What the matcher sees of a repository: the same shape as the runner's `RepoView` (files to depth 3 and a reader). */
export interface StarterRepoView {
  files: readonly string[];
  read(rel: string, maxBytes?: number): string | null;
}

const MAX_DEPTH = 3;

function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split('*')
    .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}

/**
 * Files matching a glob, at most 3 folders down; `*` never crosses `/`. A pattern with no `/` matches the file name in
 * any folder; a pattern with a `/` matches the path from the root.
 */
export function matchFiles(files: readonly string[], pattern: string): string[] {
  const re = globToRegExp(pattern);
  const byName = !pattern.includes('/');
  return files.filter((f) => {
    const parts = f.split('/');
    return parts.length <= MAX_DEPTH + 1 && re.test(byName ? (parts[parts.length - 1] ?? '') : f);
  });
}

const normName = (n: string) => n.toLowerCase().replace(/[_.]/g, '-');

function dependencyNames(manifest: string, text: string): string[] {
  try {
    if (manifest === 'package.json') {
      const j = JSON.parse(text) as Record<string, unknown>;
      return ['dependencies', 'devDependencies'].flatMap((k) =>
        j[k] && typeof j[k] === 'object' ? Object.keys(j[k] as object) : [],
      );
    }
    if (manifest === 'composer.json') {
      const j = JSON.parse(text) as Record<string, unknown>;
      return ['require', 'require-dev'].flatMap((k) =>
        j[k] && typeof j[k] === 'object' ? Object.keys(j[k] as object) : [],
      );
    }
  } catch {
    return [];
  }
  if (manifest === 'pyproject.toml') {
    // the array ends at the first `]` outside a quoted string ("uvicorn[standard]" has one inside)
    const m = /^\s*dependencies\s*=\s*\[((?:"[^"\n]*"|'[^'\n]*'|[^\]"'])*)\]/m.exec(text);
    if (!m) return [];
    return [
      ...(m[1] ?? '').matchAll(/"\s*([A-Za-z0-9][A-Za-z0-9._-]*)|'\s*([A-Za-z0-9][A-Za-z0-9._-]*)/g),
    ].map((x) => normName(x[1] ?? x[2] ?? ''));
  }
  if (manifest === 'Gemfile')
    return [...text.matchAll(/^\s*gem\s+["']([^"']+)["']/gm)].map((x) => x[1] ?? '');
  if (manifest === 'go.mod')
    return [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w./-]+)\s+v\d/gm)].map((x) => x[1] ?? '');
  return [];
}

/** The package names of a requirements.txt (one requirement per line; comments, options and extras are dropped). */
function requirementNames(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter((l) => l && !l.startsWith('-'))
    .map((l) => /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l)?.[1])
    .filter((n): n is string => !!n)
    .map(normName);
}

function ruleHolds(rule: IdentifyRule, view: StarterRepoView): boolean {
  switch (rule.kind) {
    case 'file':
      return matchFiles(view.files, rule.pattern).length > 0;
    case 'contains':
      return matchFiles(view.files, rule.pattern).some((f) => (view.read(f) ?? '').includes(rule.text));
    case 'dependency': {
      const text = view.read(rule.manifest);
      const python = rule.manifest === 'pyproject.toml';
      // a Python project may declare its packages in requirements.txt instead of pyproject.toml: either counts
      const names =
        text === null ? [] : dependencyNames(rule.manifest, text);
      if (python) {
        const req = view.read('requirements.txt');
        if (req !== null) names.push(...requirementNames(req));
      }
      return names.includes(python ? normName(rule.name) : rule.name);
    }
    case 'empty':
      return view.files.length === 0;
  }
}

/** True when every rule of the starter's `identify.allOf` holds. */
export function starterMatches(starter: Starter, view: StarterRepoView): boolean {
  return starter.identify.allOf.every((r) => ruleHolds(r, view));
}

/** The starters a repository was made from, in catalogue order. */
export function matchStarters(view: StarterRepoView): StarterId[] {
  return STARTERS.filter((s) => starterMatches(s, view)).map((s) => s.id);
}
