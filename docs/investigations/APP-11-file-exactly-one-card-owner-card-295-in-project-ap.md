# Design: ready-made connections for n8n, Zapier and IFTTT

Status: design only. Nothing in this document is built, registered, paid for or published. Every step that costs
money, needs an account in the owner's name or makes something public is marked **owner action** and is only
described.

## The question

People want to connect Guildwise HQ to n8n, Zapier and IFTTT without building both sides by hand. Today:

- an automation can send a signed webhook to any public address (`apps/server/src/commands/schedule-actions.ts`,
  `apps/server/src/webhooks/outbound-http.ts`);
- an automation can start when its private address is called (`POST /api/hooks/:id[/:secret]`,
  `apps/server/src/routes/hooks.ts`);
- the public API `/api/v1` has scoped organization keys, an event feed, a live stream and webhook subscriptions
  (`docs/api/README.md`, `docs/api/events.md`).

Wanted: one ready-made app or node per service, built only on the public API and its webhooks, with no second set of
rules on the server. Triggers: card created, card reached a stage, card done, something needs a decision on the Desk,
a phase completed. Actions: create a draft card, add a comment, send a request to the intake, ask Ada. Connecting: a
limited, revocable key and one tile per service on the Integrations page. Text that comes in is information, never an
instruction; cards that come in start as drafts.

## Summary of the answer

- **Four of five triggers exist today** as public events; **"a phase completed" is missing** from the public
  catalogue (the internal `PhaseCompleted` event exists and automations can already trigger on it).
- **Three of four actions exist today** (`POST /api/v1/cards`, `POST /api/v1/cards/{card}/comments`,
  `POST /api/v1/ada/messages`). **"Send a request to the intake" has no public route**: the BA intake
  (`POST /api/intakes`) is a web-session route for Owners and Admins. The closest public route is
  `POST /api/v1/projects/{projectId}/backlog` (`backlog:write`), which is the recommended first mapping.
- **"Cards that come in start as drafts" is not enforced for keys today.** A key that sends `"specify": true` on
  `POST /api/v1/cards` gets a specified card when the required fields are present. The server must enforce it per key
  (card 1 below), the same rule incoming webhooks already follow (`hook.allowQueued`).
- **"Text is information" is already enforced** on every write a key makes (outside marks, untrusted blocks, no
  @mention effects, Ada's untrusted wake). The connectors add nothing to it and must not try to.
- **n8n first**: it runs on the same machine for tests, its self-hosted users can install an unverified community node
  from npm without any review, and it reaches a self-hosted Guildwise on the same network by polling the event feed.
  **Zapier second** (private, invite-only integration first; public listing later). **IFTTT last, parked**: it needs
  an OAuth2 authorization server or a hosted shim service that Guildwise does not have.
- **Code lives outside this repository**: one repository per service (MIT for n8n, because n8n verification requires
  MIT while this repository is Apache-2.0). The core only gains generic, service-free changes (a drafts-only key
  option, a `phase.completed` event, a private-host allow-list, org-level tiles).

## 1. Triggers

Event catalogue: `packages/shared/src/public-api/events.ts` (`PUBLIC_EVENT_TYPES`, `PUBLIC_EVENT_DATA`, mapper
`toPublicEvent`). Delivery: `GET /api/v1/events` (replay by `after`, 7 days), `GET /api/v1/events/stream` (SSE) and
`POST /api/v1/webhooks` (signed push), routes in `apps/server/src/routes/public-api-events.ts`, implementation in
`apps/server/src/public-api/events/` (`feed.ts`, `webhooks.ts`, `webhook-delivery-jobs.ts`, `replay-floor.ts`).

| Trigger | Public event today | Internal source (mapper) | Payload the connector filters on | Status |
| --- | --- | --- | --- | --- |
| Card created | `card.created` | `CardCreated` | `title`, `stage`, `status`, `repoId`; `subject.ref` | exists |
| Card reached a stage | `card.moved` | `CardMovedByManager` and `StageCompleted` (both map to `card.moved`) | `fromStage`, `toStage`, `status` | exists; the node offers a "to stage" filter client-side |
| Card done | `card.done` | `CardFinalized` | `landed` (PR URL, merge commit or branch), `toStage` | exists |
| Something needs a decision on the Desk | `desk.item_opened` | `DeskItemCreated`, `QuestionRaised` (deduplicated by `dedupeKeyOf`) | `kind`, `subkind`, `level`, `title`, `keyMayAct` | exists; the node offers a filter on `level`/`kind` |
| A phase completed | **none** | `PhaseCompleted` (`packages/shared/src/events/phase.ts`, payload `phaseId`, `cardOutcomes`, `baTaskId`) is not in `MAPPED_INTERNAL_TYPES` | n/a | **gap** (card 2) |

Evidence for the gap: `PUBLIC_EVENT_FAMILIES` has only `card`, `desk`, `ci`, `deploy`, `ada`; `PublicSubjectSchema`
has no `phase` kind. The automations' trigger list already knows the event (`packages/shared/src/schedules/index.ts`,
id `phase_completed`, `eventType: 'PhaseCompleted'`), so only the public mapping is missing. Phases are
project-scoped (`apps/server/migrations/1303_phases.sql`, `projections/phases.ts` inserts `project_id`), so the event
fits the feed's per-project filtering.

