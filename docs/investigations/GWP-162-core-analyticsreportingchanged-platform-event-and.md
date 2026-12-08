# GWP-162: AnalyticsReportingChanged platform event and audit row (design)

## Question

The cloud's Support console stores its Google Analytics reporting settings (GA4 property ID, OAuth client, connection
state) and must audit every change. The event store accepts only event types defined in the core (closed
`DomainEventSchema` union), so the core has to define `AnalyticsReportingChanged`, write a platform-audit row for it,
and make sure the cloud can append it on stream `analytics-reporting` with `adminScope` and `userActor(by)`, the same
way it appends `BlogWriterSettingsChanged`.

## Findings

1. **The design reference agrees with the card.** GWP-152's investigation section 4.6 (cloud branch
   `gwp-152-support-console-visitor-numbers-from-goo`) has the same `defineEvent` as the card, word for word: `change`
   is a non-empty array of the six-value enum, `propertyId` is `^\d{1,20}$` nullable and optional, `by` is a nullable
   `Id`, `meta` is optional. Its example row text is "Google Analytics reporting: client secret replaced". The ledger
   decisions 3c5746fe and 3beea329 confirm this shape (and that `by` is null for the system-set `reconnectNeeded`). There
   is nothing to ask on the card.
2. **Registration is automatic.** `packages/shared/src/events/platform.ts` exports `platformEvents`, which
   `events/index.ts` spreads into the `DomainEventSchema` union; `packages/shared/src/index.ts` re-exports it. One more
   entry in the array registers the event for the store, `EventOf<'AnalyticsReportingChanged'>`, the projector map
   keys and replay. `PlatformAnalyticsSettingChanged` (GWP-155) is the last entry (line 87).
3. **Unknown keys.** `defineEvent` wraps the payload in a plain `z.object`, which strips unknown keys (no `.strict()`
   anywhere in the event catalogue). An extra `clientSecret: '...'` passed by mistake is dropped before it reaches
   the store. Keep the default; do not add `.strict()` (it would differ from every other event).
4. **`EventMetaSchema` is already `.optional()`** (`events/org.ts:7`). Writing `meta: EventMetaSchema.optional()` as
   the card does is harmless; `meta: EventMetaSchema` (as `PlatformAnalyticsSettingChanged` has it) is the same thing.
   Either is fine. Use the card's spelling so the event text matches the design reference.
5. **Audit rows.** `apps/server/src/projections/platform-audit.ts`: `always(fn)` writes one row per event, keyed by
   `seq` (`ON CONFLICT (seq) DO NOTHING`, so a rebuild re-derives the same rows). `write()` takes the actor from the
   stored event, not from the payload: `actor_kind = 'system'` and `actor_user_id = null` unless `e.actor.kind ===
   'user'`. The list (`GET /api/platform/audit` -> `auditLog`, `commands/platform.ts:122`) joins `users` on
   `actor_user_id` and the page shows `actorName ?? actorKind`; the audit mail shows "The system" for `actor_kind
   = 'system'`. So "a non-null `by` is shown as that user" happens through the actor (`userActor(by)`), as on every other
   row, and a system change shows as "system" when the cloud appends with `SYSTEM_ACTOR`.
6. **Exports the cloud needs.** The cloud's blog writer (`guildwise-cloud/server/src/blog-writer/index.ts`) appends
   `BlogWriterSettingsChanged` with `userActor` imported from `@aom/server/commands/common.ts`, a **local**
   `const adminScope = { orgId: null, projectId: null, audience: 'admin' } as const` and a raw stream string. The cloud
   already imports `SYSTEM_ACTOR` from the same module (`orgs/licensing.ts`). `@aom/server` has no barrel; its
   `package.json` exports `./*` -> `./src/*`. So the cloud can already do everything it needs. The only gap against the
   card's wording ("adminScope ... from @aom/server") is that `adminScope` is not exported anywhere in the core: there
   are 12 identical local copies (`blog.ts`, `blog-manual.ts`, `blog-cover.ts`, `video-posts.ts`, `social.ts`, ...).
