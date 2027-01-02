import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sealMarkerFor } from '../src/policy/integrity.ts';
import { type Policy, parsePolicy } from '../src/policy/schema.ts';
import { STANDARD_ACCEPT_PHRASE } from '../src/policy/trust-profile.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import { policyPath, readPolicy, writePolicy } from '../src/setup/policy-file.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { runSetup, type SetupDeps } from '../src/setup/setup.ts';
import { codeFoldersOf } from '../src/setup/trust.ts';
import type { Executor } from '../src/toolchain/exec.ts';

const ORG_A = randomUUID();
const AGENT_A = randomUUID();
const WEBSITE = 'github.com/acme/website';
const API = 'github.com/acme/api';

function machine(extra: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gw-trust-'));
  const dataRoot = join(home, '.aom-runner');
  mkdirSync(dataRoot, { recursive: true });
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
          workstationId: randomUUID(),
          addedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  const offers = (repos: Array<{ url: string; name: string }>) =>
    writeFileSync(
      join(dataRoot, 'setup-offers.json'),
      JSON.stringify({
        orgs: [
          { orgId: ORG_A, orgName: 'Acme', role: 'Owner', devopsAgentId: AGENT_A, devopsAgentName: 'Devon' },
        ],
        repos,
        ...extra,
      }),
    );
  offers([{ url: `https://${WEBSITE}.git`, name: 'website' }]);
  const out: string[] = [];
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
    out: (l) => out.push(l),
    exec,
  });
  const policy = (): Policy => parsePolicy(readFileSync(policyPath(home), 'utf8'));
  return { home, dataRoot, out, deps, policy, offers };
}

/** Types `sentence` at the Standard block, then the screen keys, then Enter; `choose` answers item 0's question. */
function prompter(sentence: string, keys: string[] = [], choose?: string): Prompter {
  const typed = [...keys, ''];
  return {
    async confirm(_q, def) {
      return def;
    },
    async choose(q, choices, def) {
      if (/keep Balanced/.test(q) && choose && (choices as readonly string[]).includes(choose))
        return choose as typeof def;
      if (/^1\) Yes/.test(q)) return '1' as typeof def;
      return def;
    },
    async text(q, def = '') {
      if (/Type "I accept/.test(q) || /Press Enter to go on/.test(q)) return sentence;
      if (/Press Enter to accept/.test(q)) return typed.shift() ?? '';
      return def;
    },
    async secret() {
      return '';
    },
  };
}

const opts = () => parseSetupOptions({}, {});
const saved = { token: process.env.AOM_SHIFT_TOKEN, id: process.env.AOM_SHIFT_ID };
beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});
afterEach(() => {
  if (saved.token !== undefined) process.env.AOM_SHIFT_TOKEN = saved.token;
  if (saved.id !== undefined) process.env.AOM_SHIFT_ID = saved.id;
  delete process.env.GUILDWISE_TRUST_PROFILE;
});

const strip = (p: Policy) => {
  const { runnerUser: _r, ...rest } = p;
  return rest;
};

