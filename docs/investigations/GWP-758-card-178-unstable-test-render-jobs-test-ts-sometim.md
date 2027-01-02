# GWP-758: tampered signatures in server tests that sometimes equal the original

## Question

`apps/server/test/render-jobs.test.ts` ("refuse expiry, tampering, a different render and a different name") failed once
on development (CI run 52032836543, line 379, `Cannot read properties of undefined (reading 'code')`). Why, which other
server tests share the cause, and how can they be made deterministic without touching `apps/server/src/**`?

## Findings

### Cause

The test builds a "bad" signature as `${sig.slice(0, -2)}AA`. Every signature involved is an HMAC-SHA256 digest written as
base64url: 43 characters. The first 42 characters carry 6 data bits each (252 bits), and the 43rd carries the last 4 data
bits plus 2 zero padding bits. So the last character is always one of 16 values (`A E I M Q U Y c g k o s w 0 4 8`) and the
one before it is one of 64.

- P(signature ends in `AA`) = 1/16 × 1/64 = **1/1024**. That matches the measured 1 in 1,028.
- In that case the "tampered" link is the real link. The server rightly accepts it, the reply has no `error` field, and
  `.json().error.code` throws.

The server is correct. `verifySignedLink` (`apps/server/src/video/render-io.ts:68-74`) compares the signature **as text**
(`Buffer.from(sig)` + `timingSafeEqual`), so any change in the text is refused with 403 `bad_signature`.

### Every verifier at these sites compares text

I checked each verifier that the call sites below reach. All of them compare the base64url **text**, not decoded bytes:

| Verifier | Compare |
| --- | --- |
| `video/render-io.ts` `verifySignedLink` | `Buffer.from(sig)` vs `Buffer.from(want)` |
| `public-forms/tokens.ts` `same()` (client link, session, upload) | `Buffer.from(a)` vs `Buffer.from(b)` |
| `auth/secrets.ts` `verifySigned` (passkey registration token, desk action token) | text of the part after the last `.` |
| `video/media-url.ts` `verifyMediaSignature` / share signature | `Buffer.from(sig)` |

This matters. A 43-character base64url value whose last character is `A` decodes to the same bytes when that character
becomes `B`, because only the 2 padding bits differ. A verifier that decoded before comparing would accept that change.
None of the verifiers here decode, so a different text is enough. The helper's doc comment should say this.

### Inventory of fixed end-replacements in `apps/server/test`

I searched for `slice(0, -N)` / `substring` / `replace(/…$/)` followed by a fixed suffix, plus flips and `tamper` names.

| # | Site (base `4edcd08`) | Current code | Can it equal the original? | Asserted refusal (must stay) |
| - | --- | --- | --- | --- |
| 1 | `render-jobs.test.ts:377` | `` `sig=${s.slice(0, -2)}AA` `` | **Yes, 1/1024**: the reported flake | `.json().error.code` = `bad_signature` |
| 2 | `forms-offline-flow.test.ts:353` | `` `${mail.token.slice(0, -3)}AAA` `` | **Yes, 1/65,536** (16·64·64) | status 404, code `link_invalid` |
| 3 | `public-forms-submit.test.ts:415` | `` `${old.session.slice(0, -3)}AAA` `` | **Yes, 1/65,536** | code `session_invalid` |
| 4 | `passkeys.test.ts:170` | `` `${o.registrationToken.slice(0, -2)}xx` `` | No today: `x` (49) is never the last character of a 43-character HMAC. It is safe only by an alphabet accident. | status 400 |
| 5 | `desk-notification-actions.test.ts:289` | `` `${token.slice(0, -2)}xx` `` | No today, same accident as #4 | status 404 |
| 6 | `public-forms-publish.test.ts:187` | `` `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}` `` | No (already guarded) | code `link_invalid` |
| 7 | `video-destinations.test.ts:1657` | `` `${parts[5]?.slice(0, -1)}${parts[5]?.endsWith('A') ? 'B' : 'A'}` `` | No (already guarded) | status 404 |
| 8 | `video-destinations.test.ts:1753` | `` `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}` `` | No (already guarded) | status 403 |
| 9 | `video-destinations.test.ts:1755` | `` `${grant.slice(0, -1)}${grant.endsWith('A') ? 'B' : 'A'}` `` | No (already guarded) | status 403 |