Proposed public shape (card 2): type `phase.completed`, family `phase` read with `board:read`, subject
`{ kind: 'phase', id, ref }`, data `{ name: string, cardCount: number, doneCount: number }` (counts derived from
`cardOutcomes`; no card titles, following the "ids and summary fields only" rule of `docs/api/events.md`).

## 2. Actions

Operation table: `packages/shared/src/public-api/operations.ts` (`PUBLIC_API_OPERATIONS`); every write goes through
`registerWrite` in `apps/server/src/routes/public-api-write.ts` (scope, never-list, `Idempotency-Key`, the key's
operator user, rate class).

| Action | Route today | Handler | Status |
| --- | --- | --- | --- |
| Create a draft card | `POST /api/v1/cards` (`cards.create`) | `apps/server/src/routes/public-api/write-cards.ts` -> `createCard` (`commands/cards.ts`); the card is created in the workflow's initial stage with `status: 'draft'`; only `specify: true` moves it on | exists; **draft not enforced** (card 1) |
| Add a comment | `POST /api/v1/cards/{card}/comments` (`cards.comment`) | `write-cards.ts` -> `commentOnCard`, stored with `outside: { source: 'api_key' }`, no mention handling | exists |
| Send a request to the intake | **no public route.** `POST /api/intakes` (`apps/server/src/routes/intakes.ts`) needs a web session with role `admin`+ and starts a live BA chat (`startIntake` in `commands/intake.ts`, refuses `ba_offline`) | n/a | **gap.** Interim mapping: `POST /api/v1/projects/{projectId}/backlog` (`backlog.add`, `routes/public-api/backlog-writes.ts`), which stores an outside-marked backlog item the owner (or the BA) takes on |
| Ask Ada | `POST /api/v1/ada/messages` (`ada.message.post`), replies by polling `GET /api/v1/ada/messages` | `routes/public-api-ada.ts`; Ada takes it as an untrusted wake (`docs/api/v1-ada.md`) | exists |

On the intake gap, two options:

- **A. Backlog item (recommended now).** Works today, no server change, already outside-marked per field and carried
  into the card when it is sent to the BA (`docs/api/README.md`, trust model). The node calls it "Send a request"
  and says it lands on the backlog.
- **B. A public intake route** `POST /api/v1/intakes` with a new scope (for example `intake:start`). It would start a
  BA conversation that nobody on the caller's side can answer (the intake is a chat over the socket), spends BA time
  on every outside call, and fails whenever the BA's computer is offline. It needs an owner decision and its own
  design; listed as card 8, after the others.

