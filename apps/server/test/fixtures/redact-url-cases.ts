/**
 * The URL cases of the request-log redaction, shared by `redactUrl` (redact-url.test.ts) and the deploy/Caddyfile
 * `request>uri` filter (deploy-proxy-config.test.ts), so the two cannot drift apart.
 */

export const T = 'FAKE-tok_en.~1';
// `encodeURIComponent` changes `+` and `=`, so the raw, once- and twice-encoded forms all differ
export const P = 'FAKE+tok=en';
export const U = 'pendingFAKE1.FAKE_undo-mac_value';
export const enc = (s: string) => encodeURIComponent(s);
export const enc2 = (s: string) => enc(enc(s));

/** [input, expected]: `redactUrl` and the Caddy rule must both give exactly `expected`. */
export const URL_PARITY_CASES: Array<[string, string]> = [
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
  ['/login?next=%252Fr%253Fsig%253DFAKESIG%2526x%253D1&a=b', '/login?next=%252Fr%253Fsig%253D[redacted]&a=b'],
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
  // token, code, invite and pairing_code with letters of the key (or its `_`) percent-encoded, either hex case
  ['/x?%74oken=FAKE', '/x?%74oken=[redacted]'],
  ['/x?t%6Fken=FAKE', '/x?t%6Fken=[redacted]'],
  ['/x?t%6fken=FAKE', '/x?t%6fken=[redacted]'],
  ['/x?a=1&to%6B%65n=FAKE&b=2', '/x?a=1&to%6B%65n=[redacted]&b=2'],
  ['/x?%54%4F%4B%45%4E=FAKE', '/x?%54%4F%4B%45%4E=[redacted]'],
  ['/x?%74%6f%6b%65%6e=FAKE', '/x?%74%6f%6b%65%6e=[redacted]'],
  ['/x?%63ode=FAKE', '/x?%63ode=[redacted]'],
  ['/x?c%4Fd%45=FAKE', '/x?c%4Fd%45=[redacted]'],
  ['/x?%43%4f%44%45=FAKE', '/x?%43%4f%44%45=[redacted]'],
  ['/x?invit%65=FAKE', '/x?invit%65=[redacted]'],
  ['/x?%69nv%49te=FAKE', '/x?%69nv%49te=[redacted]'],
  ['/x?%69%6e%76%69%74%65=FAKE', '/x?%69%6e%76%69%74%65=[redacted]'],
  ['/pair?pairing%5Fcode=FAKE&x=1', '/pair?pairing%5Fcode=[redacted]&x=1'],
  ['/pair?pairing%5fcode=FAKE', '/pair?pairing%5fcode=[redacted]'],
  ['/pair?pairing%2Dcode=FAKE', '/pair?pairing%2Dcode=[redacted]'],
  ['/pair?%70airing_code=FAKE', '/pair?%70airing_code=[redacted]'],
  ['/pair?pa%49ring%5Fc%6Fde=FAKE', '/pair?pa%49ring%5Fc%6Fde=[redacted]'],
  [
    '/pair?%50%41%49%52%49%4E%47%5F%43%4F%44%45=FAKE',
    '/pair?%50%41%49%52%49%4E%47%5F%43%4F%44%45=[redacted]',
  ],
  ['/x?t%6Fken%3DFAKE', '/x?t%6Fken%3D[redacted]'],
  ['/login?next=%2Fpair%3Fpairing%255Fcode%3DFAKE', '/login?next=%2Fpair%3Fpairing%255Fcode%3D[redacted]'],
  ['/login?next=%2Fx%3F%2574oken%3DFAKE&a=b', '/login?next=%2Fx%3F%2574oken%3D[redacted]&a=b'],
  ['/login?next=%2Fx%26%2563ode%3DFAKE', '/login?next=%2Fx%26%2563ode%3D[redacted]'],
  ['/install/app/x.dmg?t%6Fken=FAKE', '/install/app/x.dmg?t%6Fken=[redacted]'],
  // an invitation link in a next=, its `/` literal or encoded (at any depth) in any mix
  ['/login?next=%2Finvite/FAKE&a=b', '/login?next=%2Finvite/[redacted]&a=b'],
  ['/login?next=%2finvite/FAKE', '/login?next=%2finvite/[redacted]'],
  ['/login?next=/invite%2FFAKE&a=b', '/login?next=/invite%2F[redacted]&a=b'],
  ['/login?next=/invite%2fFAKE', '/login?next=/invite%2f[redacted]'],
  ['/login?next=%252Finvite/FAKE&a=b', '/login?next=%252Finvite/[redacted]&a=b'],
  ['/login?next=/invite%252FFAKE&a=b', '/login?next=/invite%252F[redacted]&a=b'],
  ['/login?next=%2Finvite%2FFAKE&a=b', '/login?next=%2Finvite%2F[redacted]&a=b'],
  ['/login?next=%252Finvite%252FFAKE&a=b', '/login?next=%252Finvite%252F[redacted]&a=b'],
  ['/login?next=%25252Finvite%25252FFAKE&a=b', '/login?next=%25252Finvite%25252F[redacted]&a=b'],
  // the literal path rule takes the rest of the segment, query included
  ['/login?next=/invite/FAKE&a=b', '/login?next=/invite/[redacted]'],
  ['/signup?next=%2Fapi/invitations%2FFAKE&a=b', '/signup?next=%2Fapi/invitations%2F[redacted]&a=b'],
  ['/signup?next=/api%2Finvitations/FAKE', '/signup?next=/api%2Finvitations/[redacted]'],
  ['/login?next=%2Finvite/FAKE/accept', '/login?next=%2Finvite/[redacted]/accept'],
  // the desk undo link, also encoded at any depth
  ['/api/m/desk/undo/FAKEUNDO', '/api/m/desk/undo/[redacted]'],
  ['/API/M/DESK/UNDO/FAKEUNDO?x=1', '/API/M/DESK/UNDO/[redacted]?x=1'],
  [
    '/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2FFAKEUNDO&a=b',
    '/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2F[redacted]&a=b',
  ],
  ['/login?next=%25252Fm%25252Fdesk%25252FFAKE&a=b', '/login?next=%25252Fm%25252Fdesk%25252F[redacted]&a=b'],
];

