# GWP-526: first-run setup offers "Start without asking" for DevOps on this computer (Hands-off / Check-ins)

Status: design. Base: `ca800b065` (development). Part 2 of card 19 (GWP-491). Same group as GWP-416 to GWP-419, GWP-525 and GWP-527. It shares no files with GWP-525 or GWP-527.

Inputs read:
- GW2-07-INVOLVEMENT-LEVELS.md: sections 2 (switch 7), 6 (row "7 DevOps outside" and "Setup choice"), 8.1, 9(a) and risk 3.
- Boards inv-01 and inv-01s in `GW2-07-involvement-boards.html`.
- The GWP-418 design (section 4.7 left this link out on purpose) and the GWP-398 design.
- The runner, desktop and shared code named in section 2.

## 1. The question

In first-run setup, when the owner picks Hands-off or Check-ins, how do we offer "Start without asking" for safety row 2 (`devopsRequests`) on the computer being set up? Three conditions:

- Accepting changes only that computer.
- The write goes through an existing owner-only path.
- Nothing changes for other levels, other computers or the server.

## 2. Findings

### 2.1 What the design says (GW2-07 8.1, 9(a), risk 3)

- **Where the offer appears.** Boards inv-01 and inv-01s both draw the **computer** setup: the desktop app's step list, after "Choose how careful to be" and before "Create your approval passkey". inv-01 is the step for Balanced with Check-ins. It shows this callout: "Because you chose Check-ins, DevOps on this PC starts what the website asks without asking you, inside the private space and within this PC's safety settings. See the 12 settings behind this choice". inv-01s is the note shown for Strict.
- **When it is offered.** Row 2 is offered as "Start without asking" when the owner picks Hands-off or Check-ins **with switch 7 (`devops_outside`) at "Ada decides"**. It is shown in the 12-settings preview with the note "Because you chose Check-ins", and the owner can switch it back there.
- **Strict wins.** Strict keeps "Ask me first" whatever the level. The ceiling (row 10) and the A24 holds are never changed by a level.
- **Risk 3.** The server must never relax a computer's local policy. Only the setup step on that computer, or a passkey on that computer, changes `devopsRequests`.

Conclusion: the web Setup hub page (`SetupInvolvement.tsx`) does **not** carry the offer. The web is not on that computer, and anything the web saves goes through the server, which risk 3 forbids. The two surfaces are the **desktop app** (inv-01 and inv-01s) and the **terminal installer** (same step, as text). This settles requirement 5 of the card.

### 2.2 The computer side today

- **A6 first choice** (`apps/runner/src/setup/first-choice.ts`). It runs under a ticket that root created (`safety-first-choice.json`). The ticket must be root-owned, a regular file, have one link, not be writable by group or others, and be less than 7 days old. The choice is open only while `trustProfile === undefined` and no passkey exists. `chooseFirst` writes Balanced (Strict writes nothing) and **deletes the ticket**. After that, only a passkey on the computer or the terminal can change safety.
- **Balanced leaves row 2 alone.** `policyForPreset` uses `initialChoices` with `devopsRequests: current.devopsRequests`, and the schema default is `'ask'`. So Balanced keeps "Ask me first". That is the "existing default" a decline must keep.
- **The involvement step** (GWP-418) comes after the safety choice:
  - Desktop: `involvement-step.ts`, `InvolvementChoice.tsx`, `controller.chooseInvolvement`.
  - Runner app API: `involvementService`, `GET involvement` and `POST involvement/choose`. The answer is written to a sealed record that the runner relays to the server (`involvement.choice`).
  - The record can only be written while the stored offer for the organization says `involvement.ask: true`. `setupOffersFor` sets that for the Owner only, while `chosen === false`.
- **The ordering problem.** By the time the owner answers the involvement question, the A6 ticket is gone and no passkey exists yet (the passkey is the next step). So today no local path could write row 2 at that moment. The planner's open point 1 is about exactly this gap.
- **Terminal installer** (`setup.ts`, about line 263). In guided mode it asks `askSafetyLevel`, then `askInvolvementLevel` for each organization with `ask`, then `applyChoices`. The person at the keyboard can set row 2 through `applyEdit(choices, '2', 'auto')`. No ticket is needed.
- **"Visible afterwards, changeable later" (requirement 4) already exists:**
  - The runner reports `SafetyState` on every approvals tick and on welcome (`reportSafetyState`).
  - The web Settings > Computers > Safety settings shows row 2 (web `SafetyChoice.tsx` offers "Start without asking" / "Ask me first").
  - A change is sent as `safety.request` and approved with that computer's passkey.
  - The terminal summary prints `website tasks start without asking`.