## 3. Connecting: the key and the tiles

### The key today

- Created only by the organization **Owner with a step-up** (`POST /api/org/api-keys`, `apps/server/src/routes/public-api.ts`,
  `requireOrg(..., { min: 'owner' })` + `requireStepUp`); `keys.create` is on the never-list for keys themselves
  (`DENIED_ACTIONS`).
- Limited: explicit scope list (no `*`, no admin scope), `projectIds` (1..100), `cardAccess` `own` by default,
  expiry 90 days by default and at most 365, IP allow-list (`CreateOrgApiKeyRequestSchema`, `packages/shared/src/public-api/scopes.ts`).
- Revocable: `POST /api/org/api-keys/:id/revoke`; the revoke also switches off the key's webhooks in the same
  transaction and the key is refused on its next request (`docs/api/README.md`, `apps/server/src/api-keys/core.ts`).
- The web already has the key list and the webhook list (`apps/web/src/components/orgsettings/ApiKeysTab.tsx`,
  `WebhooksTab.tsx`, queries `apps/web/src/api/queries/org-api-keys.ts`).

### Scopes per trigger and action

`effectiveScopes` adds implied scopes (`cards:write` and `cards:comment` imply `board:read`, `ada:chat` implies
`ada:read`, `backlog:write` implies `backlog:read`).

| Trigger / action | Scopes the key needs | Route(s) used by the connector |
| --- | --- | --- |
| Credential check | none (any valid key) | `GET /api/v1/me` |
| Project picker in the node (optional) | `projects:read` | `GET /api/v1/projects` |
| Card created / reached a stage / done | `events:subscribe` + `board:read` | `GET /api/v1/events?types=card.created` (poll) or `POST /api/v1/webhooks` (push) |
| Needs a decision on the Desk | `events:subscribe` + `desk:read` | as above with `desk.item_opened` |
| A phase completed | `events:subscribe` + `board:read` (after card 2) | as above with `phase.completed` |
| Create a draft card | `cards:write` | `POST /api/v1/cards` |
| Add a comment | `cards:comment` | `POST /api/v1/cards/{card}/comments` |
| Send a request (intake) | `backlog:write` (option A) | `POST /api/v1/projects/{projectId}/backlog` |
| Ask Ada | `ada:chat` | `POST /api/v1/ada/messages`, `GET /api/v1/ada/messages` |

The tile offers these as check boxes, all on except the ones the owner clears, with `cardAccess: own`, the default
90-day expiry and the projects the owner picks. It never offers `desk:answer:*`, `deploy:test`, `regression:run` or
`backlog:write` edits beyond add.

### Gaps in scopes and routes

1. **Drafts are not enforced per key** (see section 4). Needs a key option, not a new scope.
2. **No `phase.completed` event** (section 1).
3. **No public intake route** (section 2; option A covers it for now).
4. `cards:write` also allows `PATCH /api/v1/cards/{card}`. With `cardAccess: own` the key can only change cards it
   created, and never stage, status or governance fields (`docs/api/v1-cards-and-comments.md`, "Not exposed"). A
   narrower `cards:create` scope was considered and is **not** recommended: it would split an existing scope for little
   gain.
5. **Zapier's reviewers need a non-expiring test account** (source below), while keys expire after at most 365 days.
   This is not a gap to fix in the core: the test key is renewed by the owner. Noted for the listing step.

### The tiles

The Integrations page today is per workstation (`apps/web/src/pages/Integrations.tsx`, `IntegrationsIndex` picks a
workstation; groups in `apps/web/src/lib/integrations.ts` are Trackers, MCP servers, Delivery; design
`docs/design/integrations-page.md`). Automation services are organization-level, not workstation-level, so the tiles
go in a new org-level group "Automation services" shown at the top of `/integrations` (above the workstation part),
visible to the Owner.

