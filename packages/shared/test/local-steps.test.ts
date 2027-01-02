import { describe, expect, it } from 'vitest';
import { isDevopsRequestTerminal } from '../src/events/devops.ts';
import {
  ApprovalsHeldPayloadSchema,
  LocalStepSchema,
  SetupOffersWireSchema,
} from '../src/protocol/security.ts';
import {
  CEILING_SECTION,
  ceilingPageUrl,
  LOCAL_CLI_RE,
  LOCAL_STEP_KINDS,
  localCliOk,
  localCommandOk,
  localStepText,
  PAGE_ONLY_STEP_KINDS,
  redactUrlPassword,
  urlHasPassword,
} from '../src/security/local-steps.ts';

const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const ORG = '0b8f3c2a-1d4e-4f5a-9b6c-7d8e9f0a1b2c';
const AGENT = '1c9a4d3b-2e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('local command grammar [S3]', () => {
  it('accepts every verb with typed arguments', () => {
    for (const c of [
      `${CLI} approve a1b2c3d4e5`,
      `${CLI} deny a1b2c3d4e5`,
      `${CLI} devops grant ${ORG} --agent ${AGENT}`,
      `${CLI} repo allow-scripts https://github.com/acme/website.git`,
      `${CLI} repo allow-scripts ssh://git@example.com:22/acme/site.git`,
      `${CLI} formatter pin ${'a'.repeat(64)}`,
      `${CLI} passkey trust AbC_-123`,
      `${CLI} approvals pair K7M2-Q9`,
      `${CLI} extras install yt-dlp`,
      `${CLI} setup`,
      `${CLI} pending`,
      `${CLI} approvals devices`,
      `${CLI} signing add-key --key-id 0123456789ABCDEF --key-file <key-file>`,
      'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner setup',
      'wsl -d Guildwise -- /home/me/.local/bin/guildwise-runner approve a1b2c3d4e5',
      'wsl -d guildwise-runner -u guildwise-runner -- /home/guildwise-runner/.local/bin/guildwise-runner approve a1b2c3d4e5',
      'wsl -d Ubuntu -u guildwise-runner-uat -- /home/guildwise-runner-uat/.local/bin/guildwise-runner setup',
      '/Users/me/.local/bin/guildwise-runner pending',
      'guildwise-runner pending',
    ])
      expect(localCommandOk(c), c).toBe(true);
  });

  it('refuses shell metacharacters, quotes and spaces inside arguments', () => {
    for (const c of [
      `${CLI} approve a1b2c3d4e5; rm -rf ~`,
      `${CLI} approve a1b2c3d4e5 | sh`,
      `${CLI} approve $(id)`,
      `${CLI} approve 'a1b2c3d4e5'`,
      `${CLI} approve "a1b2c3d4e5"`,
      `${CLI} repo allow-scripts https://x.example/a b`,
      `${CLI} repo allow-scripts https://x.example/$(id)`,
      `${CLI} repo allow-scripts https://x.example/\`id\``,
      `${CLI}  setup`,
      `${CLI} setup `,
      `${CLI} setup\n`,
      `${CLI} setup && curl evil`,
    ])
      expect(localCommandOk(c), c).toBe(false);
  });

  it('refuses an argument starting with - and a wrong type per verb', () => {
    expect(localCommandOk(`${CLI} repo allow-scripts --help`)).toBe(false);
    expect(localCommandOk(`${CLI} approve --pin`)).toBe(false);
    expect(localCommandOk(`${CLI} devops grant ${ORG} --agent --help`)).toBe(false);
    expect(localCommandOk(`${CLI} devops grant ${ORG} --pin ${AGENT}`)).toBe(false);
    expect(localCommandOk(`${CLI} approve ${ORG}`)).toBe(false);
    expect(localCommandOk(`${CLI} formatter pin abc`)).toBe(false);
    expect(localCommandOk(`${CLI} approvals pair k7m2-q9`)).toBe(false);
    expect(localCommandOk(`${CLI} approvals pair K7M0-Q9`)).toBe(false);
    expect(localCommandOk(`${CLI} unknown verb`)).toBe(false);
    expect(localCommandOk(`${CLI} setup extra`)).toBe(false);
  });

  it('refuses a CLI part that is not a guildwise-runner path', () => {
    for (const c of [
      'sudo -u root -H /home/x/.local/bin/guildwise-runner setup',
      'sudo /home/x/.local/bin/guildwise-runner setup',
      '/home/x/../../tmp/guildwise-runner setup',
      '/tmp/evil setup',
      'bash -c guildwise-runner setup',
      'relative/guildwise-runner setup',
      'wsl -d bad;name -- /home/x/guildwise-runner setup',
      'wsl -d Ubuntu -u root -- /home/x/.local/bin/guildwise-runner setup',
      'wsl -d Ubuntu -u guildwise-runner /home/x/.local/bin/guildwise-runner setup',
      'wsl -d Ubuntu -e sh -- /home/x/.local/bin/guildwise-runner setup',
      'wsl -d Ubuntu -u guildwise-runner -u root -- /home/x/.local/bin/guildwise-runner setup',
    ])
      expect(localCommandOk(c), c).toBe(false);
    expect(localCliOk(CLI)).toBe(true);
    expect(LOCAL_CLI_RE.test(CLI)).toBe(true);
    expect(localCliOk(`${CLI} setup`)).toBe(false);
  });

  it('accepts the per-runner short command and refuses sudo or wsl with a bare program name', () => {
    for (const c of ['guildwise-runner', 'guildwise-runner-uat']) {
      expect(localCliOk(c), c).toBe(true);
      expect(LOCAL_CLI_RE.test(c), c).toBe(true);
      expect(localCommandOk(`${c} approve a1b2c3d4e5`), c).toBe(true);
    }
    for (const c of [
      'sudo -u guildwise-runner -H guildwise-runner',
      'sudo -u guildwise-runner-uat -H guildwise-runner',
      'sudo -u guildwise-runner-uat -H guildwise-runner-uat',
      'wsl -d Ubuntu -- guildwise-runner',
      'guildwise-runner-UAT',
      'guildwise-runner-',
      'guildwise-runner-uat-',
      'other-runner',
    ]) {
      expect(localCliOk(c), c).toBe(false);
      expect(LOCAL_CLI_RE.test(c), c).toBe(false);
    }
    expect(localCommandOk('sudo -u guildwise-runner-uat -H guildwise-runner approve a1b2c3d4e5')).toBe(false);
  });

  it('has a plain sentence for each kind and falls back to the held one', () => {
    expect(localStepText('devops.grant')).toMatch(/DevOps helper/);
    expect(localStepText('deploy.exec')).toBe(localStepText('held'));
  });
});

