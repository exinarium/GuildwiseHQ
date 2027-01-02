# GWP-569: offer "Start without asking" for DevOps on later computers of a Hands-off or Check-ins organization

Status: design. Base: `081e77a82` (development). Follow-up to GWP-526 (section 5 of
`GWP-526-involvement-levels-first-run-setup-offers-start-wi.md`). Spec: GW2-07 sections 8.1, 9(a) and risk 3.

## 1. The question

GWP-526 offers safety row 2 (`devopsRequests`, "Start without asking") during the first-run setup of the computer
on which the Owner answers the involvement question. A computer that joins an organization that has **already
chosen** Hands-off or Check-ins never gets the offer. How do we offer it there, with the same row, words and default,
while the choice stays local to that computer and the server never sets it?

## 2. Findings

### 2.1 Why a later computer never sees the row today

There are two gates, and a later computer fails both:

1. **The window.** `chooseFirst` (`apps/runner/src/setup/first-choice.ts`) renames the root-made A6 ticket to
   `safety-first-choice.devops.json` only when `readAllOffers(...).orgs.some(o => o.involvement?.ask)`
   (`keepTicketForDevopsOffer`). `ask` is true only for the Owner while the organization has not chosen
   (`apps/server/src/commands/setup-offers.ts`). On a later computer `ask` is false, so the ticket is deleted
   and `devopsOfferOpen` is always false.
2. **The surface.** `involvementService.involvement()` adds `devopsOffer` only when `st.state === 'ask'`. On a later
   computer the state is `'set'` (the stored level), so the desktop shows only the one "set" line.

The A6 ticket itself **does** exist on a later computer: root makes it per computer (`guildwise-admin app-link
--first-choice`), not per organization. So the GWP-526 second-use window can be reused as it is; only the condition
for opening it and the place where it is answered are new.

### 2.2 What the runner already knows about the organization

`setupOffersFor` sends `involvement: { level, ask }` for organizations where the user is **Owner or Admin** (a Member
gets no entry). The runner stores it in `setup-offers.json` (`apps/runner/src/setup/offers.ts`, line 25). So the
level is available without a new message.

What is **not** sent is switch 7 (`devops_outside`). GW2-07 8.1 and `devopsOfferApplies(level, kinds)` offer the row
only when switch 7 is at "Ada decides". On the first computer the Owner picks the switches in the same screen, so the
runner sees them. On a later computer the organization may have set switch 7 to "Ask me" in Settings > Ada; with
only the level, the runner would offer the row against the organization's own choice. So the server must also report
the organization's effective switch 7 as read-only input (section 4.1). This is the "involvement level as read-only
input" the card allows: it decides only whether the row is shown, and it never writes anything.

### 2.3 What already covers "changeable later" (requirement 4)

Unchanged from GWP-526: the runner reports `SafetyState`; web Settings > Computers > Safety settings shows row 2
("Start without asking" / "Ask me first"), a change is a `safety.request` approved with this computer's passkey, and
the terminal can set it. Nothing in this card changes that path. No server-to-runner message can set
`devopsRequests` without a passkey on the computer: `safety.request` needs the local passkey, and the setup offers are
read only by the gate below.

### 2.4 Open point from planning: Member computers

A Member gets no `involvement` entry from the server, by design (the Owner is asked, the Admin sees the level, a
Member sees nothing). Decision for this card: **a Member's computer is not offered the row.** Reasons: the loosening
is security-sensitive, the server deliberately tells Members nothing about the involvement setting, and changing that
is a separate privacy decision. A Member can still turn the row on later in Safety settings with the passkey. This is
written down here so the builder and tester do not treat it as a bug.

### 2.5 Open point from planning: "a computer that reports no write limit is not offered for these roles"

That line of the parent card is about placing the architect and writer at hiring (GWP-568). It is not one of this
card's six acceptance criteria and shares no code. Leave it to GWP-568.

## 3. Options

| | A. Reuse the GWP-526 window, answer it on the involvement line (recommended) | B. Fold row 2 into the A6 safety click | C. Server sends a hint and the runner applies it |
|---|---|---|---|
| Local only, server never sets it (risk 3) | Yes | Yes | **No** |
| Reuses the GWP-526 row, words, default, `answerDevopsOffer` | Yes, all of it | Words only; `chooseFirst` would write a second field | n/a |
| Authority | The same root-made ticket, before any passkey | The A6 ticket | Server |
| A6 Balanced click unchanged (AC5) | Yes | No: Balanced would now write row 2 too | n/a |
| Size | Medium | Medium, and touches the A6 write | Large |