7. **Streams.** `packages/shared/src/ids.ts` has `streamId.platformSettings()` (GWP-155) and
   `streamId.platformSecurity()`; the cloud uses a raw `'blog-settings'` string. A `streamId.analyticsReporting()`
   entry is optional but keeps the stream name in one place in the core.
8. **The cloud helper already exists.** On the GWP-152 branch, `server/src/analytics/audit.ts` has
   `recordGaChange(ctx, by: string | null, change: GaChange[], propertyId?: string | null)`. It returns early on an
   empty list, and its `GaChange` union is the same six values. Once this card merges and the cloud bumps its core,
   only the body of that function changes.
9. **No other enumerations.** `packages/shared/test/security-contracts.test.ts` and `events.test.ts` check that
   listed types are present; they do not check an exact count. No web, schedule-trigger or event-catalogue list has to
   change. `docs/ARCHITECTURE.md` section 5.2 does not list GWP-155's event either; the event is documented in the
   section 28 paragraph (line 2293), and this one goes next to it.

## Options

**`adminScope` export.**

- (a) Export nothing new. The cloud keeps its local copy, as it does for the blog writer. This has the smallest diff, but
  it does not meet the card's "from @aom/server" wording or its export check.
- (b) **Add `export const adminScope = { orgId: null, projectId: null, audience: 'admin' } as const;` to
  `apps/server/src/commands/common.ts`, next to `orgScope`/`userScope`.** It is additive, and it lives in the module the cloud
  already imports `userActor` and `SYSTEM_ACTOR` from. The 12 local copies stay as they are (the card says not to touch
  them; none of those files imports a name `adminScope` from `common.ts`, so there is no clash).
- (c) A new module just for scopes. That is a new helper location, so no.

Recommendation: **(b)**.

**Wording for a system change (by null).** The planner left this open. The design reference only says null means system.

- (a) Rely on the actor column alone (`system`). This needs the cloud to pass `SYSTEM_ACTOR`. If the actor and the payload ever
  disagree, the row text does not say so.
- (b) **Append ` (system change)` to the summary when `by === null`**, and still let the actor column show the actor.
  The row text then meets the AC on its own and the test can check it from the payload alone. The page shows
  "system · AnalyticsReportingChanged" and "Google Analytics reporting: reconnect needed (system change)". The repeated
  word is harmless.

Recommendation: **(b)**. No owner decision needed: it is wording inside the card's own requirement.

## Design

### 1. Event: `packages/shared/src/events/platform.ts`

Insert right after `PlatformAnalyticsSettingChanged`, inside `platformEvents`:

```ts
  /**
   * The cloud's Google Analytics reporting settings changed (GA4 property, OAuth client, connection). Stream
   * `analytics-reporting`; platform audit `always`. Field names only: no client ID, secret or token value can be
   * carried (`change` is a fixed list); `propertyId` is the only value and is not a secret. `by` null: a system change
   * (for example the refresh token stopped working: `reconnectNeeded`).
   */
  defineEvent(
    'AnalyticsReportingChanged',
    z.object({
      change: z
        .array(z.enum(['propertyId', 'clientId', 'clientSecretReplaced', 'connected', 'disconnected', 'reconnectNeeded']))
        .min(1),
      propertyId: z.string().regex(/^\d{1,20}$/).nullable().optional(),
      by: Id.nullable(),
      meta: EventMetaSchema.optional(),
    }),
  ),
```

The schema is final once merged (append-only history). Optionally, export the enum as
`AnalyticsReportingChangeSchema` / type `AnalyticsReportingChange` from the same file so the cloud's `GaChange` can
alias it. That is additive. If you add it, define the `z.enum` once as a `const` above `platformEvents` and use it inside.
No change to `events/index.ts` or `src/index.ts`.

### 2. Stream name (small, additive): `packages/shared/src/ids.ts`

After `platformSettings`:

```ts
  /** The cloud's Google Analytics reporting settings (audit only). */
  analyticsReporting: () => 'analytics-reporting',
```

