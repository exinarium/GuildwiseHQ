// Makes the app's icon files in build/ from the brand files of the web app. Nothing is drawn here: logo-mark.svg (the
// mark LogoMark shows) for the app icons, favicon.svg (the brand's 16 px drawing of the mark) for the tray.
// Usage: pnpm --filter @aom/desktop icons
// Uses electron-builder's own icon tool, the one it runs when it converts icons at package time (a checksum-pinned
// download from GitHub on the first run; ELECTRON_BUILDER_ICONS_TOOLSET_DIR may point at an extracted bundle instead).
// app-builder-lib/out/toolsets/icons.js is an internal module of the locked electron-builder: if a later version moves
// it, only this dev script breaks, not packaging or CI. The generated files are committed; CI never runs this.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), '..');
const BRAND = join(DESKTOP, '../web/public/brand');
const BUILD = join(DESKTOP, 'build');
const LOGO_MARK = join(BRAND, 'logo-mark.svg');
const FAVICON = join(BRAND, 'favicon.svg');
/** Since macOS 11 the Dock draws an 824 px tile centred on a 1024 px canvas. */
const MAC_TILE = 824 / 1024;

/** The SVG with only its viewBox widened so the 64x64 tile sits on the macOS icon grid. */
export function padForMac(svg) {
  const m = svg.match(/viewBox="0 0 64 64"/);
  if (!m)
    throw new Error('logo-mark.svg: expected viewBox="0 0 64 64"; check the padding before regenerating');
  const size = Number((64 / MAC_TILE).toFixed(3));
  const offset = Number(((size - 64) / 2).toFixed(3));
  return svg.replace(m[0], `viewBox="${-offset} ${-offset} ${size} ${size}"`);
}

async function main() {
  const require = createRequire(import.meta.url);
  // app-builder-lib is a dependency of electron-builder, resolved from its folder (pnpm keeps it next to it)
  const fromBuilder = createRequire(require.resolve('electron-builder'));
  const { runIconsTool } = fromBuilder('app-builder-lib/out/toolsets/icons.js');

  const work = mkdtempSync(join(tmpdir(), 'guildwise-icons-'));
  const made = [];
  const out = (file, source) => made.push(`${relative(DESKTOP, file)}  <- ${relative(DESKTOP, source)}`);
  /** Runs the tool on `input` into a fresh folder and returns that folder. */
  const run = async (name, inputFile, outputFormat) => {
    const outDir = join(work, name);
    mkdirSync(outDir);
    await runIconsTool({ inputFile, outputFormat, outDir });
    return outDir;
  };
  try {
    // 1. the Linux PNG set (and the window icon) from the mark
    const set = await run('set', LOGO_MARK, 'set');
    const icons = join(BUILD, 'icons');
    rmSync(icons, { recursive: true, force: true });
    mkdirSync(icons, { recursive: true });
    for (const f of readdirSync(set).filter((f) => /^\d+x\d+\.png$/.test(f))) {
      copyFileSync(join(set, f), join(icons, f));
      out(join(icons, f), LOGO_MARK);
    }

    // 2. Windows
    const ico = await run('ico', LOGO_MARK, 'ico');
    copyFileSync(join(ico, 'icon.ico'), join(BUILD, 'icon.ico'));
    out(join(BUILD, 'icon.ico'), LOGO_MARK);

    // 3. macOS, from a padded copy of the mark
    const padded = join(work, 'logo-mark-mac.svg');
    writeFileSync(padded, padForMac(readFileSync(LOGO_MARK, 'utf8')));
    const icns = await run('icns', padded, 'icns');
    copyFileSync(join(icns, 'icon.icns'), join(BUILD, 'icon.icns'));
    out(join(BUILD, 'icon.icns'), LOGO_MARK);

    // 4. the tray and menu-bar item from the brand's small-size drawing
    const tray = await run('tray', FAVICON, 'set');
    copyFileSync(join(tray, '16x16.png'), join(BUILD, 'tray.png'));
    copyFileSync(join(tray, '32x32.png'), join(BUILD, 'tray@2x.png'));
    out(join(BUILD, 'tray.png'), FAVICON);
    out(join(BUILD, 'tray@2x.png'), FAVICON);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(made.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
