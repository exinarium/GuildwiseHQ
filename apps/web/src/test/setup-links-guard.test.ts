/**
 * Code hosts and AI accounts are set up in one place each (Settings > Code hosting, Settings > AI accounts). No source
 * file or help article may send people to the old setup places on Integrations or the computer card.
 */
import { describe, expect, it } from 'vitest';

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

  it('the glob found the sources and the articles', () => {
    expect(appSources.length).toBeGreaterThan(100);
    expect(Object.keys(articles).length).toBeGreaterThan(5);
  });
});
