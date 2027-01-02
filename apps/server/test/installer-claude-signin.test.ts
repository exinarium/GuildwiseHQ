import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * card 17 (T17): with a dedicated runner user, `claude_signed_in` checks THAT user's sign-in (its
 * `~/.claude/.credentials.json`, existence only, or the key names in its config.json), as that user (`as_runner`); the
 * installing account's own credentials and environment keys do not count. The account's own mode is unchanged.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

/** `as_runner` stubbed: logged, then run with the runner's home as HOME (as the real one does through sudo/runuser). */
const dedicated = (runnerHome: string) =>
  [
    'as_runner() { echo "as_runner $*" >> "$STUB_LOG"; env HOME="${RUNNER_HOME}" "$@"; }',
    'runner() { echo "runner $*" >> "$STUB_LOG"; }',
    'interactive() { return 1; }',
    `RUNNER_MODE=dedicated; RUNNER_AS=guildwise-runner; RUNNER_NAME=guildwise-runner; RUNNER_HOME=${runnerHome}`,
    `DATA_DIR=${runnerHome}/.aom-runner`,
  ].join('\n');

const answer = 'if claude_signed_in; then echo SIGNED=0; else echo SIGNED=1; fi';

function homes() {
  setup = shHome();
  const runnerHome = join(setup.home, 'runner-home');
  mkdirSync(join(runnerHome, '.aom-runner'), { recursive: true });
  return { runnerHome };
}
const installerCreds = () => {
  mkdirSync(join(setup.home, '.claude'), { recursive: true });
  writeFileSync(join(setup.home, '.claude', '.credentials.json'), '{"x":1}');
};
const runnerCreds = (runnerHome: string) => {
  mkdirSync(join(runnerHome, '.claude'), { recursive: true });
  writeFileSync(join(runnerHome, '.claude', '.credentials.json'), '{"x":1}');
};
const runnerApiKey = (runnerHome: string) =>
  writeFileSync(
    join(runnerHome, '.aom-runner', 'config.json'),
    JSON.stringify({ runtimes: { 'claude-code': { authMode: 'api_key', apiKey: 'sk-test' } } }),
  );

describe('claude_signed_in with a dedicated runner user', () => {
  it("the installing account's credentials do not count (1)", () => {
    const { runnerHome } = homes();
    installerCreds();
    const r = runSh(setup, `${dedicated(runnerHome)}\n${answer}`);
    expect(r.stdout).toContain('SIGNED=1');
    // checked as the runner user
    expect(r.log).toContain(`as_runner test -s ${runnerHome}/.claude/.credentials.json`);
  });

  it("the runner user's credentials file counts (0)", () => {
    const { runnerHome } = homes();
    runnerCreds(runnerHome);
    expect(runSh(setup, `${dedicated(runnerHome)}\n${answer}`).stdout).toContain('SIGNED=0');
  });

  it("an API key in the runner user's config.json counts (0)", () => {
    const { runnerHome } = homes();
    runnerApiKey(runnerHome);
    const r = runSh(setup, `${dedicated(runnerHome)}\n${answer}`);
    expect(r.stdout).toContain('SIGNED=0');
    expect(r.log).toContain('as_runner sh -c');
  });

  it("the installer's environment key does not count (1)", () => {
    const { runnerHome } = homes();
    const r = runSh(setup, `${dedicated(runnerHome)}\n${answer}`, {
      env: { ANTHROPIC_API_KEY: 'sk-installer', CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
    });
    expect(r.stdout).toContain('SIGNED=1');
  });

  it('sign_in_runner_user sees the API key and does not ask again', () => {
    const { runnerHome } = homes();
    runnerApiKey(runnerHome);
    const r = runSh(setup, `${dedicated(runnerHome)}\nsign_in_runner_user`);
    expect(r.stdout + r.stderr).toContain('Claude is already signed in for guildwise-runner');
  });
});

describe('sign_in_runner_user on a Mac (the runner signs in on the terminal itself)', () => {
  it('starts the runner connect once and never the hand-made token paste, with no failure before it', () => {
    const { runnerHome } = homes();
    const mac = [
      dedicated(runnerHome),
      'uname() { echo Darwin; }',
      'interactive() { return 0; }',
      'detect_ai_signins() { :; }',
      'choose_ai_provider() { return 1; }',
      'connect_supported() { return 0; }',
    ].join('\n');
    const r = runSh(setup, `${mac}\nsign_in_runner_user`, { os: 'macos' });
    const all = `${r.stdout}${r.stderr}`;
    // the connect runs on the terminal (`</dev/tty`); with no terminal in the test the shell refuses the redirect, and
    // the only line is the connect branch's own "later" step
    const connects = r.log.split('\n').filter((l) => l.startsWith('runner connect ai --terminal')).length;
    expect(connects <= 1).toBe(true);
    expect(connects === 1 || all.includes('guildwise-runner connect ai --terminal')).toBe(true);
    expect(r.log).not.toContain('setup-token');
    expect(all).not.toContain('Paste the token Claude showed');
    expect(all).not.toContain('claude setup-token');
    expect(all).not.toMatch(/Could not save the token|without a token/);
  });
});

describe("claude_signed_in in the account's own mode (unchanged)", () => {
  const current = 'RUNNER_AS=""; RUNNER_HOME="${HOME}"';
  it('own credentials, an environment key or nothing', () => {
    setup = shHome();
    expect(runSh(setup, `${current}\n${answer}`).stdout).toContain('SIGNED=1');
    expect(runSh(setup, `${current}\n${answer}`, { env: { ANTHROPIC_API_KEY: 'k' } }).stdout).toContain(
      'SIGNED=0',
    );
    installerCreds();
    expect(runSh(setup, `${current}\n${answer}`).stdout).toContain('SIGNED=0');
  });
});
