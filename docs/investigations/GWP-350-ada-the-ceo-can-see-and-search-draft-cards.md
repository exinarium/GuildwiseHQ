# GWP-350: Ada (the CEO) can see and search draft cards

## Question

Ada cannot act on draft cards (for example drafts made by a webhook automation) because she does not see them. What has
to change so her snapshot shows drafts, marked as drafts, and her card search finds them by reference and by title words,
without drafts counting as work in progress and without the snapshot growing past its size budget?

## Findings

### Snapshot (`apps/server/src/ceo/snapshot.ts`, `buildSnapshot`)

- Sections run in the fixed order of `SNAPSHOT_SECTIONS`; the whole text is cut hard at `MAX_CHARS = 22_000`
  (lines 361-364). `cards` is the third section, so anything added there pushes the later sections (`hr`, `ceo`)
  towards the cut. Additions must be small and capped.
- `projects` (lines 62-86) counts `queued`, `blocked` and `claimed` (shown as `active`) only. Drafts are not in any
  figure today. The only place a draft already reaches this section is `last_activity` (max `updated_at` over all the
  project's cards); that is unchanged by this card.
- `cards` (lines 88-125):
  - "Cards needing attention" excludes `done`, `cancelled` and `draft` and only lists cards in backoff, long blocked,
    long unclaimed or in rework. Drafts never match those conditions anyway; keep the exclusion.
  - "Designs held" lists `held` cards.
  - "Card titles" renders the titles of the attention list through `renderCeoData` (untrusted block).
  - There is no draft list. This is the gap.
- No landed figure exists in the snapshot; cost figures come from `shift_costs` (drafts have no shifts). HR
  recommendations come from `computeRecommendations` (agents, not cards). None of these read drafts.
- Paused projects: the attention query excludes them (`p.paused_at IS NULL`), the projects line says "do not nag, do
  not act". Drafts of paused projects should be excluded the same way.

### Search (`apps/server/src/ceo/gateway.ts`, `search`, lines 621-651)

- `in: 'cards'` runs `title ILIKE '%<q>%'` over the whole org with no status filter, newest first, `LIMIT 10`, rendered
  as `REF (status) title` inside `renderCeoData('Cards', ...)`. So drafts are already found when the query is a
  contiguous piece of the title, and the row already says `(draft)`.
- Gaps:
  1. No reference match: `aom ceo search cards "GWP-350"` finds nothing (the ref is not in the title).
  2. "Words of its title": the whole query must appear as one substring. `"webhook deploy"` does not find
     "Deploy from the webhook".
  3. The sanitising strips `%` and `_` but not `\` (the default ILIKE escape character). Harmless today, worth fixing
     while the line is touched.
- `show card <ref>` (lines 516-541) already resolves any status, drafts included, by exact ref or id. Nothing to change.

### Types and prompt

- The RPC shape is in `packages/shared/src/ceo/ipc.ts` (`CeoRpcSchema`): `search` has `in: 'desk'|'cards'|'memory'`
  and `q` (1-300 chars). No type change is needed: the snapshot is plain text and the search keeps its input.
  (The card names `packages/shared/src/api/ceo.ts`; the actual file is `ceo/ipc.ts`.)
- Ada's command help (`packages/shared/src/prompt/ceo.ts`, `CEO_CLI_HELP`, lines 8-9) describes the snapshot and
  search. One wording update there tells her drafts are listed and that search takes a REF.
- Facts used for the SQL: `projects.key` is checked `^[A-Z][A-Z0-9]{1,9}$` (migration 0004), so a card `ref` is always
  `KEY-n` in upper case (migration 0007).

### Existing actions on drafts (constraint check)

Ada can already `specify --card <REF>` (a draft) and `cancel-card`. The constraint forbids new actions; this design adds
none and does not change any action's checks (`actions2.ts:123` still refuses work actions on drafts).

## Options

| Option | Snapshot | Size | Verdict |
|---|---|---|---|
| A. Put drafts into "Cards needing attention" with `why=draft` | Mixes drafts into the work list Ada acts on | Shares the 25-row cap with real problems | No: she would read drafts as stuck work; violates "shown as drafts only" |
| B. Separate "Draft cards" block in the `cards` section, capped at 10 newest, plus an "and N more" line, titles in their own untrusted block | Clear, own heading says "not work in progress" | At most ~1.3k chars | **Recommended** |
| C. Count only (`drafts=N` per project) | Too little: no ref, so she cannot act or ask about one | Tiny | Not enough on its own |

For search:

| Option | Verdict |
|---|---|
| Keep substring, add `OR ref = $q` | Finds `GWP-350` but not "card GWP-350" or title words out of order |
| **Extract refs from the query + every word must appear in the title (AND)** | Finds by ref and by words in any order; a superset of today's results (a title containing the whole phrase contains every word), so no regression. **Recommended** |
| Full-text search (`to_tsvector`) | Needs an index/migration and stemming choices; out of scope for a read-only change |

## Recommendation and design

### 1. Snapshot: a capped "Draft cards" block (`apps/server/src/ceo/snapshot.ts`)

Inside `if (want('cards'))`, after the "Card titles" push (so the attention list and its titles stay first), add:

```ts
const DRAFT_CAP = 10; // next to MAX_CHARS

const drafts = await rows(
  ctx.pool,
  `SELECT c.ref, c.title, c.card_type, c.created_at, count(*) OVER () AS total
     FROM cards c JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
    WHERE c.org_id = $1 AND c.status = 'draft'
    ORDER BY c.created_at DESC LIMIT $2`,
  [orgId, DRAFT_CAP],
);
if (drafts.length) {
  const total = Number(drafts[0]!.total);
  const more = total - drafts.length;
  out.push(
    `## Draft cards (not started: not work in progress and not in the figures above; they wait to be specified)\n${drafts
      .map((c) => `${c.ref} DRAFT ${c.card_type} age=${ago(c.created_at, now)}`)
      .join('\n')}${more > 0 ? `\n...and ${more} more draft${more === 1 ? '' : 's'}: find one with \`aom ceo search cards "<words or REF>"\`` : ''}`,
  );
  out.push(renderCeoData('Draft card titles', drafts.map((c) => `${c.ref}: ${clip(c.title, 80)}`).join('\n')));
}
```

Decisions:
- Separate heading, every line says `DRAFT`; drafts never enter the attention list, `why=` or the projects counts.
- Omit the block entirely when there are no drafts (no "none" line), so existing snapshots without drafts are byte-for-byte
  unchanged (protects `design-before-landing`, `p3-ceo-notices` and the wake brief shape GWP-348 relies on).
- Cap 10, newest first, one query (window count for the "more" line). Worst case about 10 x 35 + 10 x 95 + headings
  = ~1.4k characters, well inside the 22k budget, and fixed no matter how many drafts exist.
- Titles only through `renderCeoData` (a title is outside text: a webhook can write anything into it), clipped to 80.
- No `id=` on the line: the ref is enough for `show card` and `specify --card`, and it saves space.
- Same project filter as the attention query (active, not paused). `section === 'cards'` returns it too.

### 2. Search: by reference and by title words (`apps/server/src/ceo/gateway.ts`, `search`)

Replace the `in === 'cards'` branch:

```ts
if (rpc.in === 'cards') {
  const refs = [...new Set((rpc.q.match(/\b[A-Za-z][A-Za-z0-9]{1,9}-\d+\b/g) ?? []).map((r) => r.toUpperCase()))].slice(0, 10);
  const words = rpc.q
    .split(/\s+/)
    .map((w) => w.replace(/[%_\\]/g, ''))
    .filter(Boolean)
    .slice(0, 8)
    .map((w) => `%${w}%`);
  if (!refs.length && !words.length) return 'no cards match';
  const c = await rows(
    ctx.pool,
    `SELECT ref, id, status, title FROM cards
      WHERE org_id = $1
        AND (ref = ANY($2::text[]) OR (cardinality($3::text[]) > 0 AND title ILIKE ALL ($3::text[])))
      ORDER BY (ref = ANY($2::text[])) DESC, updated_at DESC LIMIT 10`,
    [orgId, refs, words],
  );
  return c.length
    ? renderCeoData('Cards', c.map((x) => `${x.ref} (${x.status}) ${x.title}`).join('\n'))
    : 'no cards match';
}
```

Decisions:
- A ref anywhere in the query matches exactly (upper-cased; refs are always upper case). Ref hits sort first.
- Title: every word must appear (any order, case-insensitive). A query that is only a ref ("GWP-350") also tries the
  title words, which is harmless (OR).
- Trap: `x ILIKE ALL ('{}')` is TRUE in Postgres. The `cardinality(...) > 0` guard (and the early return) prevent an
  all-punctuation query such as `"%%"` from matching every card.
- Status is already printed: a draft shows as `GWP-n (draft) title`. Keep `LIMIT 10`, keep `renderCeoData`.
- Desk and memory search are unchanged.

### 3. Help text (`packages/shared/src/prompt/ceo.ts`, `CEO_CLI_HELP` lines 8-9)

- Snapshot line: `(projects, cards needing attention, draft cards, agents, workstations, desk, signals, costs)`.
- Search line: `aom ceo search desk|cards|memory "<q>"` -> add `(cards: title words or a REF such as GWP-12)`.

Check that no test pins the exact help text (`grep -rn "cards needing attention" packages apps`); none was found.

### Files to change

| File | Change |
|---|---|
| `apps/server/src/ceo/snapshot.ts` | `DRAFT_CAP`, draft query, "Draft cards" block + "Draft card titles" untrusted block |
| `apps/server/src/ceo/gateway.ts` | `search` cards branch: ref extraction, word AND match, `\` stripped, empty-array guard |
| `packages/shared/src/prompt/ceo.ts` | Two wording updates in `CEO_CLI_HELP` |
| `apps/server/test/ceo-drafts.test.ts` (new) | Server tests below |

No migration, no shared type change, no web change, no change to how other roles see drafts.

## Tests (builder, server unit/integration under vitest)

New file `apps/server/test/ceo-drafts.test.ts`, set up like `ceo-memory.test.ts` (`createWorld`, `connectRunner({
capabilities: ['ceo:1'] })`, `appoint`, `graduate`, `wakeNow`, `startCeoShift`, `ceo(...)`). A draft is created with
`POST /api/cards { projectId, title, cardType: 'feature' }` (see `cards.test.ts`: it returns `status: 'draft'`). The org
id comes from `SELECT org_id FROM projects WHERE id=$1` as in `design-before-landing.test.ts`; call
`buildSnapshot(w.t.app.ctx, orgId)` directly.

1. Snapshot shows a draft: create "Webhook deploy failure"; the snapshot contains `## Draft cards`, a line
   `${ref} DRAFT feature`, and the title inside the "Draft card titles" untrusted block; the ref does not appear in
   "Cards needing attention".
2. Figures unchanged: take the projects line's `queued=`, `blocked=`, `active=` and `spend=` values and the
   "Cards needing attention" block before and after creating three drafts; they are equal.
3. Cap: create 14 drafts; the block has exactly 10 `DRAFT` lines (the newest 10) and `...and 4 more drafts`; the
   whole `buildSnapshot(..., 'cards')` length grows by less than 2,000 characters compared with no drafts.
4. No drafts: with none, the text has no `## Draft cards` heading.
5. Paused project: a draft in a paused project is not listed.
6. Search by ref: `{ op: 'search', in: 'cards', q: ref }`, `q: ref.toLowerCase()` and `q: \`card ${ref}\`` each return
   `${ref} (draft)`.
7. Search by words: `q: 'failure webhook'` (out of order, different case) finds the draft; `q: 'webhook nothing'`
   does not.
8. Search guard: `q: '%%'` returns `no cards match` (does not list every card).

Regression: run `apps/server/test/design-before-landing.test.ts`, `p3-ceo-notices.test.ts`, `ceo-memory.test.ts` and
`cards.test.ts`, one file at a time with a timeout.

E2E (tester, not the builder): the card's plan "create a draft through a webhook and ask Ada about it by reference" is
new E2E work; no existing spec needs changing.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| A draft card in a project Ada oversees appears in her snapshot, marked as a draft | Section 1: "Draft cards" block, every line `DRAFT`; tests 1, 5 |
| Search finds a draft by its reference and by words of its title | Section 2: ref extraction + word AND match; tests 6, 7 |
| Drafts do not change in-progress, landed, cost or recommendation figures | Drafts stay out of the projects counts, the attention list, costs and HR; block is separate; test 2 |
| Snapshot stays within its size limits with many drafts | Cap 10 + "and N more" line, titles clipped to 80; test 3 |

## Risks

- Wake brief shape (GWP-348 touches the wake path): the block is only added when drafts exist and does not change any
  existing line, so the existing shape is kept.
- The block sits before `shifts` … `ceo`, so it uses part of the 22k budget ahead of them; the fixed ~1.4k worst case is
  small. If the snapshot is already near the cut in a large org, the last section loses at most that much; the existing
  "[...cut: ask for a section with --section]" note still applies.
- Search results widen slightly (word AND instead of a phrase): always a superset of today's results, still capped at 10.
- Webhook-made titles are untrusted: they appear only inside `renderCeoData` blocks.
