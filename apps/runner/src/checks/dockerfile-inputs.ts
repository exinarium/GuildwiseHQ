import { posix } from 'node:path';
import picomatch from 'picomatch';

/**
 * What an image target reads from the repository: the Dockerfile, the COPY/ADD sources of every stage the target depends
 * on, and the ignore files. Conservative: anything it cannot resolve means "the whole build context".
 */

export interface ImageInputs {
  /** Repository-relative paths and globs the image reads. */
  patterns: string[];
  /** True: the image reads (or may read) the whole build context. */
  wholeContext: boolean;
}

interface Stage {
  name: string | null;
  from: string;
  copies: Array<{ from: string | null; sources: string[]; unresolved: boolean }>;
  mounts: string[];
}

const DIRECTIVE = /^\s*#/;

/** Joins continuation lines and drops comments. */
export function dockerfileLines(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const raw of text.split(/\r?\n/)) {
    if (cur === '' && DIRECTIVE.test(raw)) continue;
    if (cur !== '' && DIRECTIVE.test(raw)) continue;
    const m = /^(.*?)\\\s*$/.exec(raw);
    if (m) {
      cur += `${m[1] ?? ''} `;
      continue;
    }
    cur += raw;
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseStages(text: string): Stage[] {
  const stages: Stage[] = [];
  let cur: Stage | null = null;
  for (const line of dockerfileLines(text)) {
    const m = /^(\w+)\s+(.*)$/s.exec(line);
    if (!m) continue;
    const ins = (m[1] ?? '').toUpperCase();
    const rest = m[2] ?? '';
    if (ins === 'FROM') {
      const parts = rest.split(/\s+/).filter((x) => !x.startsWith('--'));
      const asIx = parts.findIndex((x) => x.toLowerCase() === 'as');
      cur = {
        name: asIx > 0 ? (parts[asIx + 1] ?? null) : null,
        from: parts[0] ?? '',
        copies: [],
        mounts: [],
      };
      stages.push(cur);
      continue;
    }
    if (!cur) continue;
    if (ins === 'COPY' || ins === 'ADD') {
      const flags: Record<string, string> = {};
      const args: string[] = [];
      for (const tok of rest.split(/\s+/).filter(Boolean)) {
        const f = /^--([a-z-]+)(?:=(.*))?$/.exec(tok);
        if (f && args.length === 0) flags[f[1] ?? ''] = f[2] ?? '';
        else args.push(tok);
      }
      let unresolved = false;
      let list: string[] = args;
      if (rest.trimStart().startsWith('<<') || args.some((a) => a.startsWith('<<'))) unresolved = true;
      const joined = args.join(' ');
      if (joined.startsWith('[')) {
        try {
          list = JSON.parse(joined) as string[];
        } catch {
          unresolved = true;
        }
      }
      const sources = list.slice(0, -1);
      if (sources.length === 0) unresolved = true;
      for (const s of sources) {
        if (s.includes('$') || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^git@/.test(s)) unresolved = true;
      }
      cur.copies.push({ from: flags.from ?? null, sources, unresolved });
    } else if (ins === 'RUN') {
      for (const mm of rest.matchAll(/--mount=([^\s]+)/g)) {
        const opts = Object.fromEntries(
          (mm[1] ?? '').split(',').map((kv) => {
            const i = kv.indexOf('=');
            return i < 0 ? [kv, ''] : [kv.slice(0, i), kv.slice(i + 1)];
          }),
        );
        if (opts.type === 'bind' || opts.type === undefined) {
          if (opts.from) cur.mounts.push(opts.from);
          else cur.mounts.push('.'); // a bind of the context itself
        }
      }
    }
  }
  return stages;
}

const norm = (p: string): string =>
  posix.normalize(p.replace(/\\/g, '/').replace(/^\.\//, '')).replace(/^\.$/, '');

export function dockerfileInputs(o: {
  dockerfileText: string;
  /** Repository-relative Dockerfile path. */
  dockerfile: string;
  /** Repository-relative build context. */
  context: string;
  target?: string | undefined;
  /** Named build contexts → repository-relative folder. */
  buildContexts: Record<string, string>;
}): ImageInputs {
  const stages = parseStages(o.dockerfileText);
  const patterns = new Set<string>([norm(o.dockerfile)]);
  const ctx = norm(o.context);
  let whole = false;
  const inCtx = (src: string): string => norm(posix.join(ctx, src));
  const byName = new Map<string, Stage>();
  for (const s of stages) if (s.name) byName.set(s.name.toLowerCase(), s);
  const start = o.target
    ? stages.find((s) => s.name?.toLowerCase() === o.target?.toLowerCase())
    : stages[stages.length - 1];
  if (!start) return { patterns: [...patterns], wholeContext: true };
  const seen = new Set<Stage>();
  const queue: Stage[] = [start];
  const stageOf = (ref: string): Stage | undefined => {
    const byN = byName.get(ref.toLowerCase());
    if (byN) return byN;
    const ix = /^\d+$/.test(ref) ? Number(ref) : -1;
    return ix >= 0 ? stages[ix] : undefined;
  };
  const ctxFolder = (ref: string): string | undefined => o.buildContexts[ref];
  while (queue.length) {
    const st = queue.pop() as Stage;
    if (seen.has(st)) continue;
    seen.add(st);
    const base = stageOf(st.from);
    if (base) queue.push(base);
    else if (ctxFolder(st.from) !== undefined) patterns.add(`${norm(ctxFolder(st.from) as string)}/**`);
    for (const c of st.copies) {
      if (c.from !== null) {
        const dep = stageOf(c.from);
        if (dep) {
          queue.push(dep);
          continue;
        }
        const folder = ctxFolder(c.from);
        if (folder === undefined) continue; // an external image: not in the repository
        if (c.unresolved) patterns.add(`${norm(folder)}/**`);
        else for (const s of c.sources) patterns.add(norm(posix.join(norm(folder), s)));
        continue;
      }
      if (c.unresolved) {
        whole = true;
        continue;
      }
      for (const s of c.sources) {
        const n = norm(s);
        if (n === '' || n === '.' || n === '/') whole = true;
        else patterns.add(inCtx(s));
      }
    }
    for (const m of st.mounts) {
      const dep = stageOf(m);
      if (dep) queue.push(dep);
      else if (m === '.') whole = true;
      else if (ctxFolder(m) !== undefined) patterns.add(`${norm(ctxFolder(m) as string)}/**`);
    }
  }
  if (whole) patterns.add(ctx === '' ? '**' : `${ctx}/**`);
  for (const f of [ctx === '' ? '.dockerignore' : `${ctx}/.dockerignore`, `${o.dockerfile}.dockerignore`])
    patterns.add(norm(f));
  return { patterns: [...patterns], wholeContext: whole };
}

/** Docker's ignore rules: patterns relative to the context, `!` re-includes, the last match wins. */
export function dockerignored(ignoreText: string | null, relToContext: string): boolean {
  if (!ignoreText) return false;
  let ignored = false;
  for (const raw of ignoreText.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let neg = false;
    if (line.startsWith('!')) {
      neg = true;
      line = line.slice(1).trim();
    }
    line = norm(line.replace(/^\/+/, '')).replace(/\/+$/, '');
    if (!line) continue;
    const hit = (() => {
      try {
        return (
          picomatch(line, { dot: true })(relToContext) || picomatch(`${line}/**`, { dot: true })(relToContext)
        );
      } catch {
        return false;
      }
    })();
    if (hit) ignored = !neg;
  }
  return ignored;
}

/** Does a changed path fall under one of the inputs? A gitlink (submodule folder) matches as a folder. */
export function pathMatches(
  changed: string,
  inputs: ImageInputs,
  ignore: { text: string | null; context: string },
): boolean {
  const p = norm(changed);
  const ctx = norm(ignore.context);
  for (const pat of inputs.patterns) {
    let hit = false;
    try {
      hit = p === pat || picomatch(pat, { dot: true })(p) || picomatch(`${pat}/**`, { dot: true })(p);
      // a changed folder (a submodule pointer) that holds an input
      if (!hit && !pat.includes('*')) hit = pat.startsWith(`${p}/`);
      if (!hit && pat.includes('*')) hit = pat.startsWith(`${p}/`);
    } catch {
      hit = true;
    }
    if (!hit) continue;
    const rel = ctx && p.startsWith(`${ctx}/`) ? p.slice(ctx.length + 1) : ctx ? null : p;
    if (rel !== null && p !== pat && dockerignored(ignore.text, rel)) continue;
    return true;
  }
  return false;
}
