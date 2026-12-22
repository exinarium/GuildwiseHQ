import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RELAY_BODY_HARD_MAX_BYTES, STORAGE_MAX_FILE_BYTES } from '@aom/shared';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');
const caddyfile = read('deploy/Caddyfile');
const compose = read('docker-compose.prod.yml');
const code = caddyfile
  .split('\n')
  .filter((l) => !l.trim().startsWith('#'))
  .join('\n');

/** The text between the `{` that opens at `open` and its matching `}`. */
function block(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error('unbalanced block');
}
const blockAfter = (src: string, header: string): string => {
  const at = src.indexOf(header);
  if (at < 0) throw new Error(`missing ${header}`);
  return block(src, at + header.length - 1);
};

const SECRET_HEADERS = [
  'X-Form-Link',
  'X-Upload-Token',
  'X-File-Name',
  'X-Guildwise-Signature',
  'X-Hub-Signature-256',
  'X-Signature',
  'X-Goog-Channel-Token',
  'Idempotency-Key',
  'X-Guildwise-Delivery',
  'Cookie',
  'Authorization',
  'Proxy-Authorization',
];

function uriRule(): (u: string) => string {
  const m = code.match(/request>uri regexp "([^"]+)" "([^"]+)"/);
  if (!m) throw new Error('no uri regexp');
  const re = new RegExp(m[1]!.replace(/^\(\?i\)/, ''), 'gi');
  const repl = m[2]!.replace(/\$\{(\d)\}/g, '$$$1');
  // every capture group of the pattern, so a new alternative is never dropped silently
  const groupCount = new RegExp(`${re.source}|`).exec('')!.length - 1;
  return (u) =>
    u.replace(re, (...a: unknown[]) => {
      // RE2 expands unmatched groups to '', JS passes undefined
      const groups = a.slice(1, 1 + groupCount).map((g) => (typeof g === 'string' ? g : ''));
      return repl
        .replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? '')
        .replace(/\[redacted\]$/, '[redacted]');
    });
}