**Option A.** The renamed-ticket window from GWP-526 opens on a later computer too, when the organization's stored
level and switch 7 allow it. The desktop shows the same callout and the same "See the 12 settings" modal with the same
row-2 toggle under the involvement "set" line, with one Continue button that sends only the row-2 answer to a new
runner route. The terminal installer asks the same one question after the safety choice. Option B would change the
A6 click (and so the first computer). Option C breaks risk 3.

## 4. Design

### 4.1 Shared and server: report switch 7 with the level (read only)

- `packages/shared/src/protocol/security.ts`, `SetupOffersWireSchema`: the `involvement` object gains
  `devopsOutside: SwitchValue.optional()` (import `SwitchValue` from `../ceo/involvement-schema.ts`). Keep it optional
  and keep the `.catch(undefined)` on the object (an older server sends nothing; an older runner strips the key).
- `apps/runner/src/setup/offers.ts` line 25: the same `devopsOutside: SwitchValue.optional()` in the stored-offer
  schema.
- `apps/server/src/commands/setup-offers.ts`: in the loop that builds `involvement`, add
  `devopsOutside: effectiveSwitch(ceo.policy, 'devops_outside')` (exported from
  `packages/shared/src/ceo/involvement.ts`: the effective value, preset plus hand-set). Owner and Admin
  only, as today. Nothing else in the server changes. `setup-hub.ts` does not change.
- `recordInvolvementResult` (runner) overwrites the entry with `{ level, ask: false }` after the first computer's own
  answer and drops `devopsOutside`; that is fine (the window was already resolved by that answer, and the next
  `welcome` rewrites the offers).

### 4.2 Runner: the later-computer gate (`apps/runner/src/setup/first-choice.ts`)

One pure helper, next to `keepTicketForDevopsOffer`, exported for the involvement service and the terminal:

```ts
/**
 * GWP-569: a computer that joins organizations that already chose. The row-2 offer applies only when no
 * organization still asks the question (that is the GWP-526 path), and EVERY organization this computer works for
 * has a stored level from the server that allows it (Hands-off or Check-ins with switch 7 at "Ada decides").
 * A missing entry (a Member, an older server) or a missing switch 7 closes it: when in doubt, no offer.
 */
export function laterDevopsOffer(
  orgs: readonly SetupOffer[],
): { orgId: string; orgName: string; level: InvolvementLevel } | null {
  if (orgs.length === 0 || orgs.some((o) => o.involvement?.ask)) return null;
  for (const o of orgs) {
    const inv = o.involvement;
    if (!inv?.devopsOutside || !devopsOfferApplies(inv.level, { devops_outside: inv.devopsOutside })) return null;
  }
  const first = orgs[0]!; // the same org involvementStateOf names in the 'set' line when all have an entry
  return { orgId: first.orgId, orgName: first.orgName, level: first.involvement!.level };
}
```

Why "every organization": row 2 is one value for the whole computer and affects the DevOps of every organization it
works for. Offering it because one organization is Check-ins while another (or a Member org with an unknown level)
is Hands-on would loosen the other one. (`SetupOffer` from `offers.ts` is the element type `readAllOffers` returns;
do not add a type.)

`keepTicketForDevopsOffer`: the condition becomes

```ts
const orgs = readAllOffers([...d.inputs().pairingDirs]).orgs;
const asked = orgs.some((o) => o.involvement?.ask);
const later = !asked && laterDevopsOffer(orgs) !== null;
if (chosen === 'balanced' && (asked || later) && d.store.get().devopsRequests !== 'auto') { /* rename, as today */ }
```

Audit `safety.devops_offer.open` with `{ later }` so the two paths can be told apart. Nothing else in the file
changes: `devopsOfferOpen`, `answerDevopsOffer`, the 7-day age, the passkey rule, the root-owner check and the
single-use delete all apply unchanged. Strict still deletes the ticket.

### 4.3 Runner: the app API (`involvement-service.ts`, `app-api/server.ts`, `app-api/link.ts`, `cli.ts`)

