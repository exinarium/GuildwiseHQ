# Mail rejected with 550 "MIME message is missing 'From' header"

## Question

Some outgoing mail is rejected by the SMTP relay with `550 MIME message is missing 'From' header` (prod, 2026-12-02 02:32 and 20:33). Prod sets `AOM_SMTP_URL` and `AOM_MAIL_FROM`. Which send path builds a message without a usable From? How do we make every path send with `From` = `AOM_MAIL_FROM`, refuse to send without one, and log each rejection once with the mail kind?

## Findings

### 1. One transport, and every core path already reaches it

- `apps/server/src/mail/mailer.ts` is the only file in `apps/server` that imports `nodemailer` or calls `createTransport`. `scripts/render-mails.ts` imports only the `MailMessage` type and never sends.
- `createMailer` has exactly two callers: `src/app.ts:411` (`createApp`, used by `start.ts`/`main.ts` **and** `video-worker.ts`, which calls `createApp(loadConfig(), { background: false })`) and `scripts/superadmin-reset-password.ts:54`.
- `ctx.mailer` is always `withSimulationPrefix(createMailer(...))` (`mail/simulation.ts`). The wrapper strips `orgId`/`simulation` and passes every other field through.
- Guildwise-Cloud (read-only here) sends only through `ctx.mailer.send` (`billing/signup.ts`, `billing/notify.ts`, `license/service.ts`, `blog-writer/tick.ts`, `support-commands.ts`). It has no transport of its own. Its only From override is `support-commands.ts:52`: `ctx.config.supportFrom ? { from: ctx.config.supportFrom } : {}` (AOM_SUPPORT_FROM, on the support acknowledgement and on staff replies).

Requirement 1 (route everything through one mailer) therefore already holds structurally. The fix belongs in the mailer itself.

### 2. How nodemailer loses the From header (measured)

I ran nodemailer 10.3.1 (the version installed) with `streamTransport` on a range of `from` values:

| `from` handed to `sendMail` | `From:` line in the built message | envelope MAIL FROM |
|---|---|---|
| `undefined` (also `{from: X, ...{from: undefined}}`) | **none** | `<>` |
| `''` or `'   '` | **none** | `<>` |
| `'Guildwise HQ'` (a name, no address) | **none** | `<>` |
| `'"Guildwise HQ <noreply@x.com>"'` (whole value in literal quotes) | `From: <"Guildwise HQ  noreply"@x.com>` (invalid address) | same |
| `'"Acme\" <noreply@x.com>'` (org name ending in `\`) | `From: <"Acme\"  noreply"@x.com>` (invalid address) | same |
| `{ name: 'Acme\\', address: 'noreply@x.com' }` (object form) | `From: "Acme\\" <noreply@x.com>` (valid) | `noreply@x.com` |
| `'Guildwise HQ <noreply@x.com>'`, unicode, `,`, `;` names | valid | `noreply@x.com` |

So nodemailer never refuses a message without a From. It omits the header, sends `MAIL FROM:<>`, and the relay rejects at DATA with exactly the 550 we see. This happens for any `from` that has no address, whatever the reason.

### 3. Candidate causes in our code

1. **`send()` spread order (latent).** `transport.sendMail({ from, ...transportMessage(msg) })`: a message whose `from` key is present but `undefined`/`''` overwrites the configured From. Today no core or Cloud caller passes an explicit undefined (the two overrides use a conditional spread), but nothing prevents one. The card's "caller passes no from / empty from" cases are this.
2. **`AOM_SUPPORT_FROM` with no usable address (most likely for prod).** `config.ts:660` keeps any non-blank value (`e.AOM_SUPPORT_FROM?.trim() || undefined`) and never checks it. Cloud passes it as `from` on the support acknowledgement and on staff replies. A value like `Guildwise HQ Support`, or one kept in literal quotes, drops the From on **only those mails**, at the times customers write in. That matches the symptom (some mail, at irregular times, while other mail goes through). This cannot be confirmed from the repository. Ops can check the prod `.env` value of `AOM_SUPPORT_FROM`; it is not a secret.
3. **Org display name on inbox-thread replies.** `mail/inbound/reply.ts:35` builds `"${orgName}" <${sender}>` by hand. It strips `<>"\r\n` but not `\`, so an org name ending in a backslash gives an invalid address (row 5 above). A strict relay may read that as a missing From.
4. **`AOM_MAIL_FROM` itself empty or address-less in one process.** The zod default applies only when the variable is unset, not when it is `''`. Both compose files use `${AOM_MAIL_FROM:-default}`, so prod containers are safe. A hand-run `superadmin-reset-password.ts` with `AOM_MAIL_FROM=` in its shell is not.

The prod logs cannot say which path it was, because nothing records the kind or the SMTP reply today. That is requirement 6. The design closes all four causes and adds the logging, so the next occurrence names its path.

### 4. Logging today

Callers log failures in different ways: `sendQuietly` logs `{ err, to, subject }` (it includes the recipient **address**), `sendSecurityMail` logs `{ err, subject }`, and several callers log `{ err }` or nothing (`workstation-notices.ts:162`). None of them logs a mail kind. No path retries in a loop. Scheduled delivery has its own one-shot attempt bookkeeping, which stays as it is.

### 5. Paths and their kinds (complete list, 38 send sites)

The card list was missing `password-reset.ts`, `weekly-briefing.ts`, `social.ts`, `forms-offline.ts`, `ceo/notify.ts` and `video/sweep.ts`. They are included here.

| Kind | Send site | Builder |
|---|---|---|
| `security.second-factor-failed` | auth/two-factor.ts:415 (sendSecurityMail) | secondFactorFailedMail |
| `security.account-locked` | auth/login-guard.ts:286 | accountLockedMail |
| `security.new-sign-in` | auth/sessions.ts:137 | newSignInMail |
| `security.password-changed` | auth/security-mail.ts:54 (also the superadmin reset script, via consoleResetSuperAdminPassword) | passwordChangedMail |
| `security.notice-address-changed` | commands/platform-settings.ts:120 | securityNoticeMail |
| `platform.transfer.*` (4 sites: name each by its event, e.g. `platform.transfer.offered`, `.cancelled`, `.accepted`, `.completed`) | commands/platform-transfer.ts:163,181,196,264 | securityNoticeMail |
| `platform.feature-notice` | commands/platform.ts:339 | securityNoticeMail |
| `security.2fa-recovery.*` (7 sites, one kind each) | commands/two-factor-recovery.ts:99,209,250,361,415,436,491 | securityNoticeMail |
| `security.new-workstation` | commands/workstations.ts:253 | newWorkstationMail |
| `platform.notify` / `platform.audit` | commands/platform-notify.ts:29, 92 | platformNoticeMail |
| `account.password-reset` | commands/password-reset.ts:118 | passwordResetMail |
| `blog.digest` / `blog.digest-test` | commands/blog-digest.ts:214, 275 | digestMail |
| `briefing.weekly` | commands/weekly-briefing.ts:274 | briefingMail |
| `blog.social-alert` | commands/social.ts:342 | socialAlertMail |
| `org.new-org-invitation` | commands/invitations.ts:84 | newOrgInvitationMail |
| `org.member-reset-notice` / `org.member-password-reset` | commands/orgs.ts:616, 780 (via sendMemberMail:600) | memberResetNoticeMail / passwordResetMail |
| `org.invitation` | commands/orgs.ts:853 | orgInvitationMail |
| `workstation.notice` | commands/workstation-notices.ts:162 | inline object |
| `schedule.report` | commands/schedule-delivery.ts:157 | scheduledReportMail |
| `forms.secure-link` (2 sites) | commands/forms-offline.ts:477, 645 | formSecureLinkMail |
| `cloud.workstation-problem` | cloud/service.ts:637 | cloudProblemMail |
| `video.locked` / `video.alert` | video/sweep.ts:488, 1249 | videoLockedMail / videoAlertMail |
| `runner.reinstall` | runner-gateway/signed-sweep.ts:270 | runnerReinstallMail |
| `ceo.report` / `ceo.notify` | ceo/report.ts:262, ceo/notify.ts:158 | ceoReportMail / ceoNotifyMail |
| `mail.reply` | mail/inbound/reply.ts:69 (sendInThread, used by mail-reply.ts and mail-draft.ts) | inline, with Reply-To |
| (Cloud) support ack/reply, billing, license, writer cap | Guildwise-Cloud | no kind until a Cloud follow-up: logged as `unspecified` |

The exact suffixes for the multi-site rows are the builder's choice. They must be stable, short and distinct per site.

## Options

**A. Only reorder the spread** (`{ ...transportMessage(msg), from }`). One line, but it breaks AOM_SUPPORT_FROM and the org display name on replies, gives no guard against an empty or address-less AOM_MAIL_FROM, and no logging. It does not meet requirements 2 to 6. Rejected.

**B. Remove `MailMessage.from` and move support mail to its own path.** Clean, but Guildwise-Cloud's `support-commands.ts` passes `from`, and this card may not change Cloud. Removing the field breaks Cloud's typecheck at its next core bump. Rejected for this card.

**C. The mailer resolves the From itself: the address always comes from configuration, and a caller can choose at most a display name or the named support sender** (recommended). A `from` on the message is no longer a free override. The mailer honours it only when its address is the configured AOM_SUPPORT_FROM address (the named support sender) or the AOM_MAIL_FROM address itself (the caller only changes the display name: org-thread replies). Anything else, including undefined, empty, address-less or a foreign address, is ignored and AOM_MAIL_FROM is used. The header is handed to nodemailer as `{ name, address }`, so names are escaped correctly. Cloud keeps compiling and working unchanged. The reply path and its existing test keep working unchanged.

## Recommendation and design (option C)

### `apps/server/src/mail/mailer.ts`

```ts
export interface MailMessage {
  // ...existing fields...
  /** Stable id of the path that sends this (`'security.password-changed'`, `'mail.reply'`); used in logs only. */
  kind?: string;
  /**
   * Display-name/sender choice only, never a free From. Honoured when its address is AOM_SUPPORT_FROM's (support mail)
   * or AOM_MAIL_FROM's (the caller changes only the display name). Anything else is ignored: From is AOM_MAIL_FROM.
   */
  from?: string;
}

export interface MailerOptions {
  /** AOM_SUPPORT_FROM: the one named sender a message may choose with `from`. */
  supportFrom?: string | undefined;
  /** Where refusals and rejections are logged (createApp: app.log). Default: a console logger. */
  log?: Pick<FastifyBaseLogger, 'error' | 'warn'>;
  /** Test seam: a nodemailer-compatible transport (streamTransport capture, or one that rejects). */
  transport?: Pick<Transporter, 'sendMail' | 'close'>;
}

export class MailNotSentError extends Error {
  constructor(readonly code: 'EMAILFROM', message: string) { super(message); }
}

export function createMailer(smtpUrl: string, from: string | undefined, opts: MailerOptions = {}): Mailer
```

The extra parameter is optional, so `mailer-url.test.ts` (`createMailer(url, from).close()`) and the reset script keep compiling.

**Address parsing** (a pure, exported helper so it can be unit-tested):

```ts
/** `{ name, address }` of a From value, or null when it has no valid address. */
export function senderOf(raw: string | undefined): { name: string; address: string } | null {
  const address = parseAddress(raw);          // @aom/shared: the <...> part or the bare value, validated
  if (!address) return null;
  const lt = raw!.indexOf('<');
  const name = (lt > 0 ? raw!.slice(0, lt) : '').trim()
    .replace(/^["']+|["']+$/g, '')               // outer quotes, including a value kept in literal quotes
    .replace(/\\(.)/g, '$1')                      // unescape \" and \\
    .replace(/[\r\n]/g, ' ').trim();
  return { name, address };
}
```

**`send(msg)`**, in this order:

1. `kind = msg.kind ?? 'unspecified'`, `recipients = count of to (+cc/bcc if ever added)`.
2. `base = senderOf(from)`. If it is null: `log.error({ mailKind: kind, recipients }, 'mail not sent: AOM_MAIL_FROM is empty or has no address')`, then `throw new MailNotSentError('EMAILFROM', ...)`. The transport is **not** called. Callers already catch transport errors, so they fail the same way.
3. Resolve the header:
   - `o = senderOf(msg.from)`; `support = senderOf(opts.supportFrom)`.
   - `o && support && o.address === support.address` → `{ name: o.name || support.name, address: support.address }`
   - `o && o.address === base.address` → `{ name: o.name || base.name, address: base.address }`
   - `msg.from` non-blank but neither of those → `log.warn({ mailKind: kind }, 'mail from override ignored: not a configured sender')`, use `base`.
   - otherwise → `base`.
   - A name that is empty after this becomes an address-only From.
4. `const { kind: _k, from: _f, ...rest } = transportMessage(msg)` (strip `kind` and `from` before the spread), then `transport.sendMail({ ...rest, from: header })`. **`from` comes last**, so nothing in `rest` can overwrite it.
5. On a thrown error: log **once** and rethrow, with no retry:
   ```ts
   log.error({ mailKind: kind, recipients, smtpCode: err.responseCode, smtpReply: clip(err.response, 300), code: err.code },
             'mail rejected by the SMTP relay');   // 'mail not sent' when there is no responseCode (connection errors)
   (err as { mailLogged?: true }).mailLogged = true;
   throw err;
   ```
   Never log `err.message` (a connection error can name host:port; keep credentials out by construction), the body, the subject, or the address. `smtpReply` is the relay's reply text only.

`transportMessage` keeps its current behaviour for `sensitive`. Have it strip `kind` as well, so the type stays honest.

### `apps/server/src/app.ts`

- `createMailer(config.smtpUrl, config.mailFrom, { supportFrom: config.supportFrom, log: app.log, transport: opts.mailTransport })`.
- New optional `opts.mailTransport` on `createApp`. When it is set and `opts.mailer` is not, the real mailer is built over that transport. This is the seam for the per-path tests. `opts.mailer` (CaptureMailer) keeps working for the existing tests.
- `video-worker.ts` builds through `createApp`, so it is covered by the same factory. No change needed there.

### `apps/server/scripts/superadmin-reset-password.ts`

- `createMailer(config.smtpUrl, config.mailFrom, { supportFrom: config.supportFrom, log: <its console logger> })`. The script's `log` object already exists; move it above the mailer. No behaviour change otherwise.

### `apps/server/src/config.ts`: `configWarnings`

- Add a boot warning when `senderOf(config.mailFrom)` is null: `AOM_MAIL_FROM has no e-mail address: no mail will be sent until it does`. Add one when `supportFrom` is set but `senderOf(supportFrom)` is null: `AOM_SUPPORT_FROM has no e-mail address: support mail is sent From AOM_MAIL_FROM`. Neither is required configuration, and both values are safe to name (not secrets). Do not print the SMTP URL. Put `senderOf` somewhere `config.ts` can import without loading nodemailer (e.g. a new `mail/sender.ts`, re-exported from mailer.ts), for the same reason `smtp-url.ts` exists.

### Call sites: add `kind`

Add `kind: '<kind>'` at every send site in the table above (spread over the builder result: `{ ...passwordResetMail(...), kind: 'account.password-reset' }`). The builders stay unchanged, so mail content is unchanged. `sendQuietly` and `sendSecurityMail` take it through the message, as they do for `orgId` today.

Duplicate log lines: `sendQuietly` and `sendSecurityMail` skip their own warn line when `err.mailLogged` is set, because the mailer already logged it with the kind. That also stops `sendQuietly` from logging the recipient address on SMTP failures. Leave the other call-site lines (e.g. `'cloud workstation mail failed'`, `'video alert mail failed'`) as they are: they name the consequence, and changing them is out of scope.

`mail/inbound/reply.ts` needs only `kind: 'mail.reply'`. Its `"${orgName}" <${sender}>` string now goes through `senderOf` and is re-emitted as `{ name, address }`, which fixes the backslash case. The builder may simplify it to `from: orgName ? \`"${orgName}" <${sender}>\` : undefined` as is. `mail-reply.test.ts:107` checks the message the CaptureMailer sees and must stay green, so keep the string shape.

### Not changed

Templates, subjects, bodies, recipients, timing, the simulation prefix, `smtp-url.ts`, Guildwise-Cloud. No retry is added anywhere.

## Tests (apps/server/test)

New helper `test/helpers/mail-transport.ts`:

- `captureTransport()`: wraps `nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' })` and records `{ options, raw }` per send, plus `fromHeader(i)`, `replyToHeader(i)` and `calls`. Asserting the **built MIME** `From:` line, not just the options object, proves what the relay receives.
- `rejectingTransport({ responseCode: 550, response: "550 MIME message is missing 'From' header" })`: `sendMail` throws an Error carrying `responseCode`, `response`, `code: 'EMESSAGE'`, and counts calls.
- `captureLog()`: `{ error: vi.fn(), warn: vi.fn() }`.

New `test/mailer-from.test.ts` (pure unit, no database):

1. From = AOM_MAIL_FROM when the caller passes no `from`, `from: undefined` (explicit key), `from: ''`, `from: '   '`, `from: 'Guildwise HQ'`, and `from: 'evil@other.com'` (the last one also logs one warn line with the kind).
2. Support override: `supportFrom = 'Support <support@x.com>'` and `msg.from = supportFrom` → `From: Support <support@x.com>`. With an address-less `supportFrom` → AOM_MAIL_FROM.
3. Display-name override: `msg.from = '"Acme\\" <noreply@x.com>'` with AOM_MAIL_FROM at `noreply@x.com` → a valid `From: "Acme\\" <noreply@x.com>`.
4. Reply-To: a `mail.reply`-shaped message (replyTo `inbox+tok@in.x.com`, from `"Org" <noreply@x.com>`) → `Reply-To` as given, `From` address = AOM_MAIL_FROM's.
5. Guard: `createMailer(url, '')` and `createMailer(url, undefined)` → `send` rejects with `MailNotSentError`, `transport.calls === 0`, `log.error` called **exactly once** with `{ mailKind: 'test.kind', recipients: 1 }`. Also check that no body, subject or address is in the logged object.
6. Rejection: `rejectingTransport` 550 → `send` rejects, `calls === 1` (no retry), `log.error` exactly once with `smtpCode: 550`, the reply text and `mailKind`. Assert the logged object holds no `to`, subject, text or URL.
7. `senderOf` table, including the literal-quoted whole value.
8. `configWarnings` for an empty or address-less `AOM_MAIL_FROM` and `AOM_SUPPORT_FROM`.

New `test/mail-paths-from.test.ts`: **one test per path** (each row of the table, one `it` per send site). For each, build the message exactly as the call site does (builder + spread fields + `kind`), send it through `withSimulationPrefix(createMailer(url, FROM, { transport: capture, log }), stubPool)` and assert `From` = FROM and the kind on a forced rejection. Where a path is cheap to drive through `createApp({ mailTransport })` with the existing DB helpers (password reset, invitation, mail reply, signed-runner sweep), prefer driving the real command. Builder-level tests are acceptable for the rest. This is the per-path AC; the structural guarantee is the mailer, and these tests pin that each path's message shape survives it.

Static guards (cheap, and they keep the AC true over time), in the same file:

- No file under `apps/server/src` or `apps/server/scripts` other than `mail/mailer.ts` imports `nodemailer`.
- Every `ctx.mailer.send(`, `sendQuietly(` and `sendSecurityMail(` call in `apps/server/src` has a `kind:` within its argument (regex over the call's text up to the matching paren, or a simpler "the 8 lines after it mention `kind:`"). This lists the offending file:line.

The existing tests must stay green unchanged: mailer-url, mail-reply, mail-draft, inbound-mail, password-reset(-2fa), step-up-*, signed-runner-sweep, self-hosted-upgrade, log-secrets and the others reaching mailer.ts. Guildwise-Cloud's `server/test/support-from.test.ts` (a Mailpit integration test, for testers) keeps passing: its message `from` equals the configured `supportFrom`, which the mailer honours. Most of them use `CaptureMailer`, which bypasses `createMailer`, so they are unaffected by the guard.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Every path through the one mailer, no other transport/nodemailer | Findings §1, plus the static import guard test |
| One test per path, From = AOM_MAIL_FROM incl. no/empty/different from | `mail-paths-from.test.ts` per-site tests + `mailer-from.test.ts` case 1 |
| Reply-To paths tested | `mailer-from.test.ts` case 4 + the `mail.reply` per-path test |
| AOM_MAIL_FROM empty and unset: no transport call, exactly one error line with kind | `mailer-from.test.ts` case 5 |
| 550 rejection: one line with SMTP reply and kind, no retry | `mailer-from.test.ts` case 6 |
| Reset script and video worker send with From | Video worker builds through `createApp` → `createMailer`; the script calls `createMailer` (tested factory) |
| Existing mail tests pass | Optional third parameter, `opts.mailer` kept, the reply string shape kept |
| UAT in Mailpit per kind | Testers: trigger each kind in the table (Cloud support/billing included) and check `From` (and `Reply-To` on mail.reply and the support ack); record the list on the card |

## Risks

- **Cloud support mail with a bad AOM_SUPPORT_FROM** now goes out From AOM_MAIL_FROM, with a boot warning, instead of being rejected. That is the intended fix, but ops should correct the value. Ask ops to check the prod `.env` (`AOM_SUPPORT_FROM`, and `AOM_MAIL_FROM` quoting) after release.
- **A caller that relied on a foreign From** gets AOM_MAIL_FROM. None exists in core or Cloud today (checked). The warn line makes any future one visible.
- **Cloud mails log `unspecified` as their kind** until Cloud adds kinds. This is a follow-up for a Cloud card, not done here.
- **Relays that need the envelope sender to match** are unaffected: nodemailer derives MAIL FROM from the resolved From, which is now always a valid configured address.
- Merge risk: GWP-44 touches `start.ts`. This design does not touch `start.ts`.

## Follow-ups (outside this card)

- Guildwise-Cloud: set `kind` on its sends (support ack/reply, billing, license, writer cap), and consider a named `sender: 'support'` in place of `from`.