- A static catalogue in the web (`apps/web/src/lib/automation-services.ts`): `id` (`n8n`, `zapier`, `ifttt`), name,
  a short text, the docs link, `available` (only n8n at first), and the scope preset from the table above.
- Tile action "Create a key for n8n": opens the existing key dialog pre-filled (name `n8n`, `n8n 2`, ...; scopes
  preset; `cardAccess: own`; drafts-only on; projects to pick). It calls the existing `POST /api/org/api-keys`, so the
  step-up and all checks are the server's. The secret is shown once with the base URL to paste into n8n.
- The tile lists the keys of that service (matched by the name prefix the dialog gave them) with status, last used,
  expiry and a Revoke button (existing revoke route), and the webhooks those keys own.
- No server route, table or service-specific code is added for the tiles.

## 4. Safety rules

### Incoming text is information, never an instruction

Already enforced on the server for every key write; the connectors inherit it and add nothing:

- Card create and update: `outsideOf(key, body)` in `routes/public-api/write-cards.ts` marks the written fields as
  outside content; agents see them inside an untrusted block labelled `API key "<name>"` (`docs/api/README.md`).
- Comments: stored with `outside: { source: 'api_key' }`, shown as "API key comment", an `@agent` starts nothing.
- Backlog items: outside mark per field, kept when the item goes to the BA.
- Ada: a key's message is an untrusted wake; it never becomes a memory, correction, standing order or task; owner-only
  matters stay recommendations; fields such as `asOwner`, `remember`, `standingOrder` are refused 403 `never_by_key`
  (`docs/api/v1-ada.md`, `ADA_AUTHORITY_FIELDS`).
- The connector's job: send user text only in those text fields, never try an authority field, and say in its
  README that text from a workflow reaches Guildwise as outside information.

### Cards created through a connector start as drafts

Not enforced today. `createCardIn` (`apps/server/src/commands/cards.ts`) creates the card with `status: 'draft'` and
then specifies it when `req.specify` is true and nothing required is missing; `toInternalCreate` passes `specify`
through from the public body (`packages/shared/src/public-api/cards.ts`). A connector that simply never sends
`specify` is not enough: the key can be copied out of a workflow and used with curl.

Design (card 1), the same rule incoming webhooks already follow (`schedule-actions.ts`: a hook card is a draft unless
the Owner allowed `allowQueued`):

- New key attribute `cardStart: 'draft' | 'may_specify'`, in `CreateOrgApiKeyRequestSchema` (default `draft`) and
  `OrgApiKeyDto`; stored on the key row; migration sets **existing keys to `may_specify`** so nothing changes for
  them.
- In `cards.create` (`write-cards.ts`): when the key's `cardStart` is `draft` and the body has `specify: true`, answer
  403 with a new code `drafts_only` ("this key creates draft cards only; a person specifies them in Guildwise") and
  change nothing. Refuse rather than silently ignore, so a caller learns the rule.
- The key dialog shows "Cards this key creates stay drafts" (on by default; the tile cannot turn it off).
- No other route can move a draft: moving, starting and cancelling have no public route
  (`docs/api/v1-cards-and-comments.md`), `PATCH` refuses `stage`/`status`. Ada with `intent: act` acts under her own
  rules, not the key's authority (she may pick up a draft as she would any draft; that is her normal job, not the
  key's).

## 5. Which service first

1. **n8n first.**
   - Runs on the same computer for tests (`npx n8n` or an npm install; no account), so the whole loop is testable
     without any service account.
   - Self-hosted n8n installs an **unverified community node from npm without review** (n8n docs: unverified nodes
     "aren't available on n8n cloud and require self-hosting"), so a usable node ships without n8n's approval.
   - Reaches a self-hosted Guildwise on the same network by polling `GET /api/v1/events`: no inbound exposure needed.
   - Its node model (a credential, a polling/webhook trigger node, an action node) maps one to one onto the routes.
