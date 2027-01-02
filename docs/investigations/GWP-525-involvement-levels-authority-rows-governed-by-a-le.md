# GWP-525 Authority rows governed by an involvement level: design

Part 1 of card 19 (GWP-491). Target branch `development`. Areas: `packages/shared`, `apps/server`, `apps/web`.

## Question

On the CEO Authority tab, rows whose value the owner's involvement level sets must show "Set by your involvement level",
be read-only, and link to the switch. The server must refuse a save that changes such a row. Which rows are governed
must come from the one involvement model in `packages/shared`, not from a list in the web app.

## Findings

1. **The overlay is the only source of truth.** `applyInvolvement(p)` (`packages/shared/src/ceo/involvement.ts:160`)
   turns the stored policy into the effective one. It is the identity for Hands-on with every switch at "Ask me"
   (`isDefaultHandsOn`). Otherwise it writes:
   - classes: `card.approve_step` (design approval / level), `card.cancel`, `agent.retire`, `devops.approve`
     (`INVOLVEMENT_CLASS_KIND`), and at Check-ins / Hands-off also `ci.fix_card` and `delivery.pin_bump`;
   - desk keys: `approval:definition`, `alert:recipe_approval`, `alert:deploy_release` (`INVOLVEMENT_DESK_KIND`);
   - reserved keys: `finalize_merge`, `definition_approval` (switch), `completion_action`, `outbound`, `taste_rules`
     (level only).
   - It never writes a class or desk key the owner stored as `never` (`setClass` / `setDesk` skip it), and never an
     always-yours key.
   Note: as soon as any switch differs from the default (even at Hands-on), *all* of these rows are written, also the
   level-only reserved keys (set to "off" at Hands-on).
2. **Stored is not effective.** The Authority tab edits `q.data.policy` (stored). The GET/PUT responses already carry
   `effective` (`apps/server/src/routes/ceo.ts:107`), but the tab does not read it. A governed row today shows the stored
   text, which can differ from what Ada actually does.
3. **`INVOLVEMENT_GOVERNED_RESERVED`** (`involvement-change.ts:25`) is a hand-written mirror of the five reserved keys,
   used by `planLevelChange` to keep level-set keys out of the "Keep them?" list. It is level-independent on purpose:
   a hand delegation of `finalize_merge` made at Hands-on must not be offered as a "keep" choice (and dropped) when the
   owner moves to Hands-off. Its replacement must stay a *static* union, not the per-level set.
4. **Server save path** (`apps/server/src/ceo/commands.ts:182`, `updateCeoPolicy`): validate, keep the stored
   involvement block when none is sent, loosening and delegation checks, append. There is no version check, so a stale
   tab overwrites. Because the Authority tab sends its whole draft *including the involvement block*, a stale Authority
   tab also silently reverts a level the owner changed in Settings > Ada (tightening needs no confirmation).
5. **Reset** (`resetCeoPolicy`, line 235) starts from `DEFAULT_CEO_POLICY` and keeps only the involvement block, then
   calls `updateCeoPolicy`. With the new refusal it would be refused whenever a governed row's stored value differs from
   the default.
6. **Who else saves the policy:** Settings > Ada (`InvolvementTab.tsx`) builds every save from the saved policy with
   `setSwitch`, `setGoWith`, `planLevelChange(...).apply` — they change only `involvement` and non-governed `delegated`
   keys. First-run setup (`involvement-setup.ts`) appends directly (not via `updateCeoPolicy`) and changes only the
   involvement block. E2E specs that PUT the policy (`involvement*.spec.ts`, `operator-loop.spec.ts`,
   `ceo-document-policy.spec.ts`) change only the involvement block, `document.approve`, or `working_branch`; none
   changes a governed row. Server and web unit tests use a policy without an involvement block (Hands-on), so nothing is
   governed there. No existing spec or test needs to change.
