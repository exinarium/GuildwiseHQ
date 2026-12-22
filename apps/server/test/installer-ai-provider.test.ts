import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The installer's choice of AI: Claude by default (no keyboard, no GUILDWISE_AI: no menu, the flow as before); another
 * provider or a local model server registers a gateway through the runner (key on stdin only) and asks for the workstation
 * switch with --request-override.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const TOKEN = 'gw-installer-secret-0123456789';

/** `runner` stubbed: argv logged, stdin kept apart, a model list for --list-models, help text with --request-override. */
const stubRunner = [
  'runner() {',
  '  echo "runner $*" >> "$STUB_LOG"',
  '  case "$*" in',
  '    *--help*) echo "  --request-override  ask the server"; return 0 ;;',
  '    *--list-models*) cat > "$STUB_HOME/.list-stdin"; printf "qwen3-coder\\nllama-3\\n"; return 0 ;;',
  '    *"backend set"*) cat > "$STUB_HOME/.set-stdin"; return 0 ;;',
  '  esac',
  '}',
].join('\n');

const result = 'if choose_ai_provider; then echo CHOSEN=other; else echo CHOSEN=claude; fi';

describe('choose_ai_provider', () => {
  it('with no keyboard and no GUILDWISE_AI: Claude, no menu, no runner call', () => {
    setup = shHome();
    const r = runSh(setup, `${stubRunner}\ninteractive() { return 1; }\n${result}`);
    expect(r.stdout).toContain('CHOSEN=claude');
    expect(r.stdout).not.toContain('Which AI should your agents use');
    expect(r.log).not.toContain('backend');
  });

  it('GUILDWISE_AI=api-key keeps its meaning (the Claude path)', () => {
    setup = shHome();
    const r = runSh(setup, `${stubRunner}\ninteractive() { return 0; }\n${result}`, {
      env: { GUILDWISE_AI: 'api-key' },
    });
    expect(r.stdout).toContain('CHOSEN=claude');
    expect(r.log).not.toContain('backend set');
  });

  it('unattended GUILDWISE_AI=gateway registers the gateway with the token on stdin only', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${stubRunner}\ninteractive() { return 1; }\n${result}\ncat "$STUB_HOME/.set-stdin"; echo`,
      {
        env: {
          GUILDWISE_AI: 'gateway',
          GUILDWISE_GATEWAY_URL: 'http://localhost:8080',
          GUILDWISE_GATEWAY_MODEL: 'qwen3-coder',
          GUILDWISE_GATEWAY_TOKEN: TOKEN,
        },
      },
    );
    expect(r.stdout).toContain('CHOSEN=other');
    expect(r.log).toContain(
      'runner backend set gateway --base-url http://localhost:8080 --model qwen3-coder --token-stdin --request-override',
    );
    // the token went to stdin, never to argv or the progress lines
    expect(r.log).not.toContain(TOKEN);
    expect(r.stdout.split('\n').filter((l) => l.includes(TOKEN))).toEqual([TOKEN]);
    expect(r.stdout).toContain('Agents will run on http://localhost:8080 / qwen3-coder');
  });

  it('choice 3 (local model server) with no key: the offered model, --request-override, empty stdin', () => {
    setup = shHome();
    const answers = [
      'interactive() { return 0; }',
      // ask_text runs in $(...): the next answer is kept in a file
      'printf "3\\nhttp://localhost:8080\\n" > "$STUB_HOME/.answers"',
      'ask_text() { head -n 1 "$STUB_HOME/.answers"| tr -d "\\n"; sed -i 1d "$STUB_HOME/.answers"; }',
      'ask_secret() { printf ""; }',
    ].join('\n');
    const r = runSh(setup, `${stubRunner}\n${answers}\n${result}\nwc -c < "$STUB_HOME/.set-stdin"`);
    expect(r.stdout).toContain('Which AI should your agents use');
    expect(r.stdout).toContain('CHOSEN=other');
    expect(r.log).toContain('--list-models');
    expect(r.log).toContain(
      'runner backend set gateway --base-url http://localhost:8080 --model qwen3-coder --token-stdin --request-override',
    );
    expect(r.stdout.trim().split('\n').pop()?.trim()).toBe('0');
  });

  it('choice 1 goes on with Claude', () => {
    setup = shHome();
    const r = runSh(setup, `${stubRunner}\ninteractive() { return 0; }\nask_text() { printf 1; }\n${result}`);
    expect(r.stdout).toContain('CHOSEN=claude');
    expect(r.log).not.toContain('backend set');
  });

  it('an older runner without `backend set`: a warning, Claude skipped, install goes on', () => {
    setup = shHome();
    const r = runSh(setup, `runner() { echo "runner $*" >> "$STUB_LOG"; return 1; }\n${result}`, {
      env: { GUILDWISE_AI: 'gateway', GUILDWISE_GATEWAY_URL: 'http://h:8080', GUILDWISE_GATEWAY_MODEL: 'm' },
    });
    expect(r.stdout).toContain('CHOSEN=other');
    expect(r.stdout).toContain('too old for this choice');
  });
});

describe('validate_flags with GUILDWISE_AI=gateway', () => {
  it('needs the URL and the model', () => {
    setup = shHome();
    const r = runSh(setup, 'validate_flags; echo VALID', { env: { GUILDWISE_AI: 'gateway' } });
    expect(r.stdout + r.stderr).toContain('GUILDWISE_GATEWAY_URL');
    expect(r.stdout).not.toContain('VALID');
  });

  it('passes with both', () => {
    setup = shHome();
    const r = runSh(setup, 'validate_flags; echo VALID', {
      env: { GUILDWISE_AI: 'gateway', GUILDWISE_GATEWAY_URL: 'http://h:8080', GUILDWISE_GATEWAY_MODEL: 'm' },
    });
    expect(r.stdout).toContain('VALID');
  });
});