I checked these too and none of them is an end-replacement that can equal the original. Leave them alone:

- `form-client-link-token.test.ts:42`: flips the **first** character (`A`↔`B`), so the result always differs.
- `secrets-encrypt-for.test.ts:35`: replaces a whole part with `base64url('tampered')`. The length differs from the real
  ciphertext of `x@y.example`.
- `slice(0, -1)` in `push-watch-text`, `rebuild-sequences`, `variant-architect-integration`, and `slice(-N)` on event
  lists: these do not tamper with anything.

Conventions: shared test code lives in `apps/server/test/helpers/*.ts` (39 files, for example `png.ts` and
`public-forms.ts`). Test files are `apps/server/test/<topic>.test.ts`, collected recursively by `test/file-groups.ts`.
`helpers/` has no test files of its own; tests of test support sit at the top level (for example `login-helper.test.ts`).
A pure test file with no `vi.mock`/`process.env` writes lands in the shared `server` project. That is fine.

## Options

1. **Inline guard at each site** (`endsWith('AA') ? 'BB' : 'AA'`, as in #6). This fixes the flake, but it repeats the
   reasoning nine times and does not meet the "one shared helper" criterion.
2. **One shared helper `tamperEnd(value, count)`** that replaces the last `count` characters with `A`×count, or `B`×count
   when that would give the value back. The output is the same length and stays in the base64url/base62 alphabet, and it
   always differs from the input. This is the chosen option.
3. **Flip by XOR / next character** (for example, change the last character to the next one in the alphabet). This
   always differs, but on the last character of a 43-character base64url value it can produce a non-canonical character.
   That is harmless with text verifiers, but it is harder to explain and to read in a failure message. It brings no
   benefit over option 2.

## Recommendation and design

### New file `apps/server/test/helpers/tamper.ts`

```ts
/**
 * The value with its last `count` characters replaced by a fixed text: `A` repeated, or `B` repeated when that would give
 * the value back. The result therefore always differs from the input, keeps its length, and stays in the base64url (and
 * base62) alphabet, so a server refuses it for the signature, not for its format.
 *
 * It changes the text, not necessarily the decoded bytes: with count 1 on a 43-character base64url HMAC, `A` → `B` only
 * touches padding bits. The server's verifiers compare the signature text (render-io, public-forms tokens, signValue,
 * media-url), so a different text is a different signature.
 */
export function tamperEnd(value: string, count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > value.length) {
    throw new Error(`tamperEnd: count must be a whole number from 1 to ${value.length}, got ${count}`);
  }
  const head = value.slice(0, -count);
  const a = `${head}${'A'.repeat(count)}`;
  return a === value ? `${head}${'B'.repeat(count)}` : a;
}
```

Why the result always differs: if the `A` version equals the input, the input's last `count` characters are all `A`, so
the `B` version differs at every one of them. Otherwise the `A` version differs by construction.

The helper uses no dependencies and imports nothing.

### New test `apps/server/test/tamper-end.test.ts`

This test covers AC1 and AC2. It is pure: it uses no app, no world and no DB calls.

- Ordinary input: `tamperEnd('abcdef', 2)` is `'abcdAA'`, differs from the input, and has the same length.
- Input already ending in the replacement: `tamperEnd('xyzAA', 2)` is `'xyzBB'`, and `tamperEnd('xyzAAA', 3)` is
  `'xyzBBB'`. Also check `tamperEnd('A', 1)` is `'B'`.
- Partial overlap: `tamperEnd('xyzAB', 2)` is `'xyzAA'`.
- Random check: loop about 5,000 times over `randomBytes(32).toString('base64url')` (43 characters, like the real
  HMACs), the same value with its end forced to `AA` / `AAA`, and `count` in 1..3. On every case assert:
  - the result is not the input;
  - the length is the same;
  - the prefix `value.slice(0, -count)` is unchanged;
  - the result matches `/^[A-Za-z0-9_-]+$/`.
- `count` of 0, a negative number, 1.5, or more than `value.length` throws.

### Call-site changes (test files only)

| Site | Change |
| --- | --- |
| `render-jobs.test.ts:375-378` | `job.inputUrl.replace(/sig=([^&]+)/, (_m: string, s: string) => \`sig=${tamperEnd(s, 2)}\`)` |
| `forms-offline-flow.test.ts:353` | `const tampered = tamperEnd(mail.token, 3);` |
| `public-forms-submit.test.ts:415` | `{ session: tamperEnd(old.session, 3) }` |
| `passkeys.test.ts:170` | `post(tamperEnd(o.registrationToken, 2))` |
| `desk-notification-actions.test.ts:289` | `const bad = tamperEnd(token, 2);` |
| `public-forms-publish.test.ts:187` | `const flipped = tamperEnd(token, 2);` (the same output as today) |
| `video-destinations.test.ts:1657` | `bad[5] = tamperEnd(parts[5] as string, 1);` (the same output) |
| `video-destinations.test.ts:1753` | `at(grant, exp, tamperEnd(sig, 1))` (the same output) |
| `video-destinations.test.ts:1755` | `tamperEnd(grant, 1)` as the grant argument (the same output) |

Each file gets `import { tamperEnd } from './helpers/tamper.ts';`, placed with the other `./helpers/…` imports. Biome
sorts the imports, so run `pnpm lint` and apply its order.

Sites #6 to #9 give exactly the same output as before (`x.endsWith('A') ? 'B' : 'A'` with count 1 is `tamperEnd(x, 1)`,
and likewise for 2). Sites #4 and #5 change only the replacement text (`xx` → `AA`/`BB`). The verifier is the same, so
the refusal (status 400 / 404) is the same. No `expect` line changes anywhere.