2. **Zapier second.** A private (invite-only) integration is free, needs no review and can stay private
   indefinitely; Zapier's REST hooks map onto `POST/DELETE /api/v1/webhooks`. But Zapier always calls in from the
   internet, so it serves only an internet-reachable Guildwise (Guildwise Cloud, or a self-hosted one with a public
   address), and it needs a Zapier developer account in the owner's name.
3. **IFTTT last, parked.** A user-data service on IFTTT needs OAuth2 (authorization code flow), IFTTT-specific
   endpoints (`/ifttt/v1/status`, `/triggers/{slug}`, `/actions/{slug}`), a realtime notify call to
   `realtime.ifttt.com`, at least twelve published Applets and brand assets. Guildwise has no OAuth2 authorization
   server for organization keys, so it needs either that (a large core change) or a separately hosted shim that holds
   keys, which is public infrastructure with costs. Recommended: put it on the backlog until there is demand.

## 6. What each service requires before a public listing

All of it is **owner action**; this design does not do any of it.

### n8n (verified community node, shown in the nodes panel and on n8n Cloud)

- Package name `n8n-nodes-…` or `@scope/n8n-nodes-…`, keyword `n8n-community-node-package`, nodes and credentials
  listed in the `n8n` attribute of `package.json`; published to **npm** (needs an npm account/organization: owner
  action). Source: <https://docs.n8n.io/integrations/community-nodes/build-community-nodes/>
- Verification: licence **MIT**, **no runtime dependencies**, no environment variable or file access, **one service
  per package** (a trigger node for the same service allowed), a **public GitHub repository** whose URL and author
  match npm, **published from GitHub Actions with a provenance statement** (required for all community nodes since
  1 May 2026), README in English with usage, example workflows and authentication.
  Source: <https://docs.n8n.io/integrations/creating-nodes/build/reference/verification-guidelines>
- Review: submitted through the n8n Creator Portal (creators.n8n.io); can take up to four weeks; n8n may refuse nodes
  that compete with its paid features. No fee is mentioned. Source: build-community-nodes page above.
- Install without verification: self-hosted only, from npm (GUI, CLI or environment bootstrap).
  Source: <https://docs.n8n.io/integrations/community-nodes/installation/>
- Who maintains: the publisher (the owner) keeps the npm package, the repository and compatibility with new n8n
  versions; n8n only vets verified nodes.
- Licence of n8n itself: the Sustainable Use License (fair-code) allows internal and local use such as testing.

### Zapier (public integration in the App Directory)

- Building and publishing are free; private integrations can stay invite-only indefinitely (up to 100 admins and
  collaborators, invitations by e-mail to 200 users). Every integration starts private.
  Source: <https://docs.zapier.com/platform/quickstart/private-vs-public-integrations>
- Public requirements: the builder must work for or be contracted by the company owning the API, with an admin on a
  company e-mail domain; the app must be fully public (not beta or invite-only); documented production API; a
  **non-expiring test account** shared with `integration-testing@zapier.com`; every test Zap turned on with at least one
  successful run; English text; Zapier reviews and may reject or remove at its discretion; the Platform Agreement and
  Terms of Service apply. Source: <https://docs.zapier.com/platform/publish/integration-publishing-requirements>
- Who maintains: the publisher; compliance with the terms is the publisher's responsibility, and Zapier support uses
  the test account to troubleshoot after publication.

### IFTTT (published service)

- Developer account "with your organization's name"; build the service on the Platform dashboard with a compatibility
  layer ("shim app") or IFTTT-specific endpoints; up to 25 preview testers; submit for review (up to a week); a
  pre-launch form and date; **at least twelve published Applets**; the auth flow must mention IFTTT with a consent
  message; a non-personal support e-mail; logo as a white vector on transparent background.
  Source: <https://ifttt.ai/docs/process_overview> (moved from ifttt.com/docs/process_overview)