7. **Board.** GW2-07 section 7.1 (line 243) and board `inv-04` (`docs/design/v2/GW2-07-involvement-boards.html:206`)
   are the boards for this row state (the card cites inv-01/inv-01s, which belong to the first-run step of GWP-526).
   `inv-04`: a governed row shows its value ("Decides") plus an info chip "Set by your involvement level"; the note says
   the row points to the switch with the button "Go to the switch". Hard-never rows are already not listed on the tab
   (`rows = ACTION_CLASSES.filter(c => !isHardNever(c))`) and stay that way.

## Options for "which rows are governed"

| Option | How | Verdict |
| --- | --- | --- |
| A. Rule table | Express the overlay as a list of writes; `applyInvolvement` applies the list, the new helper returns it | **Chosen.** Governed set and effective policy cannot disagree by construction |
| B. Second function + probe test | Keep `applyInvolvement`, write `involvementGovernedRows` by hand, test they agree | A second mirror list, which the brief forbids |
| C. Probe the overlay at run time | Call `applyInvolvement` with altered stored values and diff | Fragile (`never` skips, array order), slow, unclear |

## Design

### 1. Shared (`packages/shared/src/ceo/involvement.ts`)

Refactor the body of `applyInvolvement` into a list of writes, **same keys, same values, same order** (the `delegated`
array order must not change; existing `ceo-involvement.test.ts` deep-equals guard it):

```ts
export type GovernedRow =
  | { kind: 'class'; key: string; mode: CeoMode; by: InvolvementKind | 'level' }
  | { kind: 'desk'; key: string; mode: CeoMode; by: InvolvementKind | 'level' }
  | { kind: 'reserved'; key: OwnerReservedKey; on: boolean; by: InvolvementKind | 'level' };

type Write =
  | { kind: 'class' | 'desk'; key: string; value: (inv: Involvement) => { mode: CeoMode; by: ... } | null }
  | { kind: 'reserved'; key: OwnerReservedKey; value: (inv: Involvement) => { on: boolean; by: ... } | null };

// Built from INVOLVEMENT_CLASS_KIND / INVOLVEMENT_DESK_KIND, in today's order:
// card.approve_step, finalize_merge, the class map, the desk map, definition_approval,
// ci.fix_card + delivery.pin_bump (null at hands_on), completion_action, outbound, taste_rules.
const INVOLVEMENT_WRITES: readonly Write[] = [...];

/** The rows the level and switches set for this stored policy, with the value they set. Empty at default Hands-on. */
export function involvementGovernedRows(p: CeoPolicy): GovernedRow[] {
  const inv = involvementOf(p);
  if (isDefaultHandsOn(inv)) return [];
  // skip a class/desk write whose stored value is 'never' (an explicit never wins, GW2-07 7.1)
  // skip a reserved write on an ALWAYS_YOURS key (none today; keep the guard)
}

export function applyInvolvement(p: CeoPolicy): CeoPolicy {
  const rows = involvementGovernedRows(p);
  if (rows.length === 0 && isDefaultHandsOn(involvementOf(p))) return p; // identity stays `=== p`
  const e = clonePolicy(p);
  for (const r of rows) /* class: e.classes[k] = { mode }; desk: e.desk[k] = mode; reserved: add/remove */;
  return e;
}
```

Two more pure helpers next to it (one place for the comparison, used by the server and testable in shared):

```ts
/** Governed rows whose stored value differs between two stored policies (classes: mode ?? 'recommend'; desk: raw value; reserved: included or not). */
export function governedChanges(stored: CeoPolicy, next: CeoPolicy): GovernedRow[];
  // rows = involvementGovernedRows(stored) ∪ involvementGovernedRows({ ...stored, involvement: next.involvement ?? stored.involvement })
  // i.e. governed by the stored level OR by the level the same save sets, judged on the stored values.
/** `target` with every row governed in `source` copied from `source` (the stored value, not the level's). */
export function keepGovernedRows(target: CeoPolicy, source: CeoPolicy): CeoPolicy;
```

The `involvement` used for the second set is `next.involvement` only when the save carries one (the server keeps the
stored block otherwise). Evaluating "never" on the stored values means a stored `never` row stays free: the owner can
move it off `never`, after which it is governed.

