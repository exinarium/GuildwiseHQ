import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPlanFacts } from '../src/adapters/claude-accounts.ts';
import { chatgptPlanOfJwt, codexPlanFacts, GEMINI_DEF } from '../src/adapters/login-accounts.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'plan-facts-'));
const jwt = (body: unknown) => `x.${Buffer.from(JSON.stringify(body)).toString('base64url')}.sig`;

describe('Claude plan facts', () => {
  it('keeps only the plan type and tier from the credentials file', () => {
    const d = dir();
    const cred = join(d, '.credentials.json');
    writeFileSync(
      cred,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-SECRET',
          refreshToken: 'sk-ant-ort01-SECRET',
          expiresAt: 1,
          subscriptionType: 'max',
          rateLimitTier: 'default_claude_max_20x',
        },
      }),
    );
    const facts = readPlanFacts(cred, d);
    expect(facts).toEqual({ type: 'max', tier: 'default_claude_max_20x' });
    expect(JSON.stringify(facts)).not.toContain('sk-ant');
  });

  it('falls back to the profile organization type, and gives none when nothing says the plan', () => {
    const d = dir();
    const cred = join(d, '.credentials.json');
    writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-SECRET' } }));
    expect(readPlanFacts(cred, d)).toBeUndefined();
    writeFileSync(
      join(d, '.claude.json'),
      JSON.stringify({ oauthAccount: { organizationType: 'claude_team' } }),
    );
    expect(readPlanFacts(cred, d)).toEqual({ type: 'claude_team' });
    expect(readPlanFacts(join(d, 'missing.json'), undefined)).toBeUndefined();
  });

  it('ignores a plan field that is not a short word', () => {
    const d = dir();
    const cred = join(d, '.credentials.json');
    writeFileSync(
      cred,
      JSON.stringify({ claudeAiOauth: { subscriptionType: 'a'.repeat(80), rateLimitTier: '{"x":1}' } }),
    );
    expect(readPlanFacts(cred, undefined)).toBeUndefined();
  });
});

describe('Codex plan facts', () => {
  it('reads the plan claim of the id token', () => {
    const d = dir();
    const token = jwt({ email: 'a@x.io', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } });
    writeFileSync(
      join(d, 'auth.json'),
      JSON.stringify({ tokens: { id_token: token, access_token: 'secret' } }),
    );
    expect(codexPlanFacts(d)).toEqual({ type: 'plus' });
    expect(JSON.stringify(codexPlanFacts(d))).not.toContain('secret');
  });
  it('gives none for a malformed token and no claim', () => {
    expect(chatgptPlanOfJwt('not-a-token')).toBeUndefined();
    expect(chatgptPlanOfJwt(jwt({ email: 'a@x.io' }))).toBeUndefined();
    const d = dir();
    writeFileSync(join(d, 'auth.json'), JSON.stringify({ tokens: { id_token: 'garbage' } }));
    expect(codexPlanFacts(d)).toBeUndefined();
    expect(codexPlanFacts(join(d, 'none'))).toBeUndefined();
  });
  it('knows an API key login', () => {
    const d = dir();
    writeFileSync(join(d, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-proj-SECRET' }));
    expect(codexPlanFacts(d)).toEqual({ apiKey: true });
  });
});

describe('Gemini plan facts', () => {
  it('reports none', () => {
    const d = dir();
    mkdirSync(join(d, '.gemini'));
    expect(GEMINI_DEF.planFactsOf).toBeUndefined();
  });
});