- Protocol: OAuth2 authorization code flow for user data, or a single service key for non-authenticated services;
  endpoints under `/ifttt/v1`; Realtime API `POST https://realtime.ifttt.com/v1/notifications`.
  Source: <https://ifttt.ai/docs/api_reference>
- Cost: IFTTT's process page says publishing is free; its plans page links Platform access to paid tiers and third
  party sites quote partner prices. Unclear; confirm with IFTTT before any commitment.
  Sources: <https://ifttt.com/platform>, <https://ifttt.com/plans>
- Who maintains: the publisher, including the support address and keeping the auth and endpoint tests passing.

## 7. Self-hosted Guildwise that the internet cannot reach

| Setup | Triggers | Actions |
| --- | --- | --- |
| Self-hosted n8n on the same network (or the same computer) | **Works by polling** `GET /api/v1/events` (outbound from n8n). Webhook push from Guildwise to n8n is **refused** today: the n8n address is private and `assertWebhookUrl`/`assertResolvesPublic` refuse private hosts unless `AOM_WEBHOOK_ALLOW_PRIVATE` is on, which is global, also allows plain http and is documented for tests only (`docs/ARCHITECTURE.md`). Card 5 adds a narrow allow-list. | **Works** (n8n calls `/api/v1` on the LAN). |
| n8n Cloud (or any internet n8n) | Polling **does not work** (n8n cannot reach Guildwise). Push **works** if Guildwise may make outbound https calls: a webhook subscription to the n8n Webhook node's public URL (a plain n8n Webhook node with signature check, not the Guildwise node). | **Do not work** (n8n cannot reach Guildwise). |
| Zapier (cloud only) | REST hooks and polling **do not work** (Zapier must call in to subscribe or poll). A Guildwise webhook to a Zapier "Catch Hook" URL works outbound, without the Guildwise app. | **Do not work**. |
| IFTTT (cloud only) | **Do not work** (IFTTT polls the service). | **Do not work**. |
| Guildwise Cloud or a self-hosted Guildwise with a public https address | All work (poll or push). | All work. |

Limits the connectors must respect either way: the event feed keeps 7 days (`410 replay_window_passed` beyond it,
`replay-floor.ts`), the stream allows 2 connections per key for 1 hour, a key has at most 10 webhooks
(`PUBLIC_WEBHOOK_MAX_PER_KEY`), writes are 30/min and 500/h per key, Ada 20 messages/h per key.

## 8. Where the code lives

- **Not in the core.** `apps/server` and `apps/web` gain only generic changes that any API client benefits from:
  the drafts-only key option (card 1), the `phase.completed` event (card 2), the org-level tiles that create ordinary
  keys (card 4), and the private-host allow-list (card 5). None of them names n8n, Zapier or IFTTT on the server; the
  only service names are in the web's static tile catalogue.
- **One repository per service**, separate from GuildwiseHQ:
  - `guildwise-n8n-nodes` (npm package `n8n-nodes-guildwise` or a scoped name): **MIT** (required for n8n
    verification; GuildwiseHQ is Apache-2.0), no runtime dependencies (n8n's `httpRequestWithAuthentication` helper
    only), TypeScript, built with `@n8n/node-cli`.
  - `guildwise-zapier` (Zapier Platform CLI app, `zapier-platform-core`), later.
  - IFTTT: none until the parked decision changes.
- Why not a workspace package in this repository: the n8n rules want a public repository matching the npm package
  with its own GitHub Actions provenance, an MIT licence and no dependencies; a monorepo package would drag the
  core's licence, CI and release rhythm into it. The connectors read the API contract from `docs/api/openapi.json`,
  which is generated from the operation table and kept correct by `apps/server/test/public-api-openapi.test.ts`.