describe('deploy/Caddyfile log filter', () => {
  it('has exactly one log block, the default logger in the global block', () => {
    expect((code.match(/^\s*log\b/gm) ?? []).length).toBe(1);
    expect(code.trimStart().startsWith('{')).toBe(true);
    expect(code.indexOf('log default')).toBeGreaterThan(-1);
    expect(code.indexOf('log default')).toBeLessThan(code.indexOf('{$AOM_DOMAIN'));
  });

  it('deletes every secret header and Set-Cookie', () => {
    for (const h of SECRET_HEADERS) expect(code).toContain(`request>headers>${h} delete`);
    expect(code).toContain('resp_headers>Set-Cookie delete');
  });

  it('keeps braces and backslashes out of the pattern', () => {
    const m = code.match(/request>uri regexp "([^"]+)"/)!;
    expect(m[1]).not.toMatch(/[\\]|\{\d/);
  });

  it('redacts the secret part of public addresses', () => {
    const f = uriRule();
    const cases: Array<[string, string]> = [
      ['/relay/in/rly_FAKE?hub.verify_token=FAKEV', '/relay/in/[redacted]'],
      ['/hooks/in/FAKE-HOOK', '/hooks/in/[redacted]'],
      ['/RELAY/IN/FAKE', '/RELAY/IN/[redacted]'],
      ['/f/FAKE', '/f/[redacted]'],
      ['/api/public/forms/FAKE/submissions/s/parts/1', '/api/public/forms/[redacted]/submissions/s/parts/1'],
      ['/invite/FAKE', '/invite/[redacted]'],
      ['/api/invitations/FAKE/accept', '/api/invitations/[redacted]/accept'],
      ['/x?code=FAKE&x=1', '/x?code=[redacted]&x=1'],
      // R13: reset and verification links
      ['/api/auth/password-reset/FAKE', '/api/auth/password-reset/[redacted]'],
      ['/reset-password/FAKE?x=1', '/reset-password/[redacted]?x=1'],
      ['/verify-email/FAKE', '/verify-email/[redacted]'],
      ['/api/signup/verify-email/FAKE', '/api/signup/verify-email/[redacted]'],
    ];
    for (const [input, out] of cases) expect(f(input)).toBe(out);
    expect(f('/api/m/desk/FAKE/apply')).not.toContain('FAKE');
    expect(f('/login?next=%2Fm%2Fdesk%2FFAKE')).not.toContain('FAKE');
    for (const u of ['/api/health', '/api/ws', '/assets/x.js']) expect(f(u)).toBe(u);
  });

  it('removes every value the app redactUrl removes', async () => {
    const { redactUrl } = await import('../src/app.ts');
    const f = uriRule();
    const samples = [
      '/relay/in/rly_FAKE?hub.verify_token=FAKEV',
      '/hooks/in/FAKE-HOOK',
      '/f/FAKE',
      '/api/public/forms/FAKE',
      '/api/public/forms/FAKE/submissions/s/parts/1',
      '/api/m/desk/FAKE/apply',
      '/m/desk/FAKE',
      '/login?next=%2Fm%2Fdesk%2FFAKE',
      '/invite/FAKE',
      '/api/invitations/FAKE/accept',
      '/x?token=FAKE',
      '/x?a=1&pairing_code=FAKE',
      '/api/auth/password-reset/FAKE',
      '/reset-password/FAKE',
      '/verify-email/FAKE',
      '/x?sig=FAKE',
      '/x?a=1&exp=FAKE',
      '/install/FAKEINSTALLTOKEN1/install.sh',
      '/x?pairing-code=FAKE',
      '/x?%73ig=FAKE',
      '/x?next=%2Fy%3Fexp%3DFAKE',
    ];
    for (const s of samples) {
      expect(redactUrl(s)).not.toContain('FAKE');
      expect(f(s)).not.toContain('FAKE');
    }
  });

  it('lists every capture group of the pattern in the replacement', () => {
    const m = code.match(/request>uri regexp "([^"]+)" "([^"]+)"/)!;
    const groups = new RegExp(`${m[1]!.replace(/^\(\?i\)/, '')}|`).exec('')!.length - 1;
    const refs = [...m[2]!.matchAll(/\$\{(\d)\}/g)].map((r) => Number(r[1]));
    expect(refs).toEqual(Array.from({ length: groups }, (_, i) => i + 1));
  });

  // [input, expected] for a journey hook called with its secret in the path
  const HOOK_SECRET_CASES: Array<[string, string]> = [
    ['/api/hooks/abc123/FAKESECRET', '/api/hooks/abc123/[redacted]'],
    ['/api/hooks/abc123/FAKESECRET?x=1', '/api/hooks/abc123/[redacted]?x=1'],
    ['/api/hooks/abc123/FAKESECRET/', '/api/hooks/abc123/[redacted]/'],
    ['/api/hooks/abc123/FAKESECRET#frag', '/api/hooks/abc123/[redacted]#frag'],
    ['/api/hooks/abc123/FAKE%2BSECRET%3D%3D', '/api/hooks/abc123/[redacted]'],
    ['/api/hooks/abc123/FAKE-SE_CR.ET~1', '/api/hooks/abc123/[redacted]'],
    ['/api/hooks/abc123/FAKE+SECRET=!$', '/api/hooks/abc123/[redacted]'],
    ['/API/Hooks/abc123/FAKESECRET', '/API/Hooks/abc123/[redacted]'],
    ['/api/hooks/abc123/FAKESECRET?token=FAKET&x=1', '/api/hooks/abc123/[redacted]?token=[redacted]&x=1'],
  ];

  it('redacts the hook secret path segment the same way in the app and the proxy', async () => {
    const { redactUrl } = await import('../src/app.ts');
    const f = uriRule();
    for (const [input, out] of HOOK_SECRET_CASES) {
      expect(redactUrl(input)).toBe(out);
      expect(f(input)).toBe(out);
      expect(out).not.toContain('FAKE');
      expect(out).toContain('/abc123/');
    }
  });

  it('leaves a hook without a secret segment and other routes unchanged in both', async () => {
    const { redactUrl } = await import('../src/app.ts');
    const f = uriRule();
    for (const u of [
      '/api/hooks/abc123',
      '/api/hooks/abc123?x=1',
      '/api/hooks',
      '/api/hooks/',
      '/api/health',
      '/api/journeys/abc123/runs',
    ]) {
      expect(redactUrl(u)).toBe(u);
      expect(f(u)).toBe(u);
    }
  });

  // [input, expected]: redactUrl and the Caddy rule must both give exactly `expected`
  const PARITY_CASES: Array<[string, string]> = [
    ['/m/desk/FAKE', '/m/desk/[redacted]'],
    ['/api/m/desk/FAKE/apply', '/api/m/desk/[redacted]/apply'],
    ['/login?next=%2Fm%2Fdesk%2FFAKE&a=b', '/login?next=%2Fm%2Fdesk%2F[redacted]&a=b'],
    ['/invite/FAKE', '/invite/[redacted]'],
    ['/api/invitations/FAKE/accept', '/api/invitations/[redacted]/accept'],
    ['/pair?pairing_code=FAKE&x=1', '/pair?pairing_code=[redacted]&x=1'],
    ['/pair?code=FAKE', '/pair?code=[redacted]'],
    ['/api/hooks/abc123/FAKESECRET?x=1', '/api/hooks/abc123/[redacted]?x=1'],
    ['/hooks/in/FAKE?x=1', '/hooks/in/[redacted]'],
    ['/relay/in/FAKE#FAKEFRAG', '/relay/in/[redacted]'],
    [
      '/api/render/out.mp4?attempt=2&exp=FAKEEXP&sig=FAKESIG',
      '/api/render/out.mp4?attempt=2&exp=[redacted]&sig=[redacted]',
    ],
    ['/x?EXP=FAKEEXP&Sig=FAKESIG', '/x?EXP=[redacted]&Sig=[redacted]'],
    ['/reset-password/FAKE?x=1', '/reset-password/[redacted]?x=1'],
    ['/verify-email/FAKE', '/verify-email/[redacted]'],
    ['/api/auth/password-reset/FAKE', '/api/auth/password-reset/[redacted]'],
    ['/install/FAKEINSTALLTOKEN1/install.sh', '/install/[redacted]/install.sh'],
    ['/INSTALL/FAKEINSTALLTOKEN1/progress', '/INSTALL/[redacted]/progress'],
    ['/install/appFAKEINSTALLTOK/x', '/install/[redacted]/x'],
    ['/install/apFAKEINSTALLTOKN/x', '/install/[redacted]/x'],
    ['/install/aFAKEINSTALLTOKEN/x', '/install/[redacted]/x'],
    ['/install/FAKEINSTALLTOKEN1?token=FAKE2', '/install/[redacted]?token=[redacted]'],
    ['/install/app', '/install/[redacted]'],
    // sig= and exp= with percent-encoded keys, values and separators
    ['/x?%73ig=FAKESIG&%65xp=FAKEEXP', '/x?%73ig=[redacted]&%65xp=[redacted]'],
    ['/x?s%69g=FAKESIG&e%78p=FAKEEXP', '/x?s%69g=[redacted]&e%78p=[redacted]'],
    ['/x?si%67=FAKESIG&ex%70=FAKEEXP', '/x?si%67=[redacted]&ex%70=[redacted]'],
    ['/x?%53%49%47=FAKESIG&%45%58%50=FAKEEXP', '/x?%53%49%47=[redacted]&%45%58%50=[redacted]'],
    ['/x?sig=FAKE%2BSIG%3D%3D&exp=FAKE%31', '/x?sig=[redacted]&exp=[redacted]'],
    ['/x?sig%3DFAKESIG', '/x?sig%3D[redacted]'],
    ['/login?next=%2Fr%3Fsig%3DFAKESIG', '/login?next=%2Fr%3Fsig%3D[redacted]'],
    [
      '/login?next=%2Fapi%2Frender%2Fo.mp4%3Fattempt%3D1%26exp%3DFAKEEXP%26sig%3DFAKESIG&a=b',
      '/login?next=%2Fapi%2Frender%2Fo.mp4%3Fattempt%3D1%26exp%3D[redacted]&a=b',
    ],
    [
      '/login?next=%252Fr%253Fsig%253DFAKESIG%2526x%253D1&a=b',
      '/login?next=%252Fr%253Fsig%253D[redacted]&a=b',
    ],
    ['/x?next=%2Fr%3F%2573ig%3DFAKESIG', '/x?next=%2Fr%3F%2573ig%3D[redacted]'],
    ['/login?next=%2Fpair%3Fcode%3DFAKE', '/login?next=%2Fpair%3Fcode%3D[redacted]'],
    ['/x?sig=A%26token%3DFAKE', '/x?sig=[redacted]'],
    ['/x?token=FAKE%26sig%3DFAKE', '/x?token=[redacted]'],
    ['/api/hooks/abc/FAKE%26sig%3DFAKE2', '/api/hooks/abc/[redacted]'],
    // /install/app/<file>: the file name stays, secret query values go
    ['/install/app/linux.sh?sig=FAKESIG&exp=FAKEEXP', '/install/app/linux.sh?sig=[redacted]&exp=[redacted]'],
    [
      '/install/app/Guildwise-Setup-2.0.0.exe?token=FAKE&v=2',
      '/install/app/Guildwise-Setup-2.0.0.exe?token=[redacted]&v=2',
    ],
    ['/install/app/x.dmg?%73ig=FAKESIG', '/install/app/x.dmg?%73ig=[redacted]'],
    // unchanged in both
    ['/install/app/linux.sh', '/install/app/linux.sh'],
    ['/install/app/x?y=1', '/install/app/x?y=1'],
    ['/install/APP/x', '/install/APP/x'],
    ['/assets/x.js?v=1&lang=en', '/assets/x.js?v=1&lang=en'],
    ['/projects?page=2&sort=name', '/projects?page=2&sort=name'],
    ['/x?expires=1&signal=2', '/x?expires=1&signal=2'],
    ['/install/app/Guildwise-2.0.0.AppImage', '/install/app/Guildwise-2.0.0.AppImage'],
    ['/install/app/x%20y.deb', '/install/app/x%20y.deb'],
    ['/x?%65xpires=1&%73ignal=2', '/x?%65xpires=1&%73ignal=2'],
    ['/x?a=%26design%3D1', '/x?a=%26design%3D1'],
    ['/x?q=%3Fexpo%3D1', '/x?q=%3Fexpo%3D1'],
    ['/x?q=100%25', '/x?q=100%25'],
    ['/x?q=%2', '/x?q=%2'],
  ];

  it('gives exactly the redactUrl result for every case in the shared list', async () => {
    const { redactUrl } = await import('../src/app.ts');
    const f = uriRule();
    for (const [input, out] of PARITY_CASES) {
      expect(out).not.toContain('FAKE');
      expect(redactUrl(input), input).toBe(out);
      expect(f(input), input).toBe(out);
    }
  });

  // [input, Caddy result, redactUrl result]: RE2 has no lookahead, so the proxy redacts more here
  const OVER_REDACTED: Array<[string, string, string]> = [
    ['/install/app?x=1', '/install/[redacted]', '/install/[redacted]?x=1'],
    ['/install/ap/x', '/install/[redacted]', '/install/[redacted]/x'],
    ['/install/a?token=FAKE', '/install/[redacted]', '/install/[redacted]?token=[redacted]'],
    [
      '/api/auth/password-reset/request',
      '/api/auth/password-reset/[redacted]',
      '/api/auth/password-reset/request',
    ],
    [
      '/api/auth/password-reset/confirm',
      '/api/auth/password-reset/[redacted]',
      '/api/auth/password-reset/confirm',
    ],
  ];

  it('redacts more than redactUrl only in the documented places', async () => {
    const { redactUrl } = await import('../src/app.ts');
    const f = uriRule();
    for (const [input, proxy, app] of OVER_REDACTED) {
      expect(f(input), input).toBe(proxy);
      expect(redactUrl(input), input).toBe(app);
      expect(proxy).not.toContain('FAKE');
    }
  });

  it('documents the same uri rule in the self-hosting access log example', () => {
    const line = (src: string): string => src.match(/^\s*(request>uri regexp .*)$/m)![1]!.trim();
    expect(line(read('docs/SELF-HOSTING.md'))).toBe(line(code));
  });
});