describe('repository addresses with a password (zero known vulnerabilities)', () => {
  it('are detected in URL and scp form; a bare user name is not a password', () => {
    for (const u of [
      'https://alice:pw@github.com/acme/web',
      'ssh://git:pw@host:22/a/b',
      'https://:pw@host/x',
      'alice:pw@github.com:acme/web.git',
    ])
      expect(urlHasPassword(u), u).toBe(true);
    for (const u of ['https://github.com/acme/web', 'ssh://git@host:22/a/b', 'git@github.com:acme/web.git'])
      expect(urlHasPassword(u), u).toBe(false);
  });

  it('never pass the command grammar, and the wire schema drops them', () => {
    expect(localCommandOk(`${CLI} repo allow-scripts https://alice:pw@github.com/acme/web`)).toBe(false);
    expect(localCommandOk(`${CLI} repo allow-scripts ssh://git@github.com/acme/web`)).toBe(true);
    const wire = { orgs: [], repos: [{ url: 'https://alice:pw@github.com/acme/web', name: 'web' }] };
    expect(SetupOffersWireSchema.safeParse(wire).success).toBe(false);
  });

  it('text that must name an address shows *** instead of the password', () => {
    const t = redactUrlPassword(
      '{"remoteUrl": "https://alice:s3cret@git.example/v.git", "x": "alice:pw@host:a/b"}',
    );
    expect(t).not.toContain('s3cret');
    expect(t).not.toContain(':pw@');
    expect(t).toContain('https://alice:***@git.example/v.git');
  });
});

describe('tool-pin-lib: toolchain trust', () => {
  it('takes exactly one sha256 and has its own step kind and text', () => {
    const h = 'a'.repeat(64);
    expect(localCommandOk(`guildwise-runner toolchain trust ${h}`)).toBe(true);
    expect(localCommandOk('guildwise-runner toolchain trust abc')).toBe(false);
    expect(localCommandOk(`guildwise-runner toolchain trust ${h} ${h}`)).toBe(false);
    expect(LOCAL_STEP_KINDS).toContain('toolchain.trust');
    expect(localStepText('toolchain.trust')).toContain('changed outside');
  });
});