- **Owner action**: create the repositories (and add them as project repositories) before the connector cards can
  be built.

### n8n node shape (for the builder of card 3)

- Credential `guildwiseApi`: base URL + key (`Authorization: Bearer gwo_…`); test request `GET /api/v1/me`.
- `Guildwise Trigger` (polling): options "Card created", "Card reached a stage" (stage filter), "Card done",
  "Needs a decision on the Desk" (level/kind filter), "Phase completed" (after card 2); project filter. Keeps the last
  `seq` in the workflow's static data; first run starts at the newest event (no backlog flood); on 410
  `replay_window_passed` it restarts at the newest event and reports it once. Deduplicates by event `id`.
- `Guildwise` (actions): Create draft card (project, title, description, acceptance criteria, optional repo and
  priority; never sends `specify`), Add comment (card ref or id, text), Send a request (project, title, description:
  backlog item), Ask Ada (text, optional card/project subject, `intent: chat` by default, `act` as an option), and
  "Get Ada's replies" (list since a message id).
- Every write sends `Idempotency-Key: n8n-<executionId>-<nodeName>-<itemIndex>` so an n8n retry does not act twice.
- Errors: surface the API's `error.code` and `message` unchanged (403 `insufficient_scope`, `drafts_only`, 409s).

## 9. Testing without service accounts