- `involvement()`: today `offer = st.state === 'ask' ? devopsOffer.state() : null`. Add the later case:

  ```ts
  const later =
    st.state === 'set' && laterDevopsOffer(readAllOffers(d.pairingDirs()).orgs) !== null &&
    d.devopsOffer?.state() === 'offer' ? 'offer' : null;
  ```

  and report `devopsOffer: 'offer'` plus `rows` for it exactly as for the `ask` case. The later case reports only
  `'offer'`, never `'strict'` (see 4.5).
- New `devopsOfferChoose(body)` in the same service. `BodySchema`: `z.object({ devopsRequests: z.enum(['auto',
  'ask']) }).strict()`. Order:
  1. Parse; bad body → 400 `bad_request`.
  2. `involvementStateOf(...)` must be `'set'`, else 409 `closed` (the first computer answers through
     `involvement/choose`, never here).
  3. `laterDevopsOffer(...)` must be non-null; if it is null and the body says `auto` → 400
     `devops_offer_not_for_level`, nothing written. If it is null and the body says `ask`, close the window with
     `answer(false)` and return 200.
  4. If `d.devopsOffer?.state() !== 'offer'` → 200 `{ devopsOffer: 'closed' }` (the passkey or 7 days ended it).
  5. `r = d.devopsOffer.answer(devopsRequests === 'auto')`; return 200 `{ devopsOffer: r.ok ? r.devopsRequests :
     'closed' }`, and on `write_failed` 500 with the detail.
  6. Log `audit involvement.devops_offer {orgId, result, later: true}`.

  The answer is never written to the involvement record or anything relayed to the server.
- `app-api/server.ts`: `AppApiDeps.devopsOfferChoose?` and a route `POST involvement/devops-offer` next to
  `involvement/choose` (same log line pattern: `app: devops offer answered <status>`). `link.ts`: pass it through as
  the others. `cli.ts`: nothing new to wire beyond spreading the service (it already gets `devopsOffer`).

### 4.4 Terminal installer (`apps/runner/src/setup/setup.ts`, guided block)

After the existing involvement loop, when the loop did not already offer (`!devopsOffered`), the safety answer was
just made here, and this is a computer's first setup (`current.trustProfile === undefined`, so a re-run of setup
never asks again):

```ts
const later = laterDevopsOffer(readAllOffers(dirs).orgs);
if (!devopsOffered && later && current.trustProfile === undefined) {
  const words = INVOLVEMENT_WORDS.devopsOffer;
  if (level === 'balanced') {
    say(words.callout(INVOLVEMENT_WORDS.levels[later.level].title, 'this computer'));
    const a = await deps.prompter.choose(words.terminalChoice, ['1', '2'] as const, '1');
    if (a === '1') choices = applyEdit(choices, '2', 'auto');
  }
}
```

Same words, same default (Enter accepts), same `applyEdit` write as GWP-526. `--yes`, no keyboard and the non-guided
screen are unchanged. Strict prints nothing new (4.5).

### 4.5 Desktop app

- `core/involvement-step.ts`
  - The `'set'` member of `InvolvementStepView` gains `& DevopsOfferView`.
  - `involvementViewOf`: for `state === 'set'` carry `devopsOffer` only when it is `'offer'`, and `rows` with it.
  - New pure function for the renderer and the tests:
    `laterOfferShown(v: InvolvementStepView): boolean` = `v.state === 'set' && v.devopsOffer === 'offer' &&
    devopsOfferApplies(v.level)` (the runner already checked switch 7; this keeps the desktop from showing it for
    Hands-on even if a runner reports it).
  - `withInvolvement`: also `connected: false` while `laterOfferShown(v)`, so the app does not move to the connected
    screen with the question open (same rule as the `choose` state).
- `renderer/InvolvementChoice.tsx`
  - **Extract** the existing callout + "See the 12 settings" modal with the row-2 toggle into one component in the
    same file, e.g. `DevopsOfferCallout({ levelTitle, computer, rows, auto, setAuto, busy })`. The `choose` branch
    uses it exactly where it renders today (no visual change for the first computer). This is the "no second
    implementation" constraint.
  - The `'set'` branch: after the set line, when `laterOfferShown(view)`, render `DevopsOfferCallout` with
    `levelTitle = W.levels[view.level].title`, default `devopsAuto = true` (as inv-01), and one Continue button
    (`W.continue`) that calls a new prop `onDevopsOffer(devopsAuto ? 'auto' : 'ask')`. No "Not now" (there is no
    question to postpone; leaving the window open until the passkey closes it is the same as GWP-526).
  - The existing `tooLate` note stays as it is and is reused for a late accept.
