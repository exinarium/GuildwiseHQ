import { describe, expect, it } from 'vitest';
import { redactUrl, requestLogSerializer } from '../src/app.ts';

/** Request-log redaction of URLs, without booting the app. */
const T = 'FAKE-tok_en.~1';
// `encodeURIComponent` changes `+` and `=`, so the raw, once- and twice-encoded forms all differ
const P = 'FAKE+tok=en';
const U = 'pendingFAKE1.FAKE_undo-mac_value';
const enc = (s: string) => encodeURIComponent(s);
const enc2 = (s: string) => enc(enc(s));

// [input, expected]
const CASES: Array<[string, string]> = [
  // an invitation link percent-encoded inside next=
  // the token stops at a literal &: the following query keys stay readable
  ['/login?next=%2Finvite%2FFAKE-tok_en.~1&a=b&page=2', '/login?next=%2Finvite%2F[redacted]&a=b&page=2'],
  [`/login?next=${enc(`/invite/${T}`)}&a=b`, '/login?next=%2Finvite%2F[redacted]&a=b'],
  [`/login?next=${enc2(`/invite/${T}`)}&a=b`, '/login?next=%252Finvite%252F[redacted]&a=b'],
  [`/login?next=%25252Finvite%25252F${T}&a=b`, '/login?next=%25252Finvite%25252F[redacted]&a=b'],
  [`/login?next=${enc(`/invite/${P}`)}&a=b`, '/login?next=%2Finvite%2F[redacted]&a=b'],
  [`/login?next=${enc2(`/invite/${P}`)}&a=b`, '/login?next=%252Finvite%252F[redacted]&a=b'],
  [
    `/signup?next=${enc(`/api/invitations/${T}/accept`)}&a=b`,
    '/signup?next=%2Fapi%2Finvitations%2F[redacted]%2Faccept&a=b',
  ],
  [
    `/signup?next=${enc2(`/api/invitations/${P}/accept`)}`,
    '/signup?next=%252Fapi%252Finvitations%252F[redacted]%252Faccept',
  ],
  [`/login?next=%2Finvite%2F${T}%3Fx%3D1&a=b`, '/login?next=%2Finvite%2F[redacted]%3Fx%3D1&a=b'],
  [`/login?next=%2Finvite%2F${T}%23frag`, '/login?next=%2Finvite%2F[redacted]%23frag'],
  [`/login?next=https%3A%2F%2Fh%2Finvite%2F${T}`, '/login?next=https%3A%2F%2Fh%2Finvite%2F[redacted]'],
  [`/login?next=%2finvite%2f${T}`, '/login?next=%2finvite%2f[redacted]'],
  // the desk undo token
  [`/api/m/desk/undo/${U}`, '/api/m/desk/undo/[redacted]'],
  [`/api/m/desk/undo/${U}?x=1`, '/api/m/desk/undo/[redacted]?x=1'],
  [`/API/M/DESK/UNDO/${U}`, '/API/M/DESK/UNDO/[redacted]'],
  [`/api/m/desk/undoFAKE${U}`, '/api/m/desk/[redacted]'],
  [
    `/login?next=${enc(`/api/m/desk/undo/${U}`)}&a=b`,
    '/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2F[redacted]&a=b',
  ],
  [`/login?next=%25252Fm%25252Fdesk%25252F${T}&a=b`, '/login?next=%25252Fm%25252Fdesk%25252F[redacted]&a=b'],
  // regression: the rules that already existed
  ['/m/desk/FAKE', '/m/desk/[redacted]'],
  ['/api/m/desk/FAKE/apply', '/api/m/desk/[redacted]/apply'],
  ['/login?next=%2Fm%2Fdesk%2FFAKE&a=b', '/login?next=%2Fm%2Fdesk%2F[redacted]&a=b'],
  ['/login?next=%252Fm%252Fdesk%252FFAKE&a=b', '/login?next=%252Fm%252Fdesk%252F[redacted]&a=b'],
  ['/invite/FAKE', '/invite/[redacted]'],
  ['/invite/FAKE+tok=en', '/invite/[redacted]'],
  ['/api/invitations/FAKE/accept', '/api/invitations/[redacted]/accept'],
  ['/pair?pairing_code=FAKE&x=1', '/pair?pairing_code=[redacted]&x=1'],
  ['/x?token=FAKE&code=FAKE2', '/x?token=[redacted]&code=[redacted]'],
  ['/api/auth/password-reset/FAKE', '/api/auth/password-reset/[redacted]'],
  ['/reset-password/FAKE?x=1', '/reset-password/[redacted]?x=1'],
  ['/verify-email/FAKE', '/verify-email/[redacted]'],
  ['/install/FAKEINSTALLTOKEN1/install.sh', '/install/[redacted]/install.sh'],
  ['/api/hooks/abc123/FAKESECRET?x=1', '/api/hooks/abc123/[redacted]?x=1'],
  ['/hooks/in/FAKE?x=1', '/hooks/in/[redacted]'],
  ['/relay/in/FAKE#FRAG', '/relay/in/[redacted]'],
  ['/f/FAKE', '/f/[redacted]'],
  [
    '/api/render/out.mp4?attempt=2&exp=FAKEEXP&sig=FAKESIG',
    '/api/render/out.mp4?attempt=2&exp=[redacted]&sig=[redacted]',
  ],
];

// logged as they are
const UNCHANGED = [
  '/login?next=%2Fprojects%2Fabc&a=b',
  '/login?next=%2Finvite',
  '/login?next=%2Finvite%2F',
  '/api/m/desk/undo',
  '/api/m/desk/undo/',
  '/api/m/desk/undo?x=1',
  '/api/m/desk/not-now',
  '/api/platform/invitations/abc',
  '/install/app/linux.sh',
  '/api/auth/password-reset/request',
  '/api/auth/password-reset/confirm',
  '/assets/x.js?v=1&lang=en',
  '/x?expires=1&signal=2',
];

describe('redactUrl', () => {
  it('gives the expected log form for every case', () => {
    for (const [input, out] of CASES) {
      expect(out).not.toContain('FAKE');
      expect(redactUrl(input), input).toBe(out);
    }
  });

  it('leaves the raw, once- and twice-encoded token out of every redacted line', () => {
    for (const [input] of CASES) {
      const out = redactUrl(input);
      for (const token of [T, P, U]) {
        for (const form of [token, enc(token), enc2(token)]) expect(out, input).not.toContain(form);
      }
    }
  });

  it('logs URLs without a secret unchanged', () => {
    for (const u of UNCHANGED) expect(redactUrl(u), u).toBe(u);
  });
});

describe('requestLogSerializer', () => {
  it('logs the desk undo token as [redacted]', () => {
    const r = requestLogSerializer({ method: 'POST', url: `/api/m/desk/undo/${U}` });
    expect(r.url).toBe('/api/m/desk/undo/[redacted]');
    expect(r.method).toBe('POST');
  });
});