`INVOLVEMENT_GOVERNED_RESERVED` (`involvement-change.ts`) becomes derived, keeping the name and meaning (static union
over every level): `INVOLVEMENT_WRITES.filter(w => w.kind === 'reserved').map(w => w.key)`. Export the derivation from
`involvement.ts` (or keep the constant in `involvement-change.ts` computed from an exported list). The existing probe
test in `involvement-change.test.ts:102` keeps passing and now guards the table.

Words (`involvement-words.ts`, `INVOLVEMENT_EXTRA`):
- `governed: 'Set by your involvement level'` (exact text),
- `governedLink: 'Go to the switch'` (board `inv-04` note),
- `resetKeepsGoverned: 'Rows set by your involvement level keep the level's value.'` (reset dialog, only when there are
  governed rows).

### 2. Server (`apps/server/src/ceo/commands.ts`)

`updateCeoPolicy`, after building `next` and before the loosening check:

```ts
const changed = governedChanges(ceo.policy, next);
if (changed.length)
  throw conflict(
    'involvement_governed',
    `These are set by your involvement level and change only in Settings > Ada: ${changed.map(rowLabel).join(', ')}.`,
  );
```

- `rowLabel`: class → `CLASS_LABEL`, reserved → `OWNER_RESERVED_LABEL`, desk → the key (`alert:recipe_approval`).
- 409 `conflict`, like `involvement_unconfirmed`: the refusal depends on the stored state. Nothing is appended (the
  throw is inside the transaction before `appendPolicyVersion`).
- `involvement-setup.ts` does not call `updateCeoPolicy` and only changes the involvement block: no change there.

`resetCeoPolicy`: after `if (kept) defaults.involvement = kept;` add
`const next = stored ? keepGovernedRows(defaults, stored) : defaults;` (load the stored policy once, it is already
loaded for `kept`). Every ungoverned row goes back to the default; governed rows keep their stored value, so the
effective (level) value is unchanged and the refusal does not fire. A reset at default Hands-on is exactly as today
(no governed rows), so `ceo-policy-reset.test.ts` stays green.

### 3. Web (`apps/web/src/components/ceo/AuthorityTab.tsx`)

- `const governed = involvementGovernedRows(saved)` from the **saved** policy (server truth), indexed by
  `${kind}:${key}`. Recomputed every render, so after a level change the refetched policy (new version, the existing
  `useCeoMutation` invalidation of `ceoKey`) shows the new set without a reload.