- `renderer/App.tsx`: pass `onDevopsOffer={(a) => void bridge.devopsOffer?.(a)}`; add `devopsOffer?(a: 'auto' |
  'ask'): Promise<void>` to the bridge type.
- `preload/index.ts`: `devopsOffer: (a: unknown) => ipcRenderer.invoke('devops-offer', a)`.
- `main/index.ts`: `ipcMain.handle('devops-offer', ...)` passes the value on only when it is exactly `'auto'` or
  `'ask'` (same filter as the `involvement` handler), else does nothing.
- `core/app-api-client.ts`: `devopsOfferChoose(devopsRequests)` → `POST involvement/devops-offer`, result
  `{ ok: true; devopsOffer: 'auto' | 'ask' | 'closed' } | { ok: false; reason?; detail? }` (404 from an older
  runner → `ok: false`).
- `core/controller.ts`: `answerDevopsOffer(a)` next to `chooseInvolvement`: only when `laterOfferShown(state.involvement)`;
  on success `this.set({ devopsTooLate: a === 'auto' && r.devopsOffer === 'closed' })` and `refresh()`; on failure
  show `involvementFailure(reason, detail)` in the same callout style (extend the `set` view with an optional
  `detail`, or keep a `devopsOfferError` string in the state; builder's choice, keep it small).

`core/safety-step.ts`, `withSafety`, `SafetyChoice.tsx` and the A6 click do **not** change: the offer is part of the
safety step visually (the involvement line renders under the safety line, `App.tsx` line ~134), but its logic lives
in the involvement step, as in GWP-526.

**Strict on a later computer.** The first-run screen shows the inv-01s Strict note while the Owner answers the
question. A later computer has no question to answer, and the `'set'` line stays on screen for good, so a permanent
Strict note would show on every Strict computer forever. The later case therefore shows nothing on Strict (the row
stays "Ask me first", which is what "Strict wins" means). This is the one deliberate difference from the first-run
screen; the offer itself (words, default, explanation, modal) is identical.

### 4.6 Web

No change. `SetupInvolvement.tsx` never carries the offer (risk 3, GWP-526 2.1). Settings > Computers > Safety
settings already shows and changes row 2 with the passkey.

## 5. Security and risks

- **The server never sets row 2.** It only reports `level` and `devopsOutside` for Owner/Admin. The write happens
  only through `answerDevopsOffer` (root-made ticket, before any passkey, single use, 7 days) or at the terminal
  keyboard. No field is added to anything the runner relays.
- **A lying server** could report Hands-off with switch 7 at "Ada decides" to make the row appear. It still needs a
  person at this computer to click Continue during first setup, before any passkey exists, which is the same trust as
  the A6 Balanced click. The default is "Start without asking" because the card requires the first-run default; noted.
- **Every organization must allow it**, and a missing entry (Member, older server) or missing switch 7 closes it.
- **Wording "Because you chose Check-ins"** is shown to an Admin who did not choose the level. The card requires the
  same words; if the owner wants "Because <org> works with Check-ins" for later computers, that is a words-only
  follow-up in `INVOLVEMENT_WORDS.devopsOffer`.
- **Race:** the level changes on the server between the rename and the answer → the next `welcome` rewrites the
  offers and the answer route re-checks `laterDevopsOffer`, so `auto` is refused with 400.
- **Re-runs** never ask again: the app needs the A6 ticket (first setup only), the terminal needs
  `trustProfile === undefined`.

## 6. Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| Later computer, Hands-off: offered | 4.1 `devopsOutside`; 4.2 rename on `later`; 4.3 `GET involvement` reports `offer` in `'set'`; 4.5 set-line callout; 4.4 terminal | runner: rename + `GET` + `POST devops-offer auto` applies; desktop: `involvementViewOf`/`laterOfferShown`; `setup-guided` |
| Same for Check-ins | same | same, Check-ins case |
| Other levels: not offered | `laterDevopsOffer` null for Hands-on, switch 7 "owner", missing switch 7, missing entry (Member), any org failing | runner truth table; `POST auto` → 400 nothing written; desktop hides for Hands-on |
| Only on this computer; no server message sets it | write only via `answerDevopsOffer`/terminal; wire carries only read-only input; relayed record unchanged | runner: only `devopsRequests` changes; involvement record file unchanged/absent; server test: `setupOffersFor` adds only `devopsOutside` |
| First computer unchanged | `asked` path untouched; `involvement/choose` untouched; callout extracted, not changed | existing `involvement-devops-offer.test.ts`, `involvement-step.test.ts`, `setup-guided` stay green unchanged |
| Same wording, default, explanation | same `INVOLVEMENT_WORDS.devopsOffer.callout`, `because`, `auto`/`ask`, same modal component, default auto | renderer/pure test on the words; Strict difference documented in 4.5 |

## 7. Tests (builder)

**Shared** (`packages/shared/test`): `SetupOffersWireSchema` accepts `involvement.devopsOutside` and still accepts
an entry without it; a bad value drops only `involvement` (the `.catch`).

**Server** (`apps/server/test`, the existing `setupOffersFor` test): Owner and Admin entries carry `devopsOutside`
equal to the effective switch (preset and hand-set "owner"); Member has no entry.

**Runner** (`apps/runner/test/involvement-devops-offer.test.ts`, reuse `fresh()`; offers with `ask: false`):
- `laterDevopsOffer`: Hands-off/ada and Check-ins/ada → org; Hands-on → null; Check-ins/owner → null; missing
  `devopsOutside` → null; two orgs with one Hands-on → null; an org without `involvement` → null; any `ask` → null.
- Balanced on a later computer that applies → ticket renamed, `devopsOfferOpen` true; does not apply → both files
  gone; Strict → both gone.
- `GET involvement` in `'set'` reports `devopsOffer: 'offer'` and `rows` only when the window is open and it applies;
  never `'strict'` in `'set'`.
- `POST involvement/devops-offer`: `auto` → only `devopsRequests` changes, window gone, second call `closed`; `ask` →
  policy byte-identical, window gone; `auto` when not applying → 400 and policy unchanged; in `'ask'` state → 409;
  window closed by a passkey → `closed`; no `involvement-choice.json` is written in any case.
- Existing first-computer cases unchanged and green.
- `setup-guided.test.ts`: later computer, Balanced + Enter → `auto`; `'2'` → `ask`; Hands-on/no switch → no prompt;
  Strict → no prompt; existing policy (`trustProfile` set) → no prompt; `--yes` → nothing. Note: some `runSetup` cases
  can fail in a sandbox on the policy-write guard (ledger, GWP-36).

**Desktop** (`apps/desktop/test/involvement-step.test.ts`, `controller.test.ts`): `involvementViewOf` carries
`devopsOffer` on `'set'`; `laterOfferShown` true for Hands-off/Check-ins, false for Hands-on and without the field;
`withInvolvement` keeps `connected: false` while shown; the controller calls `devopsOfferChoose` only when shown and
sets `devopsTooLate` on `closed`. Add a `safety-step.test.ts` case that `withSafety` output is unchanged (the card names
that file; nothing in it changes).

**Not run by the builder:** E2E and manual: second computer in a Hands-off org, then Check-ins, then Hands-on and
Check-ins with switch 7 at "Ask me"; accept on one computer and check the other computer's Safety settings still show
"Ask me first". No existing E2E spec needs a change.

## 8. Files to change

- `packages/shared/src/protocol/security.ts` (+ test).
- `apps/server/src/commands/setup-offers.ts` (+ test).
- `apps/runner/src/setup/offers.ts`, `first-choice.ts`, `involvement-service.ts`, `setup.ts`,
  `apps/runner/src/app-api/server.ts`, `app-api/link.ts` (+ tests).
- `apps/desktop/src/core/involvement-step.ts`, `controller.ts`, `app-api-client.ts`, `main/index.ts`,
  `preload/index.ts`, `renderer/InvolvementChoice.tsx`, `renderer/App.tsx` (+ tests).
- No web change. No change to `safety-step.ts`, `SafetyChoice.tsx`, `chooseFirst`'s write or `involvement/choose`.
