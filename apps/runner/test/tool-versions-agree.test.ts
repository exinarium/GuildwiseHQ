import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STARTERS } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { TRUSTED_TOOLS } from '../src/toolbox/trusted-list.ts';
import { UV_VERSION } from '../src/toolchain/pins.ts';

const root = join(import.meta.dirname, '..', '..', '..');

/** One version per tool: the starters, the trusted list (code and docs) and the runner's own pins agree. */
describe('tool versions agree', () => {
  const starterVersions = new Map<string, Set<string>>();
  for (const s of STARTERS)
    for (const t of s.tools) {
      const set = starterVersions.get(t.tool) ?? new Set<string>();
      set.add(t.version);
      starterVersions.set(t.tool, set);
    }
  const docRows = new Map<string, string>();
  for (const line of readFileSync(join(root, 'docs', 'TRUSTED-TOOLS.md'), 'utf8').split('\n')) {
    const m = /^\| `([^`]+)` \| [^|]+ \| ([^|\s]+) \|/.exec(line);
    if (m?.[1] && m[2]) docRows.set(m[1], m[2]);
  }
  const runnerPins: Record<string, string> = { 'python-uv': UV_VERSION };

  it('every starter tool has one version, and the trusted list, its docs and the runner pins say the same', () => {
    const mismatches: string[] = [];
    expect(starterVersions.size).toBeGreaterThan(0);
    for (const [id, versions] of starterVersions) {
      if (versions.size !== 1) {
        mismatches.push(`${id}: starters pin ${[...versions].join(', ')}`);
        continue;
      }
      const [version] = [...versions];
      const trusted = TRUSTED_TOOLS.filter((t) => t.id === id).map((t) => t.version);
      if (!trusted.includes(version as string))
        mismatches.push(`${id}: starters ${version}, trusted list ${trusted.join(', ') || 'none'}`);
      if (docRows.get(id) !== version)
        mismatches.push(`${id}: starters ${version}, docs/TRUSTED-TOOLS.md ${docRows.get(id) ?? 'none'}`);
      if (runnerPins[id] && runnerPins[id] !== version)
        mismatches.push(`${id}: starters ${version}, runner pin ${runnerPins[id]}`);
    }
    for (const t of TRUSTED_TOOLS)
      if (!starterVersions.has(t.id)) mismatches.push(`${t.id}: on the trusted list but no starter uses it`);
    expect(mismatches).toEqual([]);
  });

  it("the runner's own Node.js is the starters' Node.js, for all four platforms", () => {
    const node = [...(starterVersions.get('node') ?? [])];
    expect(node).toHaveLength(1);
    const v = node[0] as string;
    const runtime = JSON.parse(readFileSync(join(root, 'scripts', 'node-runtime.json'), 'utf8')) as Record<
      string,
      { url: string; sha256: string }
    >;
    expect(Object.keys(runtime).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
    for (const [platform, f] of Object.entries(runtime)) {
      expect(f.url, platform).toContain(`/v${v}/node-v${v}-${platform}.`);
      expect(f.sha256, platform).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