describe('setup: the Standard block (A12.4)', () => {
  it('Enter is Strict: no profile, no list, no grant, no ceiling root (same as --yes)', async () => {
    const a = machine();
    await runSetup(a.deps(prompter('')), opts());
    const p = a.policy();
    expect('trustProfile' in p).toBe(false);
    expect('dependencyInstallRepos' in p).toBe(false);
    expect(p.devops.agents).toEqual({});
    expect(p.ceiling.mountRoots).toEqual([]);
    expect(a.out).toContain('Strict: everything asks, as before.');
    expect(a.out.some((l) => l.includes('trust profile    Strict'))).toBe(true);
    const b = machine();
    await runSetup(b.deps(null), parseSetupOptions({ yes: true }, {}));
    expect(strip(p)).toEqual(strip(b.policy()));
  });

  it('the exact sentence writes Standard, the repositories, the helper, item 7 and the code folder, sealed', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE)), opts());
    const p = m.policy();
    expect(p.trustProfile).toBe('standard');
    expect(p.dependencyInstallRepos).toEqual({ [WEBSITE]: true });
    expect(p.devops.agents).toEqual({ [ORG_A]: AGENT_A });
    expect(p.devopsInstall).toBe(true);
    expect(p.ceiling.mountRoots).toEqual([realpathSync(join(m.home, 'src'))]);
    expect(readPolicy(policyPath(m.home), sealMarkerFor(m.dataRoot)).trustProfile).toBe('standard');
    const block = m.out.join('\n');
    expect(block).toContain('website (github.com/acme/website)');
    expect(block).toContain('DevOps helper "Devon" of Acme (you are Owner)');
    expect(m.out.some((l) => l.includes('trust profile    Balanced (accepted at this keyboard)'))).toBe(true);
    expect(m.out.some((l) => l.includes('dependency installs 1 repository without asking'))).toBe(true);
  });

  it.each(['i accept the standard profile', 'I accept the Standard', 'yes', `${STANDARD_ACCEPT_PHRASE}!`])(
    'a different answer (%s) is Strict',
    async (answer) => {
      const m = machine();
      await runSetup(m.deps(prompter(answer)), opts());
      expect('trustProfile' in m.policy()).toBe(false);
      expect(m.policy().devops.agents).toEqual({});
    },
  );

  it('no prompter (--yes) with the environment variable set is Strict', async () => {
    process.env.GUILDWISE_TRUST_PROFILE = 'standard';
    const m = machine();
    await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
    expect('trustProfile' in m.policy()).toBe(false);
    expect('dependencyInstallRepos' in m.policy()).toBe(false);
  });

  it('a profile in the server offers is ignored', async () => {
    const m = machine({ trustProfile: 'standard', dependencyInstallRepos: { [WEBSITE]: true } });
    await runSetup(m.deps(prompter('')), opts());
    expect('trustProfile' in m.policy()).toBe(false);
    expect('dependencyInstallRepos' in m.policy()).toBe(false);
  });

  it('shows the Balanced sentence; the older sentence still chooses Balanced, any other sentence is Strict', async () => {
    const asked: string[] = [];
    const shown = prompter('');
    const text = shown.text.bind(shown);
    shown.text = async (q, def) => {
      asked.push(q);
      return text(q, def);
    };
    await runSetup(machine().deps(shown), opts());
    expect(asked).toContain('Type "I accept Balanced" to choose Balanced, or press Enter for Strict:');
    const old = machine();
    await runSetup(old.deps(prompter('I accept the Standard profile')), opts());
    expect(old.policy().trustProfile).toBe('standard');
    expect(old.out).toContain('Balanced: accepted at this keyboard.');
    const other = machine();
    await runSetup(other.deps(prompter('I accept balanced')), opts());
    expect('trustProfile' in other.policy()).toBe(false);
  });

  it('a re-run under Standard: Enter changes nothing; the sentence adds only the new repository', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE)), opts());
    const first = m.policy();
    m.offers([
      { url: `https://${WEBSITE}.git`, name: 'website' },
      { url: `https://${API}.git`, name: 'api' },
    ]);
    m.out.length = 0;
    await runSetup(m.deps(prompter('')), opts());
    expect(m.policy().dependencyInstallRepos).toEqual(first.dependencyInstallRepos);
    expect(m.policy().trustProfile).toBe('standard');
    expect(m.out.join('\n')).toContain('Repositories added since; their dependency installs still ask:');
    expect(m.out.join('\n')).toContain('api (github.com/acme/api)');
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE)), opts());
    expect(m.policy().dependencyInstallRepos).toEqual({ [API]: true, [WEBSITE]: true });
    expect(m.policy().ceiling.mountRoots).toEqual(first.ceiling.mountRoots);
  });

  it('item 0 narrowed to Strict drops the profile list', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE)), opts());
    await runSetup(m.deps(prompter('', ['0'], '2')), opts());
    expect(m.policy().trustProfile).toBe('strict');
    expect('dependencyInstallRepos' in m.policy()).toBe(false);
  });

  it('after the sentence, item 1a set to No leaves the grant unwritten', async () => {
    const m = machine();
    const p = prompter(STANDARD_ACCEPT_PHRASE, ['1a']);
    p.confirm = async (q, def) => (/DevOps helper/.test(q) ? false : def);
    await runSetup(m.deps(p), opts());
    expect(m.policy().trustProfile).toBe('standard');
    expect(m.policy().devops.agents).toEqual({});
  });

  it('a Strict policy written before stays byte-identical on a Strict re-run', async () => {
    const m = machine();
    await runSetup(m.deps(prompter('')), opts());
    const before = readFileSync(policyPath(m.home), 'utf8');
    writePolicy(policyPath(m.home), m.policy());
    await runSetup(m.deps(prompter('')), opts());
    expect(readFileSync(policyPath(m.home), 'utf8')).toBe(before);
  });
});

