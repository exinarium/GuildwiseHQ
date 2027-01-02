import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Workspace package name -> repository-relative folder, read from `pnpm-workspace.yaml` (or `package.json` workspaces).
 * Used to place a test file a pnpm log prints under its package. Never throws: on any problem the map is empty.
 */
export function workspacePackages(root: string): Record<string, string> {
  try {
    const globs: string[] = [];
    const yamlPath = join(root, 'pnpm-workspace.yaml');
    if (existsSync(yamlPath)) {
      let inList = false;
      for (const line of readFileSync(yamlPath, 'utf8').split(/\r?\n/)) {
        if (/^packages\s*:/.test(line)) inList = true;
        else if (/^\S/.test(line)) inList = false;
        else if (inList) {
          const m = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line);
          if (m && !m[1]!.startsWith('!')) globs.push(m[1]!);
        }
      }
    } else {
      const pj = join(root, 'package.json');
      if (existsSync(pj)) {
        const ws = JSON.parse(readFileSync(pj, 'utf8')).workspaces;
        const list: unknown = Array.isArray(ws) ? ws : ws?.packages;
        if (Array.isArray(list)) globs.push(...list.filter((g): g is string => typeof g === 'string'));
      }
    }
    const dirs: string[] = [];
    for (const g of globs) {
      const base = g.replace(/\/+$/, '');
      if (base.endsWith('/*') || base.endsWith('/**')) {
        const parent = base.replace(/\/\*+$/, '');
        const full = join(root, parent);
        if (!existsSync(full)) continue;
        for (const e of readdirSync(full, { withFileTypes: true }))
          if (e.isDirectory()) dirs.push(`${parent}/${e.name}`);
      } else dirs.push(base);
    }
    const out: Record<string, string> = {};
    for (const d of dirs.sort()) {
      const pj = join(root, d, 'package.json');
      if (!existsSync(pj)) continue;
      const name = JSON.parse(readFileSync(pj, 'utf8')).name;
      if (typeof name === 'string' && name) out[name] = d;
    }
    return out;
  } catch {
    return {};
  }
}