/** [input, Caddy result, redactUrl result]: RE2 has no lookahead, so the proxy redacts more here (never less). */
export const URL_PROXY_OVER_CASES: Array<[string, string, string]> = [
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
  // an encoded invitation token runs on to the next literal & or #
  [
    '/login?next=/invite%2FFAKE%3Fx%3D1&a=b',
    '/login?next=/invite%2F[redacted]&a=b',
    '/login?next=/invite%2F[redacted]%3Fx%3D1&a=b',
  ],
  [
    '/login?next=/invite%2FFAKE%2Faccept&a=b',
    '/login?next=/invite%2F[redacted]&a=b',
    '/login?next=/invite%2F[redacted]%2Faccept&a=b',
  ],
  // the fixed desk routes
  ['/api/m/desk/undo', '/api/m/desk/[redacted]', '/api/m/desk/undo'],
  ['/api/m/desk/undo/', '/api/m/desk/[redacted]/', '/api/m/desk/undo/'],
  ['/api/m/desk/undo?x=1', '/api/m/desk/[redacted]?x=1', '/api/m/desk/undo?x=1'],
  ['/api/m/desk/not-now', '/api/m/desk/[redacted]', '/api/m/desk/not-now'],
];

/** Logged as they are by both. */
export const URL_READABLE: string[] = [
  '/install/app/linux.sh',
  '/install/app/x?y=1',
  '/install/APP/x',
  '/install/app/Guildwise-2.0.0.AppImage',
  '/install/app/x%20y.deb',
  '/assets/x.js?v=1&lang=en',
  '/projects?page=2&sort=name',
  '/x?expires=1&signal=2',
  '/x?%65xpires=1&%73ignal=2',
  '/x?a=%26design%3D1',
  '/x?q=%3Fexpo%3D1',
  '/x?q=100%25',
  '/x?q=%2',
  '/login?next=%2Fprojects%2Fabc&a=b',
  '/login?next=%2Finvite',
  '/login?next=%2Finvite%2F',
  '/login?next=/invite',
  '/login?next=/invite%2F',
  '/login?next=%2Finvite/',
  '/login?next=/inviter%2Fabc',
  '/api/platform/invitations/abc',
  '/login?next=%2Fplatform%2Finvitations%2Fabc',
  // keys that only contain a secret key's letters
  '/x?postcode=1&barcode=2',
  '/x?post%63ode=1',
  '/x?%70ostcode=1',
  '/x?zipcode=1&%62arcode=2',
  '/x?codes=1',
  '/x?tokens=1',
  '/x?invitee=1',
  '/x?pairing=1',
  '/x?pairing__code=1',
  '/x?a=%2574',
  '/x?q=t%6Fken',
];

/**
 * [input, expected] for `redactUrl` (exact). The proxy must remove every fake token of these too, but may redact more
 * (RE2 has no lookahead).
 */
export const URL_APP_CASES: Array<[string, string]> = [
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
  // the rules that already existed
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

/** Every raw, once- and twice-encoded fake token of `URL_APP_CASES`. */
export const APP_CASE_TOKENS: string[] = [T, P, U].flatMap((t) => [t, enc(t), enc2(t)]);
