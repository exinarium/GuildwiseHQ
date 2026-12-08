# GWP-155: platform settings carry the Google Analytics switch and Measurement ID

## Question

How does the core store, validate, audit and expose two new platform settings (an analytics on/off flag, default off,
and a GA4 Measurement ID, default empty) so that the Support console can edit them through
`GET|PATCH /api/platform/settings` and a server extension can read them to answer the `publicAnalytics` hook (GWP-153),
while the core on its own still emits no Google script?

## Findings

1. **Settings storage.** `platform_settings` (migration 1325) is a plain key/value table (`key text PK, value jsonb,
   updated_by, updated_at`). It is **not** a projection: it is not in `PROJECTION_TABLES`
   (`apps/server/src/projections/index.ts:216`), so `projections:rebuild` never touches it. Absent rows already mean
   "default" for every reader (`flagSetting`, `emailSetting`).
2. **Existing settings API.** `apps/server/src/routes/platform-settings.ts` guards GET and PATCH with
   `requireSuperAdmin`; PATCH validates its body with `PatchPlatformSettingsRequestSchema` through the zod type provider
   (a failure is a 400 `request validation failed: <path> <message>`, `app.ts:460`). `patchPlatformSettings` writes
   the notify flags and the e-mail addresses directly on `ctx.pool` (no transaction, no event, no audit).
3. **Audited-setting precedent.** `apps/server/src/auth/security-settings.ts setSecuritySetting` is exactly the shape
   this card needs: inside `withAppendTx` it reads the stored value, does nothing for a repeat, upserts
   `platform_settings` and appends `SecuritySettingChanged` (stream `platform-security`, scope `{orgId:null,
   projectId:null, audience:'admin'}`, actor the user, `meta` = ip/user agent from the route). The platform audit
   projection (`projections/platform-audit.ts`) writes it with `always(...)`, so the entry survives a projection
   rebuild (the audit log is rebuilt from events; the setting row stays where it is). The event is audit only; the
   table is the state. That is replay-safe: replay re-derives the audit rows and never rewrites the setting.
