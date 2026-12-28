/**
 * Code hosts and AI accounts are set up in one place each (Settings > Code hosting, Settings > AI accounts). No source
 * file or help article may send people to the old setup places on Integrations or the computer card.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = join(__dirname, '../../../..');

// tests, installed packages and the dated What's new entries (they describe the app as it was) are not checked
const SKIPPED_DIRS = new Set(['node_modules', 'test', 'whats-new']);

/** Source and text files under a folder, without tests, installed packages and What's new entries. */
function textFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return SKIPPED_DIRS.has(e.name) ? [] : textFiles(path);
    if (!/\.(ts|tsx|md|sh|ps1)$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) return [];
    return [path];
  });
}

const sources = import.meta.glob('../**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const articles = import.meta.glob('../help/articles/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

// the tests themselves (this folder) name old addresses on purpose
const appSources = Object.entries(sources).filter(
  ([path]) => path.startsWith('../') && !path.startsWith('../test/'),
);
const OLD_FOCUS =
  /integrations\?focus=(github|gitlab|bitbucket|azure|ssh|claude|codex|gemini|anthropic|openai|google|bedrock|vertex|gateway)/;

describe('links to code-host and AI-account setup', () => {
  it('no file but lib/service-home.ts builds an Integrations link', () => {
    const offenders = appSources
      .filter(([path, text]) => path !== '../lib/service-home.ts' && /\bintegrationsLink\b/.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('no source links an old Integrations address for a code host or an AI account', () => {
    const offenders = appSources.filter(([, text]) => OLD_FOCUS.test(text)).map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('only the chooser and the Integrations page build the Integrations path of a computer themselves', () => {
    const allowed = new Set([
      '../lib/service-home.ts',
      '../components/integrations/WorkstationChooser.tsx',
      '../pages/Integrations.tsx',
    ]);
    const offenders = appSources
      .filter(
        ([path, text]) => !allowed.has(path) && /\/settings\/computers\/\$\{[^}]+\}\/integrations/.test(text),
      )
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('no help article points to the old AI runtime section or Git hosts panel', () => {
    const phrases = [
      'Integrations, AI runtime',
      'under **AI runtime**',
      'on the AI runtime section',
      '**Git hosts** panel',
    ];
    const offenders = Object.entries(articles).flatMap(([path, text]) =>
      phrases.filter((p) => text.includes(p)).map((p) => `${path}: ${p}`),
    );
    expect(offenders).toEqual([]);
  });

  it('no web, server, runner or shared text sends people to the computer card for keys or git hosts', () => {
    // the model switch and the local model endpoints stay on the computer card; keys, backends and git hosts do not
    const phrases = [
      /Workstations > Model providers/,
      /under Model providers(?! →)/,
      /under \*\*Model providers\*\*/,
      /open \*\*Model providers\*\*/,
      /Workstations, Git hosts/,
      /Workstations > Git hosts/,
      /Computers page \(Git hosts\)/,
      /Integrations page, AI runtime/,
      /gave the account on the Integrations page/,
      // Jira is still connected on the Integrations page; code hosts are not
      /Connect on the Integrations page(?!'\})/,
      /terminal installer and SSH keys/,
    ];
    const roots = ['apps/web/src', 'apps/server/src', 'apps/runner/src', 'packages/shared/src'];
    const files = roots.flatMap((root) => textFiles(join(REPO, root)));
    const offenders = files.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return phrases.filter((p) => p.test(text)).map((p) => `${relative(REPO, file)}: ${p.source}`);
    });
    expect(files.length).toBeGreaterThan(500);
    expect(offenders).toEqual([]);
  });

  it('the glob found the sources and the articles', () => {
    expect(appSources.length).toBeGreaterThan(100);
    expect(Object.keys(articles).length).toBeGreaterThan(5);
  });
});