### 3. Scope export: `apps/server/src/commands/common.ts`

After `userScope`:

```ts
/** Platform-admin events (blog, video, social, platform settings): only super admins' browsers receive them. */
export const adminScope = { orgId: null, projectId: null, audience: 'admin' } as const;
```

Do not change the local copies or any existing export.

### 4. Audit row: `apps/server/src/projections/platform-audit.ts`

Right after the `PlatformAnalyticsSettingChanged` handler (line 781):

```ts
  AnalyticsReportingChanged: always(async (_tx, e) => {
    const p = ev<'AnalyticsReportingChanged'>(e).payload;
    const words = p.change.map((c) =>
      c === 'propertyId'
        ? `property ID changed${p.propertyId ? ` to ${p.propertyId}` : ''}`
        : ANALYTICS_REPORTING_WORDS[c],
    );
    return {
      action: e.event.type,
      summary: `Google Analytics reporting: ${words.join(', ')}${p.by === null ? ' (system change)' : ''}`,
      details: { change: p.change, ...(p.propertyId !== undefined ? { propertyId: p.propertyId } : {}) },
      meta: p.meta,
    };
  }),
```

with a module-level map near `STATUS_VERB`:

```ts
const ANALYTICS_REPORTING_WORDS = {
  clientId: 'client ID changed',
  clientSecretReplaced: 'client secret replaced',
  connected: 'connected',
  disconnected: 'disconnected',
  reconnectNeeded: 'reconnect needed',
} as const;
```

Rules:
- The changes appear in the given order, joined by `', '`.
- The property ID appears only in the `propertyId` phrase, and only when it is a non-empty string. Null or absent gives
  plain "property ID changed".
- `details` holds only the enum list and the property ID, never anything else.
- Use `always`, not `byPlatform`. The event may be system-caused, and the cloud's super admin check already happened
  before the append.

Example rows:
- `['clientSecretReplaced']`, by user: "Google Analytics reporting: client secret replaced"
- `['propertyId','clientId']`, propertyId `'123456789'`: "Google Analytics reporting: property ID changed to 123456789,
  client ID changed"
- `['reconnectNeeded']`, by null: "Google Analytics reporting: reconnect needed (system change)"

### 5. How the cloud appends it (GWP-152, for reference only, not built here)

```ts
import { adminScope, SYSTEM_ACTOR, userActor } from '@aom/server/commands/common.ts';
import { streamId } from '@aom/shared';
await ctx.store.append([{
  streamId: streamId.analyticsReporting(),           // or 'analytics-reporting'
  event: { type: 'AnalyticsReportingChanged', payload: { change, by, ...(propertyId !== undefined ? { propertyId } : {}) } },
  actor: by ? userActor(by) : SYSTEM_ACTOR,
  scope: adminScope,
}]);
```

Note for GWP-152: `userActor` takes a string, so a null `by` must use `SYSTEM_ACTOR`. Otherwise the row's actor column
would not say "system".

### 6. Docs: `docs/ARCHITECTURE.md`

Add a paragraph right after the **Google Analytics settings** paragraph (section 28, line 2293). Start it with
**Google Analytics reporting audit (cloud)** and cover:
- `AnalyticsReportingChanged {change, propertyId?, by, meta?}` on stream `analytics-reporting`, defined in
  `events/platform.ts`.
- It is appended only by the cloud (Support console, GWP-152) with `adminScope` and `userActor(by)`, or `SYSTEM_ACTOR`
  when `by` is null. The core never appends or reads it.
- `change` values and their meaning. The no-secrets rule: field names only, never a client ID, client secret or token
  value; `propertyId` is the only value and is not a secret.