- **n8n on the same machine.** n8n installs from npm (DevOps installs it into the tool folder; no Docker, see
  `docs/investigations/GWP-1-run-environments-can-never-use-docker-the-local-ch.md`). The built node is loaded as a custom extension (`N8N_CUSTOM_EXTENSIONS` pointing at
  the package's `dist`, or `~/.n8n/custom`), so nothing is published.
- **Guildwise on the same machine**: the usual dev stack; the Owner creates a key with the n8n preset in the web.
- **Unit tests in the n8n repository** (no n8n, no Guildwise): the trigger's cursor logic, filters and 410 handling,
  and each action's request (path, body, headers, idempotency key) against a fake HTTP helper; `@n8n/node-cli lint`.
- **Local end-to-end check** (tester stage, listed for the testers, not run by builders): import example workflows
  (`examples/*.json` in the n8n repository) with `n8n import:workflow`, run them with `n8n execute`, and assert in
  Guildwise: a draft card exists with the outside mark; a comment shows as "API key comment"; a backlog item exists;
  an Ada message is stored; a card move shows up in the trigger output. Then revoke the key and see the next call
  refused with 401 `key_revoked`.
- **Core tests** in GuildwiseHQ for cards 1, 2, 5 are plain server unit/integration tests next to the existing ones
  (`apps/server/test/public-api-*.test.ts`).
- **Zapier, later**: `zapier-platform-core`'s `appTester` runs the triggers and actions under jest locally against a
  local Guildwise, without logging in; `zapier push`/`validate` need the owner's account.

## 10. Proposal and follow-up cards

Build n8n on the existing API after one small safety change, then close the event gap, then the tiles; keep Zapier
private until there is a reason to list it; park IFTTT and the public intake route.

| # | Title | Repository | Scope | Acceptance criteria | Depends on |
| --- | --- | --- | --- | --- | --- |
| 1 | Keys that create draft cards only | GuildwiseHQ | `cardStart: 'draft' \| 'may_specify'` on org keys (shared schema + DTO, migration: existing keys `may_specify`, new default `draft`); `cards.create` refuses `specify: true` with 403 `drafts_only` for a draft key; key dialog check box; `docs/api/v1-cards-and-comments.md` and `openapi.json` updated | A new key's `specify: true` answers 403 `drafts_only` and creates nothing; without `specify` it creates a draft; an existing key still specifies as before; the key list shows the setting | none |
| 2 | Public event `phase.completed` | GuildwiseHQ | Family `phase` (read scope `board:read`), subject kind `phase`, data `{ name, cardCount, doneCount }`, mapper from `PhaseCompleted`, example in `PUBLIC_EVENT_EXAMPLES`, `docs/api/events.md`, `openapi.json` | Completing a phase emits one `phase.completed` in the feed, stream and webhooks, only for keys with `board:read` on that project; subscriptions accept `phase.*`; the openapi test passes | none |
| 3 | n8n community node: Guildwise trigger and actions | new `guildwise-n8n-nodes` (MIT) | Credential, polling trigger (card created, reached a stage, done, Desk decision; phase completed once 2 is merged), actions (create draft card, comment, send a request as backlog item, ask Ada, get Ada's replies), idempotency keys, README, example workflows, unit tests | Unit tests and `@n8n/node-cli lint` pass; loaded into a local n8n, each example workflow works against a local Guildwise as in section 9; no runtime dependencies; nothing published | repository created (owner action); 2 only for the phase option |
| 4 | Automation services tiles on the Integrations page | GuildwiseHQ (web only) | Org-level "Automation services" group on `/integrations`, static catalogue (n8n available; Zapier and IFTTT shown as "not yet"), pre-filled key dialog using `POST /api/org/api-keys`, per-service key list with revoke and their webhooks | The Owner creates an n8n key from the tile in one dialog (step-up asked by the server), sees it on the tile, revokes it there and the next API call with it is refused; non-owners do not see the create button | 1 |
| 5 | Allow named private hosts for webhooks on a self-hosted server | GuildwiseHQ | `AOM_WEBHOOK_ALLOW_HOSTS` (host names and CIDRs) honoured by `assertWebhookUrl` and `assertResolvesPublic` for both the public API webhooks and automation webhooks; https still required; `docs/ARCHITECTURE.md` and the self-hosting guide | A webhook to an allowed LAN host is accepted and delivered; any other private host is still refused; `AOM_WEBHOOK_ALLOW_PRIVATE` behaviour unchanged | none |
| 6 | n8n webhook trigger mode | `guildwise-n8n-nodes` | A webhook trigger that subscribes on activation (`POST /api/v1/webhooks`), unsubscribes on deactivation, verifies `x-guildwise-signature` and the 5-minute timestamp window, dedupes by event id | Activating creates one subscription, deactivating deletes it, a forged or old delivery is refused, a ping arrives | 3 (and 5 for LAN setups) |
| 7 | Make the n8n node ready for verification | `guildwise-n8n-nodes` | GitHub Actions release with npm provenance, README per n8n guidelines, version policy; the npm publish and the Creator Portal submission stay **owner actions** | The release workflow builds a provenance-ready package in a dry run; a checklist against the n8n verification guidelines is complete | 3 |
| 8 | Public intake route (owner decision first) | GuildwiseHQ | Design and, if chosen, `POST /api/v1/intakes` with a new scope, outside-marked note, behaviour when the BA is offline | Decided by the owner; if built: an outside-marked intake starts only with the new scope and answers clearly when the BA is offline | owner decision |
| 9 | Zapier private integration | new `guildwise-zapier` | Zapier Platform CLI app: API-key auth with `/me` test, REST-hook triggers on `/api/v1/webhooks` with polling fallback, the same four actions; jest tests with `appTester` against a local Guildwise; push as a **private** integration is an owner action | Tests pass locally; the app validates; nothing is made public | 1, 2; Zapier account (owner action) |
| 10 | IFTTT service (parked) | backlog | Needs OAuth2 or a hosted shim, 12 Applets and brand assets | Owner decides whether to pursue | owner decision |

Owner decisions this design leaves open:

- Create the `guildwise-n8n-nodes` repository (MIT) and later `guildwise-zapier`; choose the npm package name and
  scope.
- Whether to publish the n8n node to npm and submit it for verification (card 7 prepares, does not publish).
- Whether a public intake route is wanted (card 8) or the backlog mapping is enough.
- Whether IFTTT is pursued at all (card 10).