### Not changed

- No file under `apps/server/src/**`.
- No timeouts, retries, `skip` or `todo`.
- `forms-offline-flow.test.ts` stays in `SEQUENTIAL` (`test/file-groups.ts`) as it is.

## Acceptance criteria → design

| AC | How it is met |
| --- | --- |
| One shared helper in `apps/server/test/helpers/` that always differs and keeps the length | `helpers/tamper.ts` `tamperEnd` (the A/B rule plus the length-preserving slice) |
| Helper test covers an ordinary input and inputs already ending in the replacement (`xyzAA`/2, `xyzAAA`/3) | `tamper-end.test.ts`, the fixed cases plus the random loop |
| render-jobs and forms-offline-flow use it, every other risky site too, and the PR lists the files | Call-site table (9 sites in 7 files). The PR body lists them. |
| Same refusals asserted | No `expect` line is edited. Sites #6 to #9 give the same output, and #1 to #5 hit the same verifier branch. |
| No skip/todo/retry/timeout | None added |
| No `apps/server/src/**` change | Only test files are touched |
| Full server suite, type check, lint pass | `pnpm --filter @aom/server test` (or `pnpm -C apps/server test`), `pnpm typecheck`, `pnpm lint` |

## Risks and traps

- **Do not use `'x'` or a lowercase fill.** `A`/`B` keep the session and link format regexes satisfied
  (`[A-Za-z0-9_-]{43}`), so the refusal stays a signature mismatch and not a format error. Every current site is
  base64url. The helper is not meant for lowercase-only hex values, and none are tampered today.
- **Decoded-byte verifiers.** If a future verifier decodes base64url before comparing, `tamperEnd(x, 1)` on a value ending
  in `A` would change only padding bits. The doc comment says this. All current verifiers compare text.
- `parts[5]?.…` in `video-destinations.test.ts:1657` is `string | undefined`. Pass `parts[5] as string`, or keep the
  existing non-null pattern, so `tsc` stays green.
- `render-jobs.test.ts` keeps its replacement callback signature `(_m: string, s: string)`. It only changes the body.
- Stress check (optional, local): in a scratch copy, call the helper on a signature forced to end in `AA` and confirm it
  returns `…BB`. The random loop in the unit test already covers this.
- Suites left for the testers: none. These are server unit/integration tests that run in `pnpm test` with the test
  Postgres, not E2E specs.