- It is audit only (the cloud's `platform_settings` rows are the state), so a rebuild re-derives the rows.
- The row text "Google Analytics reporting: ..." with the words above, "(system change)" for a null `by`.
- `adminScope` and `streamId.analyticsReporting()` are exported for extensions.

Do not write it in GWP-152's terms beyond "the cloud". Do not mention cards in the doc.

## Tests

**`packages/shared/test/analytics-reporting-event.test.ts`** (new). Parse through `DomainEventSchema.parse({type,
payload})` as `security-contracts.test.ts` does.
- Registered: the type is in `DomainEventSchema.options`.
- Accepts each of the six values alone; a multi-value list; `by: null`; `by` a uuid; `propertyId` absent, null,
  `'1'`, 20 digits; `meta` absent and `{ip}`.
- Rejects `change: []`; `change: ['clientSecret']`; `change` missing; `propertyId` `'abc'`, `'12a'`, `''`, 21
  digits, a number `123`; `by` missing; `by: 'not-a-uuid'`.
- No secret passes through: parse a payload with extra `clientSecret`, `clientIdValue`, `refreshToken` and `accessToken`
  keys, and check the parsed payload's keys are a subset of `['change','propertyId','by','meta']`. Also check the
  schema's `shape` keys are exactly those four.

**`apps/server/test/analytics-reporting-audit.test.ts`** (new; model it on `platform-analytics-settings.test.ts`).
Use `createTestApp()` and `t.superAdminSession()`, and append directly through `t.app.ctx.store.append` with
`adminScope`, `userActor(sa.id)` and `SYSTEM_ACTOR` imported from `../src/commands/common.ts`. This also serves as the
export check. Use `streamId.analyticsReporting()`. In `beforeEach`, clean up with `DELETE FROM platform_audit_log WHERE
action='AnalyticsReportingChanged'`.
- Append one event per change value (6 events), then `SELECT summary, actor_kind, actor_user_id, details ... ORDER BY seq`.
  Expect 6 rows with the exact texts.
- Multi-change `['propertyId','clientId']` with `propertyId:'123456789'` gives one row with the joined text and the ID.
- `['propertyId']` with propertyId null gives "property ID changed" and no " to ".
- `by: null` with `SYSTEM_ACTOR` gives `actor_kind='system'`, `actor_user_id` null, and a text ending " (system change)".
- `by: sa.id` with `userActor` gives `actor_user_id = sa.id`, and the `GET /api/platform/audit?action=AnalyticsReportingChanged` row
  has `actorName` of the super admin. This proves the row is in the list the page uses.
- Rebuild: count the rows, run `rebuildProjections(t.app.ctx.pool, t.app.ctx.store, t.clock.now())`, and check the same rows and
  texts.
- `details` holds only `change` and `propertyId`.
- An append with `change: []` is rejected by the store (expect it to throw).

## Acceptance criteria mapping

| AC | Design |
| --- | --- |
| Event defined next to GWP-155's, the four fields | Design 1 |
| Rejects empty/unknown change and bad propertyId; accepts by null, propertyId omitted | Design 1; shared test |
| No field can hold a credential | enum `change`, digits-only `propertyId`, default strip (Finding 3); shared "no secret" test |
| Registered, appendable, replayable | Finding 2; server test append and rebuild |
| One row per event, text per change, system change | Design 4; server test |
| Row in the platform audit list | Finding 5; server test GET `/api/platform/audit` |
| Cloud imports the event from `@aom/shared` and `adminScope`/`userActor` from `@aom/server`; nothing removed | Design 1, 3 (and 2); server test imports them from `commands/common.ts` |
| ARCHITECTURE.md documents it with the no-secrets rule | Design 6 |
| Typecheck, lint, shared and server suites | builder runs `pnpm -r typecheck`, lint, and the shared and server unit suites |

## Risks

- **History is final.** After merge the shape cannot change except by adding optional fields. The shape matches the
  design reference and the ledger, so the risk is low.
- **Actor and payload mismatch** (cloud passes `userActor` with a null `by`). This is impossible by type: `userActor`
  takes a string. The "(system change)" suffix comes from the payload either way.
- **Server suite time.** The new server test needs the shared test database, like the GWP-155 test. Keep it to one
  `createTestApp()`.
- No migration (`platform_audit_log` exists), no new dependency, no web change.