## 3. Options for the local write

| | A. Server writes it (relay `devopsRequests` with `involvement.choice`, server sends `safety.request`) | B. Apply at passkey creation ("Windows Hello signs this choice") | C. **The A6 ticket's second use** (recommended) |
|---|---|---|---|
| Matches GW2-07 risk 3 | **No**: the server would relax a local policy | Yes | Yes |
| Needs the server | Yes | No | No |
| Authority | Server, owner session | Passkey registration (not a signature over the change) | The same root ticket that allowed the A6 choice, before any passkey |
| Fits the board order (safety → involvement → passkey) | Yes | The answer waits until the passkey; "Not now" or a failed passkey loses it | Yes, applied on Continue |
| Size | Large (protocol, server, held change, passkey round trip) | Medium, with tricky partial states | Small, all in the runner |

**Option C.** After a Balanced A6 choice on the first computer of an organization that still has to answer the involvement question, the runner does not delete the root ticket. It **renames** it to `safety-first-choice.devops.json`. That one file then allows exactly one more answer: row 2 = "Start without asking", or a decline. The same rules as the A6 ticket apply: root-made, under 7 days, no passkey. On top of those:

- `trustProfile === 'standard'`;
- `devopsRequests` is not yet `auto`;
- it is single use.

A rename keeps the owner (root), the inode, the single link and `createdAt`, so `readRootTicket` checks the renamed file exactly as it checks the A6 ticket. The runner user cannot create a file that passes. The file name tells which phase the window is in, so no new sealed marker is needed.

## 4. Design

### 4.1 Shared (`packages/shared`)

`src/ceo/involvement.ts`, next to `involvementPreset`:

```ts
/** GW2-07 8.1: safety row 2 is offered at setup only at Hands-off / Check-ins with switch 7 at "Ada decides". */
export function devopsOfferApplies(
  level: InvolvementLevel,
  kinds?: Partial<Record<InvolvementKind, SwitchValue>>,
): boolean {
  if (level === 'hands_on') return false;
  return ({ ...involvementPreset(level).kinds, ...kinds }).devops_outside === 'ada';
}
```

Do not change the presets (constraint).

`src/ceo/involvement-words.ts`: add `INVOLVEMENT_WORDS.devopsOffer`, with drawn words from inv-01, inv-01s and 8.1 and undrawn words marked as such:

```ts
devopsOffer: {
  // inv-01; computer = 'this PC' on Windows, else 'this computer' (same rule as words.ts "Check this PC")
  callout: (levelTitle: string, computer: string) =>
    `Because you chose ${levelTitle}, DevOps on ${computer} starts what the website asks without asking you, inside the private space and within ${computer}'s safety settings.`,
  because: (levelTitle: string) => `Because you chose ${levelTitle}`,   // 8.1, the note on row 2 in the preview
  auto: 'Start without asking',                                           // row 2 values (safety-rows.ts)
  ask: 'Ask me first',
  strictNote: 'This computer is set to Strict, so DevOps still asks you here before working outside the private space. Ada can only recommend. Change it in Safety settings.', // inv-01s
  strictSub: "The stricter of the organization's choice and this computer's safety settings always wins.",            // inv-01s
  /** Undrawn. */
  closed: (computer: string) => `DevOps on ${computer} still asks you first. Change it in Safety settings with your approval passkey.`,
  /** Undrawn (terminal). */
  terminalChoice: '1) Start without asking  2) Ask me first',
},
```

The link text is the existing `SAFETY_CHOICE_WORDS.seeSettings` ("See the 12 settings behind this choice"). Do not copy it.

Do **not** add `devopsRequests` to `ChooseFirstInvolvementRequestSchema`. That schema is also the web and server request, and the server must never see this field.

### 4.2 Runner: the second use of the ticket (`apps/runner/src/setup/first-choice.ts`)

- New constant: `DEVOPS_OFFER_FILE = 'safety-first-choice.devops.json'`.
- **`chooseFirst`.** After a successful Balanced write, if `readAllOffers(inp.pairingDirs).orgs.some(o => o.involvement?.ask)` and the written policy has `devopsRequests !== 'auto'`, call `renameSync(ticketFile, offerFile)` instead of `rmSync`, and audit `safety.devops_offer.open`. In every other case (Strict, no organization asks, the rename fails), remove the ticket as today. If the rename fails, also `rmSync` both files: when in doubt, close.
- **`devopsOfferOpen(d, policy): boolean`.** The file is present and `readRootTicket(offerFile, owner)` accepts it, the age passes the same `ticketAge` rules (`>= -60s`, `< 7 days`), `policy.trustProfile === 'standard'`, `policy.devopsRequests !== 'auto'`, `policy.passkeys.length === 0` and `d.localPasskeys() === 0`. If any check fails, remove the file and audit `safety.devops_offer.closed`, as `firstChoiceOpen` does.
- **`answerDevopsOffer(d, accept: boolean)`.**
  - Return type: `{ ok: true; devopsRequests: 'auto' | 'ask' } | { ok: false; status: 409 | 500; reason: 'closed' | 'write_failed'; detail? }`.
  - Steps: `assertNotAgentSession()`; if not `devopsOfferOpen`, return 409 `closed`; if `accept`, call `d.store.update(p => policyForSettings(p, { devopsRequests: 'auto' }))` (the existing `grants.devopsRequests` path, nothing else changes); then `rmSync(offerFile)` in both cases; audit `safety.devops_offer {accept, via}`.
  - A decline writes nothing to the policy.
- `firstChoiceOpen` stays as it is. It only looks at `FIRST_CHOICE_FILE`, so after the rename the A6 choice reports closed, and the desktop safety line shows "Balanced" as done.

`safety-service.ts`: export `devopsOfferService(d: SafetyServiceDeps)`, built with the same `first()` deps, returning:
- `state(): 'offer' | 'strict' | null`:
  - `null` while `firstChoiceOpen` (the safety choice is not made yet);
  - `'offer'` when `devopsOfferOpen`;
  - `'strict'` when `presetOf(policy) === 'strict'`;
  - else `null`.
- `answer(accept, via: 'app')`: wraps `answerDevopsOffer`.

### 4.3 Runner: the app API (`involvement-service.ts`, wired in `cli.ts`)

- `InvolvementServiceDeps` gains `devopsOffer?: { state(): 'offer' | 'strict' | null; answer(accept: boolean): ... }`. In `cli.ts`, build it from the same deps object passed to `safetyService` (same root, store and inputs).
- **`involvement()`.** When the state is `ask` and `devopsOffer.state()` is not null, add `devopsOffer: 'offer' | 'strict'`. This is additive: older apps ignore unknown fields.
- **`involvementChoose(body)`.** `BodySchema` gains `devopsRequests: z.enum(['auto', 'ask']).optional()`. Order:
  1. Parse, and run the existing `release_production` check.
  2. If `devopsRequests === 'auto'` and `!devopsOfferApplies(level, kinds)`, return 400 `devops_offer_not_for_level`. Nothing is written.
  3. `saveInvolvementAnswer(...)`. If it returns null, return 409 `closed`, and **nothing local is written** (not the Owner's asked organization, or already answered).
  4. If `devopsOffer` is open, resolve it once: `answer(body.devopsRequests === 'auto')`. An absent field (an older app, Hands-on, the callout not shown) closes the window as a decline, which is today's behaviour.
  5. Return 202 `{ state: 'saving', level, devopsOffer?: 'auto' | 'ask' | 'closed' }`. `'closed'` means an accept was asked but the window had already ended (passkey made, 7 days passed). The involvement answer is still saved.
  6. Audit the line with the result. The record relayed to the server is unchanged: it never carries `devopsRequests`.

No new app-API route; `server.ts` and `link.ts` do not change.

### 4.4 Desktop app

- **`core/involvement-step.ts`.** `AppInvolvementSchema` gains `devopsOffer: z.enum(['offer', 'strict']).optional()`. The `choose`, `saving` and `failed` views carry it.
- **`core/app-api-client.ts` / `controller.ts` / `main/index.ts`.**
  - The answer gains `devopsRequests?: 'auto' | 'ask'`.
  - The IPC handler passes it only when it is exactly `'auto'` or `'ask'`, as it already filters `level`.
  - The client returns the `devopsOffer` result. On `'closed'`, the controller keeps a note for this window and shows the undrawn `devopsOffer.closed` line under the involvement line.
- **`renderer/InvolvementChoice.tsx`**:
  - New props: `devopsOffer` from the view, and `os` (App already has it) for the computer noun.
  - Local state `devopsAuto`, default `true`. Board inv-01 and scenario 9(a)3: the row "becomes" Start without asking.
  - When `devopsOffer === 'offer' && devopsOfferApplies(level, kinds)`: under "Always yours" (board placement), show the callout with `callout(levelTitle, noun)` and the link "See the 12 settings behind this choice".
    - The link opens a modal that lists the 12 rows (see the next bullet). Row 2 shows a two-way choice, "Start without asking" / "Ask me first", with the note `because(levelTitle)`. Choosing "Ask me first" is the decline.
    - When the owner declines, the callout changes to the undrawn line "DevOps on this computer asks you first." so the screen never claims something false.
  - When `devopsOffer === 'strict' && devopsOfferApplies(level, kinds)`: show the inv-01s callout (warning style) with `strictNote` and `strictSub`, and no choice.
  - Hands-on, or switch 7 set to "Ask me" in "Change what comes to you": no callout and no note.
  - Continue sends `devopsRequests: devopsAuto ? 'auto' : 'ask'` only when the offer callout was shown. Otherwise the field is left out.
- **Rows for the modal.** `GET involvement` adds `rows` (the existing `safetyRows(policy, inp)`, at most 12, the same `RowSchema` as the safety step) only when `devopsOffer === 'offer'`. Row 2's value cell is replaced in the modal by the toggle. The other rows are read only.

`App.tsx` already renders `InvolvementChoice` after the safety choice; only the props change. The safety step, the passkey step and `withInvolvement` do not change.

### 4.5 Terminal installer (`setup.ts`, `trust.ts`)

In the guided block, after a **successful** `saveInvolvementAnswer` for an organization (and at most once per run, because the setting belongs to the computer):
- If `level === 'balanced'` (the safety answer) and `devopsOfferApplies(lvl)` (the terminal does not edit kinds, so the preset applies):
  - print `callout(title, 'this computer')`;
  - ask with `p.choose(INVOLVEMENT_WORDS.devopsOffer.terminalChoice, ['1', '2'], '1')`, so Enter accepts as the board preselects;
  - on `'1'`, set `choices = applyEdit(choices, '2', 'auto')`.
- If `level === 'strict'` and `devopsOfferApplies(lvl)`: print `strictNote` and do not ask.
- Hands-on: nothing changes.

`--yes`, no keyboard and the non-guided screen are unchanged. `applyChoices` already writes `devopsRequests`, and the summary line shows the result.

### 4.6 Server and web

No change. `setupOffersFor` already sends `involvement: { level, ask }` (`ask` is only for the Owner, while nobody has chosen), and the runner gates everything on that. The web `SetupInvolvement.tsx` does not carry the offer (section 2.1). Settings > Computers > Safety settings already shows row 2 and changes it with the passkey (requirement 4).

## 5. Security and risks

- **Loosening is bounded.**
  - Only one value, `devopsRequests`, and only to `auto`. Never helpers, the ceiling, holds, install scripts or the maintenance permission.
  - Only on this computer's local policy.
  - Only once, only before any passkey exists, and only within the 7 days of the root-made ticket that already allowed the A6 choice.
  - Only after Balanced was chosen with that ticket, and only together with the Owner's own first involvement answer at an allowed level. The runner checks `devopsOfferApplies` itself; it does not trust the app.
- **The server never relaxes local policy** (risk 3). The relayed `involvement.choice` is unchanged.
- **Strict always wins.** Strict deletes the ticket as it does today, so there is nothing to answer, and only the inv-01s note is shown.
- **The org answer can lose a race.** For example, the owner answered on the web at the same moment, and the server then answers `applied: false`. Row 2 stays as the owner chose it at this computer, and it stays visible and changeable in Safety settings. That is accepted: it is a local choice the owner made at the keyboard.
- **Not now.** The window stays open until the passkey step closes it, or for 7 days. After that the owner can still turn it on in Safety settings with the passkey.
- **Later computers of a Hands-off or Check-ins organization** do not get the offer. The card is about the first-run question, and the design shows them only one line. A follow-up has been suggested on the backlog.

## 6. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| Hands-off: offer shown next to the safety choice | 4.4 callout (`devopsOffer: 'offer'` and `devopsOfferApplies`), 4.5 terminal | desktop renderer/controller test; `setup-guided.test.ts` |
| Check-ins: same | same | same, Check-ins case (default Enter) |
| Other level: not shown | `devopsOfferApplies` false for Hands-on and for `devops_outside: 'owner'`; the runner refuses `auto` with 400 | shared truth table; involvement-service 400 test; renderer hides; terminal does not ask |
| Accept sets row 2 on this computer only | `answerDevopsOffer(true)` → `policyForSettings({devopsRequests:'auto'})` on the local store; the relay record has no such field | runner test: only `devopsRequests` differs before and after; the relayed record has no `devopsRequests`; nothing is sent to the server |
| Decline keeps the default; setup completes | `answer(false)`: policy byte-identical, window closed; the involvement answer is still saved (202); the passkey step follows | runner test (byte compare); terminal `'2'` → `ask` |
| Screens match inv-01 / inv-01s | drawn words in `INVOLVEMENT_WORDS.devopsOffer`, placement under "Always yours", the 12-settings link, the warning callout for Strict | renderer test on the words; manual comparison with the boards |

## 7. Tests (builder)

**Shared** (`packages/shared/test/ceo-involvement.test.ts`): `devopsOfferApplies` is true for Hands-off and for Check-ins; false for Hands-on; false for Check-ins with `devops_outside: 'owner'`; false for Hands-on even with `devops_outside: 'ada'` passed as a kind. Also assert that the presets are unchanged.

**Runner** (`apps/runner/test/safety-presets.test.ts`, and a new `involvement-devops-offer.test.ts`; reuse the `fresh()` helper and add an org offer with `involvement: { level: 'check_ins', ask: true }`):
- Balanced with an asked organization: the ticket is renamed, `FIRST_CHOICE_FILE` is gone, `firstChoiceOpen` is false, `devopsOfferOpen` is true, and the policy is still byte-equal to the Balanced fixture.
- Balanced without an asked organization, and Strict: no offer file. The existing cases (single use, 7 days, passkey, symlink, not root, group-writable) stay green.
- `devopsOfferOpen` closes and removes the file:
  - after 7 days;
  - when a Desk or local passkey exists;
  - when the profile is not `standard`;
  - when the value is already `auto`;
  - for a runner-made file;
  - for a symlink.
- `answerDevopsOffer(true)`: only `devopsRequests` changes (compare `safetyRows` or the policy with that field masked); the file is removed; a second call returns `closed`. `answerDevopsOffer(false)`: the policy is byte-identical. From an agent session: refused.
- `involvementService`:
  - Hands-off + `auto` and Check-ins + `auto` → 202 and `auto` applied.
  - Hands-on + `auto` → 400; Check-ins with `devops_outside: 'owner'` + `auto` → 400. In both cases no record and the policy unchanged.
  - Field absent → the window is closed and the policy unchanged.
  - Stored offer not asking → 409, and the policy is unchanged even with `auto`.
  - Window already closed → 202 with `devopsOffer: 'closed'`.
  - `GET involvement` reports `offer` and `strict`, and nothing while the first choice is still open.
- `setup-guided.test.ts`: Balanced + Enter (Check-ins) + Enter → `devopsRequests: 'auto'`; `'2'` → `ask`; Hands-on → no prompt; Strict → the note is printed and there is no prompt; `--yes` → nothing is asked. Note: some `runSetup` cases can fail in an agent sandbox on the policy-write guard (ledger, GWP-36).

**Desktop** (`apps/desktop/test/involvement-step.test.ts`, `controller.test.ts`):
- `involvementViewOf` carries `devopsOffer`.
- The controller sends `devopsRequests` and handles `'closed'`.
- The IPC filter drops other values.
- If the renderer has no component test harness, test the pure parts: extract the "show the callout or the strict note" decision into a small function in `involvement-step.ts` and test that.

**Not run by the builder:** E2E and manual. Check first-run setup on a fresh Windows PC with Hands-off, then Check-ins, then Hands-on, and with Strict, against inv-01 and inv-01s. No existing E2E spec needs a change.

## 8. Files to change

- `packages/shared/src/ceo/involvement.ts`, `packages/shared/src/ceo/involvement-words.ts` (and the test).
- `apps/runner/src/setup/first-choice.ts`, `safety-service.ts`, `involvement-service.ts`, `setup.ts` (guided block), `apps/runner/src/cli.ts` (wiring).
- `apps/desktop/src/core/involvement-step.ts`, `controller.ts`, `app-api-client.ts`, `main/index.ts`, `renderer/InvolvementChoice.tsx` (and `App.tsx` props).
- No server, web or protocol change.
