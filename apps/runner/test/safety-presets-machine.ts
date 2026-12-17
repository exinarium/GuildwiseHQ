import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Policy, parsePolicy } from '../src/policy/schema.ts';
import { policyPath } from '../src/setup/policy-file.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import type { SetupDeps } from '../src/setup/setup.ts';
import type { Executor } from '../src/toolchain/exec.ts';

/** A fixed machine for the A6 golden files: fixed ids, fixed key, two organisations (one with a helper), two repositories. */
export const ORG_A = '11111111-1111-4111-8111-111111111111';
export const ORG_B = '22222222-2222-4222-8222-222222222222';
export const AGENT_A = '33333333-3333-4333-8333-333333333333';
export const KEY = Buffer.alloc(32, 7);

export function machine() {
  const home = mkdtempSync(join(tmpdir(), 'gw-presets-'));
  const dataRoot = join(home, '.aom-runner');
  mkdirSync(dataRoot, { recursive: true });
  // the key of the policy folder, fixed so two runs seal the same body the same way
  mkdirSync(dirname(policyPath(home)), { recursive: true, mode: 0o700 });
  writeFileSync(join(dirname(policyPath(home)), 'policy.key'), KEY, { mode: 0o600 });
  writeFileSync(
    join(dataRoot, 'pairings.json'),
    JSON.stringify({
      version: 1,
      pairings: [
        {
          id: 'hq-12345678',
          label: 'devbox',
          dir: '.',
          serverUrl: 'https://hq.example.com',
          workstationId: '44444444-4444-4444-8444-444444444444',
          addedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    }),
  );
  writeFileSync(
    join(dataRoot, 'setup-offers.json'),
    JSON.stringify({
      orgs: [
        { orgId: ORG_A, orgName: 'Acme', role: 'Owner', devopsAgentId: AGENT_A, devopsAgentName: 'Devon' },
        { orgId: ORG_B, orgName: 'Beta', role: 'Member' },
      ],
      repos: [
        { url: 'https://github.com/acme/website.git', name: 'website' },
        { url: 'https://github.com/acme/api.git', name: 'api' },
      ],
    }),
  );
  const exec: Executor = {
    async run(cmd: string) {
      if (cmd === 'git') return { exitCode: 0, stdout: 'git version 2.53.0\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const deps = (prompter: Prompter | null): SetupDeps => ({
    home,
    uid: 990,
    username: 'guildwise-runner',
    platform: 'linux',
    dataRoot,
    prompter,
    out: () => {},
    exec,
  });
  const policy = (): Policy => parsePolicy(readFileSync(policyPath(home), 'utf8'));
  return { home, dataRoot, deps, policy, file: policyPath(home) };
}

/** Types `sentence` at the Standard block, then Enter on the screen (today's terminal path). */
export function typed(sentence: string): Prompter {
  return {
    async confirm(_q, def) {
      return def;
    },
    async choose(q, _c, def) {
      if (/^1\) Yes/.test(q)) return '1' as typeof def;
      return def;
    },
    async text(q, def = '') {
      if (/Standard profile/.test(q) || /Press Enter to go on/.test(q)) return sentence;
      if (/Press Enter to accept/.test(q)) return '';
      return def;
    },
    async secret() {
      return '';
    },
  };
}

/** The policy file with the tmp root replaced by <ROOT>, the seal left out (it depends on the root). */
export function portable(file: string, root: string): string {
  const obj = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete obj.integrity;
  delete obj.runnerUser;
  return `${JSON.stringify(obj, null, 2).split(root).join('<ROOT>')}\n`;
}
