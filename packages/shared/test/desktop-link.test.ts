import { describe, expect, it } from 'vitest';
import {
  AppPairRequestSchema,
  buildDesktopOpenUrl,
  desktopLinkServer,
  LinkPairRequestSchema,
  PairRequestSchema,
  PairResultSchema,
  parseDesktopOpenUrl,
  RunnerPairRequestSchema,
} from '../src/index.ts';

const token = `gwpl_${'a1_-'.repeat(11)}`;

describe('the desktop app link', () => {
  it('round-trips server and token', () => {
    const url = buildDesktopOpenUrl({ server: 'https://guildwise.example', token });
    expect(url.startsWith('guildwise://connect?')).toBe(true);
    expect(parseDesktopOpenUrl(url)).toEqual({ server: 'https://guildwise.example', token });
    expect(parseDesktopOpenUrl(`guildwise:connect?server=https%3A%2F%2Fa.example&token=${token}`)).toEqual({
      server: 'https://a.example',
      token,
    });
  });

  it('refuses anything else', () => {
    const ok = (server: string, t = token, head = 'guildwise://connect') =>
      parseDesktopOpenUrl(`${head}?${new URLSearchParams({ server, token: t })}`);
    expect(ok('http://evil.example')).toBeNull();
    expect(ok('https://a.example/path')).toBeNull();
    expect(ok('https://user:pw@a.example')).toBeNull();
    expect(ok('https://a.example?x=1')).toBeNull();
    expect(ok('javascript:alert(1)')).toBeNull();
    expect(ok('https://a.example', 'gwpl_short')).toBeNull();
    expect(ok('https://a.example', `aomr_${'a'.repeat(43)}`)).toBeNull();
    expect(ok('https://a.example', token, 'guildwise://other')).toBeNull();
    expect(ok('https://a.example', token, 'guildwise://connect/more')).toBeNull();
    expect(ok('https://a.example', token, 'https://connect')).toBeNull();
    expect(parseDesktopOpenUrl('not a url')).toBeNull();
    expect(ok('http://localhost:5173')).toEqual({ server: 'http://localhost:5173', token });
    expect(desktopLinkServer('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
  });

  it('pair requests take a code or a link token; results may say why they failed', () => {
    const A = AppPairRequestSchema;
    expect(A.safeParse({ server: 'https://a.example', linkToken: token }).success).toBe(true);
    expect(A.safeParse({ server: 'https://a.example', linkToken: 'nope' }).success).toBe(false);
    expect(A.safeParse({ server: 'https://a.example', code: 'ABCD-EFGH' }).success).toBe(true);
    expect(LinkPairRequestSchema.safeParse({ server: 'https://a.example', linkToken: token }).success).toBe(
      true,
    );
    // the code request is unchanged: it still needs the code
    expect(PairRequestSchema.safeParse({ server: 'https://a.example', linkToken: token }).success).toBe(
      false,
    );
    const base = { name: 'n', platform: 'linux', hostname: 'h', runnerVersion: '1' };
    expect(RunnerPairRequestSchema.safeParse({ ...base, linkToken: token }).success).toBe(true);
    expect(RunnerPairRequestSchema.safeParse({ ...base, code: 'X' }).success).toBe(true);
    expect(
      PairResultSchema.parse({ ok: false, detail: 'x', error: 'pairing_link_refused', reason: 'used' })
        .reason,
    ).toBe('used');
    expect(PairResultSchema.parse({ ok: true, detail: 'x' }).error).toBeUndefined();
  });
});