4. **Guard behaviour.** `requireSuperAdmin` (`auth/guards.ts:63`) answers **404** both to a signed-in non-super-admin
   and to an anonymous caller (it maps the session 401 to 404 on purpose: "the platform routes do not advertise
   themselves"). Writes also need a fresh step-up (403 `step_up_required`) and 2FA set up. The existing test
   `apps/server/test/security-settings.test.ts:107` asserts 404 for a member on GET and PATCH.
5. **Consumers.** The cloud imports core commands directly (`@aom/server/commands/platform-settings.ts` in
   `guildwise-cloud/server/src/support-commands.ts`), and its Support console parses GET/PATCH with
   `PlatformSettingsSchema` and sends **partial** PATCH bodies (only the field that changed). Core readers of
   `platformSettings`/`flagSetting` (platform-notify, platform-transfer, platform, two-factor-recovery, workstations)
   read named keys and are not affected by new keys.
6. **No Measurement ID validator exists** in `packages/shared` today. GWP-153's design puts the regex in a new server
   module `apps/server/src/analytics` (`publicAnalyticsId`, fails closed on anything not matching
   `^G-[A-Z0-9]{4,16}$`).

## Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Audit mechanism | New audit-only event + `always` projector, table stays the state (as `setSecuritySetting`) | Make `platform_settings` a projection of a new event | **A**: proven pattern, no change to how any other key is stored, no rewrite of existing rows, rebuild-safe |
| Event granularity | One event per changed field | One event per PATCH with both before/after | **Per field**: "each change of the flag or the ID produces one entry" maps 1:1; a PATCH that changes both gives two rows in one transaction |
| Flag on without a valid ID | 400 | Accept, treat as off | **400** (card's preference): the stored state never says "on" while nothing can load, so the console never shows a misleading "on". The accessor still treats on-without-valid-ID as off (defence in depth for hand-edited rows) |
| Clearing the ID while on | 400 unless the same PATCH turns the flag off | Silently turn the flag off | **400**: keeps the rule "saves nothing on error"; one PATCH `{analyticsEnabled:false, analyticsMeasurementId:''}` does both |
| Empty ID representation | `null` on GET, `''` on PATCH clears (deletes the row) | `''` on GET | **null** on GET, as `supportEmail`/`contactEmail` do; `''` on PATCH clears |
| Validator location | `packages/shared` | `apps/server/src/analytics` (GWP-153) | **shared**, and GWP-153's module imports it (one rule) |
| Accessor | Exported function next to `platformSettings` | New `ServerExtension` member / `ctx.ext` service | **Function**: the cloud already imports core commands; no interface change needed |

## Recommendation and design

### 1. Shared validator: new file `packages/shared/src/api/analytics.ts`

```ts
/** A GA4 Measurement ID (public, not a secret): `G-` and 4 to 16 upper-case letters or digits. */
export const MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,16}$/;
export const isMeasurementId = (v: unknown): v is string => typeof v === 'string' && MEASUREMENT_ID_RE.test(v);
export const MEASUREMENT_ID_MESSAGE = 'enter a Google Analytics Measurement ID like G-ABC123XYZ (G- and 4 to 16 capital letters or digits)';
/** PATCH input: trimmed; '' clears it. */
export const MeasurementIdInputSchema = z.string().max(64).trim()
  .refine((v) => v === '' || MEASUREMENT_ID_RE.test(v), MEASUREMENT_ID_MESSAGE);
```

Export it from `packages/shared/src/api/index.ts`. No case folding: `G-abc` is rejected (card AC). If GWP-153 landed its
own regex constant in `apps/server/src/analytics`, replace it with an import of `isMeasurementId` / `MEASUREMENT_ID_RE`
from `@aom/shared` (behaviour identical; GWP-153's tests must stay green).

### 2. Shared types: `packages/shared/src/api/platform-settings.ts`

```ts
// PlatformSettingsSchema: add (optional, so older servers and existing cloud test mocks still parse)
/** Google Analytics on the public pages, through a server extension. Off by default; the core alone loads nothing. */
analyticsEnabled: z.boolean().optional(),
/** The GA4 Measurement ID (G-XXXXXXXXXX). Unset: null. */
analyticsMeasurementId: z.string().max(64).nullable().optional(),

// PatchPlatformSettingsRequestSchema: add
analyticsEnabled: z.boolean().optional(),
analyticsMeasurementId: MeasurementIdInputSchema.optional(),
```

The core GET always fills both (`false`/`null` when unset). Keep the GET output schema lenient (`z.string()`, not the
regex): the accessor already hides an invalid stored value, and a strict output schema would turn a hand-edited bad row
into a 500 on the settings page.

### 3. Event: `packages/shared/src/events/platform.ts`

Append to `platformEvents` (new event; nothing existing changes):

```ts
/** A super admin changed a Google Analytics platform setting (GWP-155). Platform audit `always`. */
defineEvent('PlatformAnalyticsSettingChanged', z.object({
  key: z.enum(['analyticsEnabled', 'analyticsMeasurementId']),
  before: z.union([z.boolean(), z.string().max(64)]).nullable(),
  after: z.union([z.boolean(), z.string().max(64)]).nullable(),
  by: Id,
  meta: EventMetaSchema,
})),
```

Stream: add `platformSettings: () => 'platform-settings'` to `streamId` in `packages/shared/src/ids.ts` (it is not a
security setting; the stream id is only a label, nothing registers prefixes). Scope `{ orgId: null, projectId: null,
audience: 'admin' }`, actor `{ kind: 'user', id }`, as in `setSecuritySetting`. The Measurement ID is public, so it may
appear in the event, the audit summary and the audit mail.

### 4. Audit projector: `apps/server/src/projections/platform-audit.ts`

```ts
PlatformAnalyticsSettingChanged: always(async (_tx, e) => {
  const p = ev<'PlatformAnalyticsSettingChanged'>(e).payload;
  const summary = p.key === 'analyticsEnabled'
    ? `Google Analytics turned ${p.after ? 'on' : 'off'}`
    : p.after === null ? `Google Analytics Measurement ID cleared (was ${p.before})`
    : p.before === null ? `Google Analytics Measurement ID set to ${p.after}`
    : `Google Analytics Measurement ID changed from ${p.before} to ${p.after}`;
  return { action: e.event.type, summary, details: { key: p.key, before: p.before, after: p.after }, meta: p.meta };
}),
```

The actor is recorded by `write()` (`actor_user_id`), so the entry names who, when (event time), old and new value. No
web change is needed: the platform audit page renders `summary`. With "audit events" mail on, `auditMailTick` mails it
like any other row.

### 5. Commands: `apps/server/src/commands/platform-settings.ts`

```ts
export const ANALYTICS_KEYS = { enabled: 'analytics.enabled', measurementId: 'analytics.measurement_id' } as const;

export interface AnalyticsSettings { enabled: boolean; measurementId: string | null }

/** Stored values (absent = off / null). An ID that does not match the rule reads as null. */
export async function analyticsSettings(ctx: Ctx, db: Queryable = ctx.pool): Promise<AnalyticsSettings> {
  // one query: SELECT key, value FROM platform_settings WHERE key = ANY($1::text[])
  // enabled = value === true; measurementId = isMeasurementId(value) ? value : null
}

/**
 * For server extensions (the `publicAnalytics` hook): the Measurement ID to put on public pages, or null when analytics
 * is off or no valid ID is set. The core itself never calls this.
 */
export async function activeMeasurementId(ctx: Ctx): Promise<string | null> {
  const s = await analyticsSettings(ctx);
  return s.enabled && s.measurementId ? s.measurementId : null;
}
```

`platformSettings(ctx)` adds `analyticsEnabled` and `analyticsMeasurementId` from `analyticsSettings(ctx)`.

New internal `applyAnalyticsPatch(ctx, by, patch, meta)` called **first** in `patchPlatformSettings` (before the notify
and e-mail writes, so a 400 saves nothing); it does nothing when neither field is in the patch:

```text
withAppendTx(ctx.pool, async (tx) => {
  SELECT pg_advisory_xact_lock(hashtext('platform_settings.analytics'))   // two PATCHes cannot both pass the check
  before = analyticsSettings(ctx, tx)
  nextId      = patch.analyticsMeasurementId === undefined ? before.measurementId : (patch.analyticsMeasurementId || null)
  nextEnabled = patch.analyticsEnabled ?? before.enabled
  if (nextEnabled && !nextId) throw badRequest('analytics_id_required',
     before.enabled && patch.analyticsEnabled === undefined
       ? 'turn Google Analytics off before clearing the Measurement ID'
       : 'enter a Google Analytics Measurement ID before turning analytics on')
  if (nextId !== before.measurementId):
     nextId === null ? DELETE key : UPSERT key = JSON.stringify(nextId)
     append PlatformAnalyticsSettingChanged { key:'analyticsMeasurementId', before: before.measurementId, after: nextId }
  if (nextEnabled !== before.enabled):
     UPSERT 'analytics.enabled' = nextEnabled (store false explicitly when turned off)
     append PlatformAnalyticsSettingChanged { key:'analyticsEnabled', before: before.enabled, after: nextEnabled }
})
```

A repeat of the current value writes nothing and appends nothing (like `setSecuritySetting`). Note the rule compares
against the **read** values (an invalid stored ID reads as null), so "on" can never be saved over a bad stored ID.

Signature: `patchPlatformSettings(ctx, by, patch, meta?: EventMeta)`; the patch type gains
`analyticsEnabled?: boolean | undefined; analyticsMeasurementId?: string | undefined` (already trimmed by the schema).
Existing behaviour of `notifyNewOrgs`, `notifyAuditEvents` (including `resetAuditCursor`), `supportEmail`,
`contactEmail` and `mailOldAddresses` is unchanged; they still write without an audit entry.

### 6. Route: `apps/server/src/routes/platform-settings.ts`

Unchanged guard. PATCH passes `metaOf(req)` (ip, user agent sliced to 400; copy the helper from
`routes/security.ts:16`) as the new 4th argument. No new route, no bypass.

### 7. Core output stays unchanged

The core never calls `activeMeasurementId`. Pages only carry a tag when an extension's `publicAnalytics` hook (GWP-153)
returns an ID. The cloud (GWP-154) wires it as:

```ts
publicAnalytics: async (ctx) => { const id = await activeMeasurementId(ctx); return id ? { measurementId: id } : null; }
```

### 8. Docs

- `docs/ARCHITECTURE.md` §"Console notifications" (line ~2291): one paragraph on `analyticsEnabled` /
  `analyticsMeasurementId` (keys `analytics.enabled`, `analytics.measurement_id`), the 400 rules, the
  `PlatformAnalyticsSettingChanged` audit event.
- `docs/ARCHITECTURE.md` §40 (extensions): "`activeMeasurementId(ctx)` / `analyticsSettings(ctx)` in
  `commands/platform-settings.ts` give an extension the analytics settings for its `publicAnalytics` hook; the core
  never reads them itself." This is the "documented accessor".
- If GWP-153 added the analytics paragraph to `docs/SELF-HOSTING.md`, add one sentence: the platform settings hold the
  switch and ID, but without an extension that implements the hook nothing loads.

## Acceptance criteria mapping

| AC | Design | Test (all in a new `apps/server/test/platform-analytics-settings.test.ts`, `createTestApp`, pattern of `platform-notify.test.ts` / `security-settings.test.ts`) |
|---|---|---|
| GET defaults | §5 `platformSettings` reads absent keys as false/null | fresh app, super admin GET -> `analyticsEnabled:false, analyticsMeasurementId:null` |
| Valid round trip | §5 patch | PATCH `{analyticsMeasurementId:'  G-ABC123XYZ ', analyticsEnabled:true}` -> 200, GET returns `G-ABC123XYZ`/true (trim proven) |
| Invalid IDs 400, nothing saved | §1 schema, §5 rule checked before any write | for `UA-12345-1`, `G-abc`, `G-123`, `G-ABCDEFGHIJKLMNOPQ` (17): 400 and GET unchanged; `{analyticsMeasurementId:'', analyticsEnabled:true}` on a fresh state -> 400 `analytics_id_required`; `{analyticsEnabled:true}` with no ID -> 400; with ID set and on, `{analyticsMeasurementId:''}` -> 400 and still on; `{analyticsEnabled:false, analyticsMeasurementId:''}` -> 200 clears both; a PATCH with a valid `supportEmail` plus an invalid analytics combination saves neither (support address unchanged) |
| Non-super-admin / anonymous | §6 existing guard | member session GET and PATCH -> 404; no cookie GET and PATCH -> 404 (see "Deviation" below); stale super-admin session PATCH -> 403 `step_up_required` and nothing saved |
| One audit entry per change | §3, §4, §5 | `SELECT summary, actor_user_id, details FROM platform_audit_log WHERE action='PlatformAnalyticsSettingChanged'`: set ID -> 1 row (before null, after ID); turn on -> 1 row; PATCH both changed -> 2 rows; repeat PATCH of the same values -> 0 new rows; change ID G-A -> G-B -> row with both values; actor = the super admin |
| Accessor | §5 `analyticsSettings`, `activeMeasurementId` | fresh: `{enabled:false, measurementId:null}` and `activeMeasurementId` null; after on + ID -> the ID; ID set but off -> null; hand-insert `analytics.enabled=true` with `analytics.measurement_id='"bad"'` -> null |
| No Google tag in core | §7 | plain core (no extensions), analytics **on with a valid ID**: GET `/blog`, a published post, `/releases` (and a release page if the fixture helper exists), `/` -> body contains none of `googletagmanager`, `/assets/analytics.js`, the ID; `content-security-policy` has no google host. Second app with a tiny test extension whose `publicAnalytics` returns `activeMeasurementId`: flag off -> no tag; on -> tag present (proves the wiring; uses GWP-153's hook). Existing `platform-notify.test.ts` and the R17-7 address-change test in `platform-least-privilege.test.ts` still pass |
| Replay / restart | §3 audit-only event, table untouched | seed old-style rows by SQL (`support_email`, `notify_new_orgs`) -> GET shows them plus analytics false/null; make two analytics changes; count audit rows; `rebuildProjections(pool, store, now)` (as `forms.test.ts:167`) -> same settings, same audit rows for the new action; `createTestApp({ reset: false })` on the same database (restart) -> same GET |

Shared unit test (`packages/shared/test/analytics-id.test.ts`): `isMeasurementId` / `MeasurementIdInputSchema` accept
`G-ABC123XYZ`, `G-ABCD`, 16-char body, trimmed input, `''`; reject `UA-12345-1`, `G-abc`, `G-123`, 17-char body,
`g-ABC123`, `G-ABC 123`.

## Deviation from the card: anonymous gets 404, not 401

Requirement 4 says anonymous gets 401, but also "using the existing guards (no new bypass)" and allows "the route's
existing not-found response". `requireSuperAdmin` deliberately answers 404 to anonymous callers on every platform route
(so the platform area does not advertise itself). Changing that for one route would leak the route's existence and
diverge from every other platform route. Recommendation: keep the guard; the tests assert 404 for anonymous and for a
member, and assert that nothing is returned or saved. If the owner insists on 401, it is a one-line change in the
route (catch `requireSession` first), but I recommend against it.

## Assumptions about unlanded dependencies (GWP-153)

1. GWP-153 adds an optional `publicAnalytics?(ctx: Ctx): Promise<{ measurementId: string } | null>` to
   `ServerExtension`, called per request on public pages only. If its shape differs (e.g. no `ctx`, a sync return),
   only the wiring example in §7 and the "with extension" render test change; this card's accessor stays.
2. GWP-153 keeps its own Measurement ID regex in `apps/server/src/analytics` (not in `packages/shared`). If it already
   put a validator in `packages/shared`, reuse it instead of creating `api/analytics.ts` (same rule, so no behaviour
   change).
3. GWP-153 renders nothing and keeps headers byte-identical when no extension implements the hook. The "core emits
   nothing" test relies on that; if it is wrong, this card's render test fails and shows it.
4. GWP-153 serves `/assets/analytics.js` and marks tags with `data-measurement-id`; the "no tag" assertions search for
   `googletagmanager`, `analytics.js` and the ID, which hold whatever the exact markup is.

## Risks

- **Partial save on mixed PATCH**: the existing notify/e-mail writes are not transactional. Running the analytics step
  first (and throwing before any write) is what makes "saves nothing" hold; keep that order.
- **Race on the cross-field rule**: two concurrent PATCHes (one turning on, one clearing the ID) could both pass a check
  done outside a transaction; the advisory lock plus reads inside the transaction prevents it.
- **Cloud schema parsing**: making the new GET fields `.optional()` keeps the cloud web tests (mocked GET bodies without
  the fields) and older servers working.
- **Size**: about 150-200 changed lines plus tests; not large.

## Aside (not in scope)

`platform-audit.ts` labels `SecuritySettingChanged` for `refuseLegacyTwoFactor` as "Require two-factor login" (the
ternary only knows two keys). Worth a small follow-up; do not change it in this card.