- **Class rows:** governed → `ModeRadios` with `value={row.mode}` (the level's value, not `draft`) and `disabled`;
  the Note cell gets `<Badge tone="info">{INVOLVEMENT_EXTRA.governed}</Badge>` and
  `<ButtonLink to="/settings/ada" size="sm" aria-label={`${X.governedLink}: ${classLabel(c)}`}>`. Keep
  `data-testid={`ceo-class-${c}`}`; add `data-governed="true"` on the `<tr>` and `data-testid="ceo-governed"` on the
  badge. The existing `CLASS_NOTE` text stays.
- **Owner-reserved rows:** governed → the status badge from `row.on` ("Delegated to the CEO" / "You decide"), the
  governed chip, and the link instead of Delegate/Take back. Keep `ceo-reserved` and the button labels for
  ungoverned rows.
- **Desk map:** list `Object.keys(draft.desk)` ∪ governed desk keys (a governed key missing from an older stored
  policy still shows, with the level's value). Governed → disabled radios with `row.mode`, chip and link.
- **Draft is never written with governed values.** The draft keeps the stored values, so a save leaves governed rows
  unchanged and passes the server check.
- **Save without the involvement block:** both `save.mutate` calls (Save and the Delegate dialog) send
  `{ ...draft, involvement: undefined }` (drop the key). The server keeps the stored block when none is sent
  (`commands.ts:199`). This stops a stale Authority tab from reverting the level and makes the server check judge
  against the current level.
- Reset dialog: append `INVOLVEMENT_EXTRA.resetKeepsGoverned` to the description when `governed.length > 0`.
- Admin (`canEdit` false): as today, everything disabled; governed rows still show the chip and link.
- Hard-never classes remain excluded from the table (no change).

### 4. What stays unchanged

Presets, `INVOLVEMENT_PRESETS`, what a level writes, `askMeKindOf`, `involvementRoute`, the Involvement tab, the setup
path, test IDs `ceo-authority`, `ceo-class-*`, `ceo-reserved`, `ceo-desk-map`, `ceo-policy-save`.

## Trade-off decided

While a level governs a row, the owner cannot set it to `never` from the Authority tab (all controls are disabled, as
the card and board require). A `never` stored before stays and is respected (the row is then not governed and stays
editable). To set `never` on such a row the owner moves the level to Hands-on first. This follows the card's
"cannot edit a row that a level overrides"; a "tighten to never" exception can be a follow-up if the owner asks.

## Risks

- **Overlay refactor** is on the policy engine's hot path. Mitigation: same order of writes; existing
  `ceo-involvement.test.ts` (Hands-on identity, presets) must pass unchanged; add an equivalence test that compares
  the new `applyInvolvement` with a frozen copy of today's body over every level × switch value × stored never/delegated
  variant (keep the frozen copy in the test file only).
- **Spurious refusals** from raw-value differences: compare class modes normalised (`?.mode ?? 'recommend'`).
- Stale tab: covered by sending no involvement block plus the server check.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| Governed row shows the label, controls disabled, link opens the switch | Web §3 (chip + `ButtonLink` to `/settings/ada`, disabled radios / no Delegate) |
| Ungoverned rows editable, save as before | Web §3 (unchanged branch), server only refuses governed changes |
| API save changing a governed row rejected, stored unchanged; ungoverned-only save succeeds | Server §2 `governedChanges` → 409 `involvement_governed` before append |
| After switching level the Authority tab shows the new governed set | Web §3, set computed from refetched `saved` each render |
| Reset keeps governed rows | Server §2 `keepGovernedRows` in `resetCeoPolicy`; effective value unchanged |
| Matches the board | `inv-04`: value + info chip "Set by your involvement level" + "Go to the switch" |

## Tests

- `packages/shared/test/ceo-involvement.test.ts` (or a new `involvement-governed.test.ts`):
  `involvementGovernedRows` per level — Hands-on default: `[]`; Check-ins: classes `card.approve_step` (decide),
  `card.cancel` (decide), `agent.retire` (recommend), `devops.approve` (decide), `ci.fix_card`, `delivery.pin_bump`;
  desk 3 keys; reserved `finalize_merge` on, `definition_approval` off, `completion_action` on, `outbound` off,
  `taste_rules` off; Hands-off: all Ada values; Hands-on with one hand-set switch: rows present, `ci.fix_card` absent.
  Stored `never` row is not governed. `applyInvolvement` equivalence test (above). `governedChanges`: governed
  change found, ungoverned change ignored, level change alone gives `[]`, change of a row governed only by the new level
  found. `keepGovernedRows` copies governed rows only.
- `packages/shared/test/involvement-change.test.ts:102`: keep, still passes against the derived list.
- `apps/server/test/ceo-authority.test.ts` or a new `involvement-governed-save.test.ts` (world org set to Check-ins via
  PUT with `confirmDelegation`): PUT changing `card.cancel` → 409 `involvement_governed`, `policy_version` unchanged;
  PUT changing `card.reprioritise` → 200; PUT changing `finalize_merge` in `delegated` → 409; reset → 200, governed
  stored values kept, ungoverned back to default; PUT without an involvement block keeps the stored level.
- `apps/web/src/test/ceo-authority.test.tsx`: policy route with `involvement: involvementPreset('check_ins')` (and the
  PUT mock merging the stored involvement): `ceo-class-card.cancel` has the chip, disabled radios with Decide checked,
  link `href="/settings/ada"`; `ceo-class-card.reprioritise` editable; reserved `finalize_merge` shows the chip and no
  Delegate/Take back; desk `alert:recipe_approval` disabled; switching the mocked GET to `hands_off` + new version
  shows `agent.retire` governed with Decide; save body has no `involvement` key. Existing tests (no involvement) stay
  green.
- E2E: no existing spec needs a change. The tester may add an Authority-tab check at Check-ins in a new spec.