describe('deploy/Caddyfile body limits', () => {
  const partRe = '^/api/public/forms/[^/]+/submissions/[^/]+/parts/[0-9]+$';
  const forms = blockAfter(code, 'handle /api/public/forms/* {');

  it('limits the form file part by the storage variable and the rest to 4 MiB', () => {
    expect(forms).toContain(`@formPart path_regexp ${partRe}`);
    expect(forms).toContain(`@formJson not path_regexp ${partRe}`);
    expect(blockAfter(forms, 'request_body @formPart {')).toContain(
      'max_size {$AOM_STORAGE_MAX_FILE_BYTES:26214400}',
    );
    expect(blockAfter(forms, 'request_body @formJson {')).toContain('max_size 4MiB');
  });

  it('limits hooks by the hook variable and relay to 4 MiB', () => {
    expect(blockAfter(code, 'handle /hooks/in/* {')).toContain(
      'max_size {$AOM_JOURNEY_HOOK_MAX_BYTES:65536}',
    );
    expect(blockAfter(code, 'handle /relay/in/* {')).toContain('max_size 4MiB');
  });

  it('never undercuts the app defaults', () => {
    expect(STORAGE_MAX_FILE_BYTES).toBe(26214400);
    expect(4 * 1024 * 1024).toBe(RELAY_BODY_HARD_MAX_BYTES);
    expect(read('apps/server/src/journeys/hooks/route.ts')).toContain(
      "envInt('AOM_JOURNEY_HOOK_MAX_BYTES', 65_536)",
    );
    expect(4 * 1024 * 1024).toBeGreaterThanOrEqual(1_048_576);
  });

  it('keeps streaming and the existing site behaviour', () => {
    expect(code).not.toMatch(/request_buffers|response_buffers/);
    expect(code).not.toMatch(/header_up[^\n]*(Content-Length|Transfer-Encoding)/i);
    expect(code).toContain('{$AOM_DOMAIN:localhost} {');
    expect(code).toContain('encode zstd gzip');
    expect(code).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
    expect(code).toContain('reverse_proxy video-worker:{$AOM_VIDEO_WORKER_PORT:4610}');
    expect(code).toContain('health_uri /api/health');
  });
});

