// Checks that the desktop app's icons are configured and present before packaging.
// Usage: node apps/desktop/scripts/check-icons.mjs
// electron-builder silently falls back to other icon files when a configured one is missing, and only warns
// ("application icon is not set") when none resolves; so CI runs this check as well as grepping the package log.
// Plain Node, no dependencies: the same line-section reading of electron-builder.yml the tests use.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PLATFORMS = ['mac', 'win', 'linux'];

const lines = (yml) => yml.replace(/\r\n/g, '\n').split('\n');
/** A value without its trailing comment and quotes. */
const bare = (v) =>
  v
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^['"]|['"]$/g, '');

/** The lines of one top-level section. */
export function section(yml, name) {
  const all = lines(yml);
  const start = all.indexOf(`${name}:`);
  if (start < 0) return [];
  const end = all.findIndex((l, i) => i > start && /^\S/.test(l));
  return all.slice(start + 1, end < 0 ? undefined : end);
}

/** Every configured icon path ({ path, where }): the icon: of each section and the build/ entries under files:. */
export function iconPaths(yml) {
  const out = [];
  let top = '';
  for (const l of lines(yml)) {
    const head = l.match(/^([A-Za-z]\w*):/);
    if (head) top = head[1];
    const icon = l.match(/^\s+icon:\s*(.+)$/);
    if (icon) out.push({ path: bare(icon[1]), where: `${top}.icon` });
  }
  for (const l of section(yml, 'files')) {
    const entry = l.match(/^\s+-\s+(build\/.+)$/);
    if (entry && !/[*?{]/.test(entry[1])) out.push({ path: bare(entry[1]), where: 'files' });
  }
  return out;
}

/** Those of mac, win and linux whose section sets no icon. */
export function platformsWithoutIcon(yml) {
  return PLATFORMS.filter((p) => !section(yml, p).some((l) => /^\s+icon:\s*\S/.test(l)));
}

/** The configured icon paths that do not exist under `dir`; a folder must hold at least one NxN.png. */
export function missingIcons(dir, yml = readFileSync(join(dir, 'electron-builder.yml'), 'utf8')) {
  return iconPaths(yml).filter(({ path }) => {
    const full = join(dir, path);
    if (!existsSync(full)) return true;
    if (statSync(full).isDirectory()) return !readdirSync(full).some((f) => /^\d+x\d+\.png$/.test(f));
    return false;
  });
}

function main() {
  const yml = readFileSync(join(DESKTOP, 'electron-builder.yml'), 'utf8');
  const problems = [
    ...platformsWithoutIcon(yml).map((p) => `electron-builder.yml sets no ${p}.icon`),
    ...missingIcons(DESKTOP, yml).map(
      ({ path, where }) => `${path} (${where}) is missing; run pnpm --filter @aom/desktop icons`,
    ),
  ];
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(
    `Icons present: ${iconPaths(yml)
      .map(({ path, where }) => `${path} (${where})`)
      .join(', ')}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