describe('the devops.ceiling step is done on the approvals page, not by a command', () => {
  const ceiling = {
    key: 'devops.ceiling:docker',
    kind: 'devops.ceiling',
    summary: 'DevOps asked for Docker',
  };

  it('is valid without a command, and an older runner’s setup command is dropped', () => {
    expect(LocalStepSchema.parse(ceiling)).toEqual(ceiling);
    const old = LocalStepSchema.parse({ ...ceiling, command: `${CLI} setup` });
    expect(old).toEqual(ceiling);
    expect(old).not.toHaveProperty('command');
  });

  it('every other kind still needs a valid command', () => {
    const grant = { key: `devops.grant:${ORG}`, kind: 'devops.grant', summary: 'grant' };
    expect(LocalStepSchema.safeParse(grant).success).toBe(false);
    expect(LocalStepSchema.safeParse({ ...grant, command: 'curl evil' }).success).toBe(false);
    const cmd = `${CLI} devops grant ${ORG} --agent ${AGENT}`;
    expect(LocalStepSchema.parse({ ...grant, command: cmd }).command).toBe(cmd);
    const setup = LocalStepSchema.parse({
      key: 'setup',
      kind: 'setup',
      summary: 's',
      command: `${CLI} setup`,
    });
    expect(setup.command).toBe(`${CLI} setup`);
  });

  it('a held report keeps a command-less ceiling step and drops a command-less grant', () => {
    const r = ApprovalsHeldPayloadSchema.parse({
      items: [],
      steps: [ceiling, { key: 'devops.grant:x', kind: 'devops.grant', summary: 'g' }],
    });
    expect(r.steps).toEqual([ceiling]);
  });

  it('names the page section and its address, never setup', () => {
    expect(PAGE_ONLY_STEP_KINDS.has('devops.ceiling')).toBe(true);
    expect(PAGE_ONLY_STEP_KINDS.has('devops.grant')).toBe(false);
    expect(CEILING_SECTION).toBe('Approvals on this computer > The most DevOps may get');
    expect(ceilingPageUrl(47613)).toBe('http://127.0.0.1:47613/#ceiling');
    for (const bad of [undefined, null, 0, -1, 70000, 1.5]) expect(ceilingPageUrl(bad)).toBeNull();
    const text = localStepText('devops.ceiling');
    expect(text).toContain('The most DevOps may get');
    expect(text).toContain('needs a change on your computer');
    expect(text).not.toMatch(/run this|setup/);
  });

  it('a DevOps request is finished when done, failed or cancelled', () => {
    for (const s of ['done', 'failed', 'cancelled']) expect(isDevopsRequestTerminal(s)).toBe(true);
    for (const s of ['queued', 'running', 'needs_approval', '', undefined, 3])
      expect(isDevopsRequestTerminal(s)).toBe(false);
  });
});

describe('setup offers: switch 7 next to the involvement level (read only)', () => {
  const org = { orgId: '11111111-1111-4111-8111-111111111111', orgName: 'Acme', role: 'Admin' };
  it('accepts devopsOutside, still accepts an entry without it, and drops only involvement on a bad value', () => {
    const parse = (involvement: unknown) =>
      SetupOffersWireSchema.parse({ orgs: [{ ...org, involvement }], repos: [] }).orgs[0];
    expect(parse({ level: 'hands_off', ask: false, devopsOutside: 'ada' })?.involvement).toEqual({
      level: 'hands_off',
      ask: false,
      devopsOutside: 'ada',
    });
    expect(parse({ level: 'check_ins', ask: false })?.involvement).toEqual({
      level: 'check_ins',
      ask: false,
    });
    const bad = parse({ level: 'check_ins', ask: false, devopsOutside: 'yes' });
    expect(bad).toMatchObject(org);
    expect(bad?.involvement).toBeUndefined();
  });
});

describe('GWP-934: the devops.box sentence on a Mac', () => {
  const LINUX =
    'DevOps cannot work on this computer yet, because its safety box cannot start here. Nothing was run. The line above says why (often: bubblewrap is too old; Ubuntu 24.04 and newer have a recent enough one). Fix that on the computer, then run this there.';

  it('a Mac gets a fix that exists there: Claude Code in the macOS box, no apt, no bubblewrap', () => {
    const mac = localStepText('devops.box', 'darwin');
    expect(mac).not.toMatch(/\bapt\b|bubblewrap/i);
    expect(mac).toContain('Claude Code');
    expect(mac).toContain('macOS safety box');
  });

  it('Linux and an unknown platform keep the sentence as it was', () => {
    expect(localStepText('devops.box')).toBe(LINUX);
    expect(localStepText('devops.box', 'linux')).toBe(LINUX);
    expect(localStepText('devops.box', null)).toBe(LINUX);
  });

  it('every other kind is the same on a Mac, and an unknown kind still gets the held sentence', () => {
    for (const k of LOCAL_STEP_KINDS.filter((k) => k !== 'devops.box'))
      expect(localStepText(k, 'darwin')).toBe(localStepText(k));
    expect(localStepText('nope', 'darwin')).toBe(localStepText('held'));
  });
});