describe('docker-compose.prod.yml', () => {
  const service = (name: string): string => {
    const m = compose.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|(?![\\s\\S]))`, 'm'));
    if (!m) throw new Error(`no service ${name}`);
    return m[1]!;
  };
  const shared = [
    'AOM_STORAGE_MAX_FILE_BYTES: ${AOM_STORAGE_MAX_FILE_BYTES:-26214400}',
    'AOM_JOURNEY_HOOK_MAX_BYTES: ${AOM_JOURNEY_HOOK_MAX_BYTES:-65536}',
  ];

  it('builds caddy from the pinned Caddy module (media/Dockerfile target proxy), not a pulled tag', () => {
    expect(service('caddy')).toContain('build:\n      context: ./media\n      target: proxy\n');
    expect(service('caddy')).toContain('image: ${AOM_PROXY_IMAGE:-aom-proxy:latest}\n');
    expect(service('caddy')).not.toMatch(/image: caddy:/);
  });

  it('gives the app and the proxy the same limits', () => {
    for (const l of shared) {
      expect(service('app')).toContain(l);
      expect(service('caddy')).toContain(l);
    }
    expect(service('app')).toContain('AOM_RELAY_MAX_BODY_BYTES: ${AOM_RELAY_MAX_BODY_BYTES:-1048576}');
  });
});