describe('setup: item 0 narrowed back to Strict after the sentence', () => {
  const after = (out: string[], line: string) => out.slice(out.indexOf(line) + 1);

  it('saves Strict with the helper and item 7 at their defaults, and says which rows were reset', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE, ['0'], '2')), opts());
    const p = m.policy();
    expect(p.devops.agents).toEqual({});
    expect('devopsInstall' in p).toBe(false);
    expect('trustProfile' in p).toBe(false);
    expect('dependencyInstallRepos' in p).toBe(false);
    const line = 'Strict: rows 1a, 7 were set back to their defaults.';
    expect(m.out).toContain(line);
    const screen = after(m.out, line);
    expect(screen.some((l) => / 1a .*\bNo$/.test(l))).toBe(true);
    // Strict asks for every tool
    expect(screen.some((l) => / 7 .*Asks you each time$/.test(l))).toBe(true);
    // same as a fresh Strict setup
    const b = machine();
    await runSetup(b.deps(prompter('')), opts());
    expect(strip(p)).toEqual(strip(b.policy()));
  });

  it('a helper confirmed by hand after the sentence is kept; only item 7 is reset', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE, ['1a', '0'], '2')), opts());
    const p = m.policy();
    expect(p.devops.agents).toEqual({ [ORG_A]: AGENT_A });
    expect('devopsInstall' in p).toBe(false);
    expect('trustProfile' in p).toBe(false);
    expect(m.out).toContain('Strict: row 7 was set back to its default.');
  });

  it('choosing Standard again with the sentence pre-sets both rows again', async () => {
    const m = machine();
    await runSetup(m.deps(prompter(STANDARD_ACCEPT_PHRASE, ['0', '0'], '2')), opts());
    const p = m.policy();
    expect(p.trustProfile).toBe('standard');
    expect(p.devops.agents).toEqual({ [ORG_A]: AGENT_A });
    expect(p.devopsInstall).toBe(true);
    expect(p.dependencyInstallRepos).toEqual({ [WEBSITE]: true });
  });

  it('writes nothing before save', async () => {
    const m = machine();
    const file = policyPath(m.home);
    const seen: boolean[] = [];
    const p = prompter(STANDARD_ACCEPT_PHRASE, ['0'], '2');
    const text = p.text.bind(p);
    p.text = async (q, def) => {
      if (/Press Enter to accept/.test(q)) seen.push(existsSync(file));
      return text(q, def);
    };
    await runSetup(m.deps(p), opts());
    expect(seen).toEqual([false, false]);
    expect(m.policy().devops.agents).toEqual({});
  });
});

describe('codeFoldersOf', () => {
  it('reads repoRoots of the pairings, falls back to the clones folder, and leaves out refused folders', () => {
    const home = mkdtempSync(join(tmpdir(), 'gw-cf-'));
    const pair = join(home, 'pair');
    const code = join(home, 'code');
    mkdirSync(pair);
    mkdirSync(code);
    const nl = {
      home,
      policyRoot: join(home, '.config'),
      runnerRoot: join(home, '.aom-runner'),
      worktrees: join(home, 'wt'),
    };
    writeFileSync(join(pair, 'config.json'), JSON.stringify({ repoRoots: [code, home] }));
    const r = codeFoldersOf([pair], join(home, 'src'), nl);
    expect(r.folders).toEqual([realpathSync(code)]);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain(home);
    const fb = join(home, 'src');
    mkdirSync(fb);
    expect(codeFoldersOf([], fb, nl).folders).toEqual([realpathSync(fb)]);
  });
});
