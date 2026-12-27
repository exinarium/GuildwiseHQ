import { describe, expect, it } from 'vitest';
import { boxEnv } from '../src/merge-check/box.ts';
import { envOutputNames, forbiddenBoxEnvNames, isForbiddenBoxEnvName } from './helpers/box-env-rule.ts';

describe('merge-check box environment rule', () => {
  it.each(['AOM_TEST_TMP', 'AOM_TEST_RUN_ID', 'PATH', 'HOME', 'CI', 'TMPDIR'])('accepts %s', (name) => {
    expect(isForbiddenBoxEnvName(name)).toBe(false);
  });

  it.each([
    'AOM_TOKEN',
    'AOM_TEST_TMP_OTHER',
    'AOM_TEST_RUN_ID_X',
    'AOM_TEST',
    'GH_TOKEN',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
  ])('refuses %s', (name) => {
    expect(isForbiddenBoxEnvName(name)).toBe(true);
  });

  it('matches the allowed names by their full names only', () => {
    expect(isForbiddenBoxEnvName('AOM_TEST_TM')).toBe(true);
    expect(isForbiddenBoxEnvName('AOM_TEST_TMPX')).toBe(true);
  });

  it('lists exactly the refused names, in order', () => {
    expect(
      forbiddenBoxEnvNames([
        'PATH',
        'AOM_TOKEN',
        'AOM_TEST_TMP',
        'GH_TOKEN',
        'AOM_TEST_RUN_ID',
        'SSH_AUTH_SOCK',
        'HOME',
      ]),
    ).toEqual(['AOM_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK']);
    expect(forbiddenBoxEnvNames([])).toEqual([]);
  });

  it('reads the names from env output, splitting at the first =', () => {
    const out = 'PATH=/bin\nAOM_TEST_TMP=/tmp/test-root\nX=a=b\nmulti=line1\nAOM_TOKEN=x\n';
    expect(envOutputNames(out)).toEqual(['PATH', 'AOM_TEST_TMP', 'X', 'multi', 'AOM_TOKEN']);
    expect(forbiddenBoxEnvNames(envOutputNames(out))).toEqual(['AOM_TOKEN']);
  });

  it('checks the continuation lines of a multi-line value too', () => {
    const out = 'PATH=/bin\nNOTE=first line\nGH_TOKEN\nAOM_TEST_TMP=/tmp/test-root\n';
    expect(envOutputNames(out)).toEqual(['PATH', 'NOTE', 'GH_TOKEN', 'AOM_TEST_TMP']);
    expect(forbiddenBoxEnvNames(envOutputNames(out))).toEqual(['GH_TOKEN']);
  });

  it('a value that names an allowed variable does not make a forbidden name pass', () => {
    expect(forbiddenBoxEnvNames(envOutputNames('AOM_TOKEN=AOM_TEST_TMP\n'))).toEqual(['AOM_TOKEN']);
  });

  it('empty output yields no names', () => {
    expect(envOutputNames('')).toEqual([]);
    expect(envOutputNames('\n\n')).toEqual([]);
  });

  it('the variables the box sets itself pass the rule', () => {
    const env = boxEnv({ pathDirs: [], cacheEnv: {}, offline: {}, host: {}, runId: 'c0abc' });
    const out = `${Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`;
    const names = envOutputNames(out);
    expect(names).toEqual(expect.arrayContaining(['PATH', 'AOM_TEST_TMP', 'AOM_TEST_RUN_ID']));
    expect(forbiddenBoxEnvNames(names)).toEqual([]);
  });
});
