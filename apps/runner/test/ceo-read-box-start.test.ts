import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter, ceoReadBoxFallback } from '../src/adapters/claude-code.ts';
import type { RuntimeSession } from '../src/adapters/types.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';

/**
 * GWP-600: the start path of a woken CEO shift on Claude Code. When the read box cannot start here (in this test the
 * claude binary lives in a temporary folder, which the box refuses), the shift still starts, in today's restricted CEO
 * profile, and the project clones it was given are dropped: nothing is wider than before.
 */
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const ceoRole = BUILTIN_ROLES.find((r) => r.key === 'ceo');
afterAll(() => cleanupTmp());

async function setup() {
  const t = tmp();
  const bin = join(t, 'fakeclaude');
  writeFileSync(
    bin,
    `#!/bin/sh
prev=
for a in "$@"; do
  if [ "$prev" = --settings ]; then mkdir -p "${t}/own-$2"; cp -R "$(dirname "$a")/." "${t}/own-$2/"; fi
  prev=$a
done
: > "${t}/started-$2"
echo '{"type":"system"}'
exit 0
`,
  );
  chmodSync(bin, 0o755);
  const paths = runnerPaths(join(t, 'data'));
  const sandbox = await ensureSandbox(paths, A, 'Ada');
  const clone = join(t, 'repos', 'toy');
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, '.env'), 'SECRET=1\n');
  const vault = join(t, 'vaults', 'org');
  mkdirSync(vault, { recursive: true });
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({
      bin,
      sandbox: 'best_effort',
      authMode: 'oauth',
      oauthToken: 'sk-ant-oat-x',
    }),
    paths,
    // the restricted profile's own settings (on Linux the session otherwise runs in the runner's box)
    { agentBox: false },
  );
  const shift = async (tag: string, over: object = {}) => {
    const s: RuntimeSession = await adapter.start({
      shiftId: tag,
      prompt: tag,
      instructionsMarkdown: '',
      cwd: sandbox.scratch,
      sandbox,
      addDirs: [],
      readDirs: [],
      env: { AOM_SHIFT_TOKEN: 'tok' },
      maxShiftMinutes: 5,
      kind: 'ceo',
      agent: {
        agentId: A,
        name: 'Ada',
        roleKey: 'ceo',
        seniority: 'senior',
        runtime: 'claude-code',
        model: 'sonnet',
        skills: [],
        permissions: ceoRole?.permissions,
        isDevops: false,
      },
      ...over,
    } as never);
    await waitUntil(() => existsSync(join(t, `started-${tag}`)));
    for await (const _ of s.events());
    return JSON.parse(readFileSync(join(t, `own-${tag}`, 'settings.json'), 'utf8'));
  };
  return { shift, clone, vault, adapter };
}

describe('a woken CEO shift whose read box cannot start (GWP-600 fail closed)', () => {
  it('reports why the box is missing here, so the runner does not advertise it', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      expect(s.adapter.ceoReadBoxMissing()).toEqual(expect.any(String));
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('starts in the restricted CEO profile, exactly as a shift without the flag, and drops the clones', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const plain = await s.shift('plain');
      const asked = await s.shift('asked', { ceoReadBox: true, readDirs: [s.clone] });
      expect(asked.permissions.allow).toEqual(plain.permissions.allow);
      expect(asked.permissions.deny).toEqual(plain.permissions.deny);
      expect(asked.permissions.allow).toContain('Bash(aom:*)');
      expect(asked.permissions.allow).not.toContain('Bash(git log:*)');
      expect(JSON.stringify(asked)).not.toContain(s.clone);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });
});

describe('the read-box fallback keeps the organization vaults (GWP-600 regression)', () => {
  it("with a vault folder in readDirs the fallback settings equal the plain shift's and still list the vault", async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const plain = await s.shift('vplain', { readDirs: [s.vault] });
      const asked = await s.shift('vasked', {
        ceoReadBox: true,
        ceoReadClones: [s.clone],
        readDirs: [s.clone, s.vault],
      });
      expect(asked.permissions).toEqual(plain.permissions);
      expect(JSON.stringify(plain)).toContain(s.vault);
      expect(JSON.stringify(asked)).toContain(s.vault);
      expect(JSON.stringify(asked)).not.toContain(s.clone);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('drops only the clones; without the clone list it drops every read folder (fail closed)', () => {
    const out = ceoReadBoxFallback({
      ceoReadBox: true,
      ceoReadClones: ['/r/p'],
      readDirs: ['/r/p', '/v/org', '/v/project'],
    });
    expect(out.readDirs).toEqual(['/v/org', '/v/project']);
    expect(out.ceoReadBox).toBe(false);
    expect('ceoReadClones' in out).toBe(false);
    expect(ceoReadBoxFallback({ readDirs: ['/r/p', '/v/org'] }).readDirs).toEqual([]);
  });
});
