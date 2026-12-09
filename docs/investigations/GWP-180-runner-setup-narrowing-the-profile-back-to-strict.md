# GWP-180: Runner setup, narrowing the profile back to Strict resets the helper grant and item 7

Backlog item: 0d973546-338b-4ded-9963-0b069675d4ee (follow-up from the GWP-30 review).

## Question

On the runner setup screen, the typed Standard acceptance turns the DevOps helper rows (1a, 1b, ...) and item 7 on.
When the owner then sets row 0 back to Strict, those rows stay Yes. The card decides that narrowing to Strict resets
the rows Standard pre-set (and only those, and only if the owner has not edited them by hand since) to the values a
fresh Strict setup shows, with one visible line naming the reset rows. This report designs that change.

## Findings (code as of f419bea3)

All in `apps/runner/src/setup/`.

- `choices.ts`
  - `initialChoices` (l.213) gives the Strict starting point: helper row `allow = explicit ? inFlag : !!held` (the held
    grant in `policy.devops.agents`, or the `--devops-orgs` flag); item 7 `devopsInstall = current.devopsInstall ?? false`,
    `devopsInstallChosen = current.devopsInstall !== undefined` (not chosen = "As set on the website").
  - `acceptStandard` (l.305): under Strict it sets `trustProfile = 'standard'`, every offered helper row with an agent
    (`o.agentId && !o.notOffered`) to `allow = true`, and `devopsInstall = true`, `devopsInstallChosen = true`. Under
    Standard already (a re-run) it only adds repositories and returns early: nothing is pre-set.
  - `chooseStrict` (l.322) only sets `trustProfile = 'strict'`, `standardAccepted = false`, `depsRepoIds = []`. This is
    the bug: the helper rows and item 7 keep the preset Yes.
  - `applyEdit` (l.345): an org key sets `allow`; key `7` sets `devopsInstall` and `devopsInstallChosen = true`.
  - `applyChoices` (l.397): writes `devops.agents` from the rows; writes `devopsInstall` only when chosen; writes
    `trustProfile` only on a typed acceptance, or `strict` when the policy held `standard`.
- `trust.ts`: `editTrustProfile` (l.91) is item 0 on the screen. Under Strict it calls `askTrustProfile` (the sentence
  again, which calls `acceptStandard`); under Standard it offers "1) keep Standard 2) Strict" and calls `chooseStrict`.
  It already has `say`, so it can print the reset line.
- `screen.ts`: `runScreen` (l.257) routes `0` to `editTrustProfile` and re-renders the whole screen on the next round,
  so a reset is visible immediately. Row 7 shows "As set on the website" when not chosen.
- `setup.ts`: builds `next = structuredClone(current)` (l.160), runs `askTrustProfile` then `runScreen` (l.256-257),
  then `applyChoices(choices, next)` and writes the policy once (`writePolicy`, l.455). Nothing is written while the
  screen is open, so requirement 5 (nothing before save) already holds and must simply not be broken.
- How the policy fields act: `devopsInstall` undefined means the runner sends no local choice and the website's switch
  decides (`runner.ts` `reportInstallChoice`). So "not chosen" is the 1.10.x default for item 7, and restoring it means
  `applyChoices` leaves the field as `current` had it, which was absent (it could only have been "not chosen" before the
  preset if `current.devopsInstall` was undefined).
- Nobody builds a `Choices` literal outside `initialChoices`; tests use `toMatchObject` or pick fields, so a new
  optional field on `Choices` breaks no existing test or type.
- `docs/RUNNER.md` "Choosing the profile during setup" (l.919) describes item 0 on the screen; one sentence should be
  added (below).

## Options

**What value a reset row gets.**

- A. Fresh-Strict value recomputed from the policy/flags (`!!held` or the flag; item 7 from `current`). Needs the policy
  and the options inside `chooseStrict`, or a baseline stored at `initialChoices` time. It would also overwrite a value
  the owner set by hand *before* typing the sentence (for example 1a set to No on the screen, then `0` and the
  sentence, then Strict: A gives Yes back for a held grant, which ignores the owner's edit).
- B. The value the row had just before the Standard preset changed it, recorded by `acceptStandard`. In the card's
  scenario (no edits before the sentence) this is exactly the fresh-Strict value: a row is only recorded when the preset
  changed it, i.e. when it was No / "not chosen", and that is what `initialChoices` gave it. It also respects an edit made
  before the sentence, can never raise a value (the preset only turns things on, so the recorded value is always lower
  or equal), and needs no policy access in the pure model.

**How to remember "pre-set by Standard".**

- C. A per-row mark on `Choices` set by `acceptStandard`, cleared by `applyEdit` on that row, consumed by `chooseStrict`.
- D. Compare current values with a snapshot at narrowing time. Cannot tell "edited by hand to Yes" from "still preset
  Yes", so it fails AC2.

**Recommendation: B + C.** A small optional `standardPreset` record on `Choices`. It is pure, local to `choices.ts`, and
covers every acceptance criterion.

## Design

### Data model (`choices.ts`)

```ts
/**
 * GWP-180: what the typed Standard acceptance turned on in THIS run, with the value each row had just before.
 * Narrowing item 0 to Strict puts these rows back; editing a row by hand removes it from here. Never written to policy.
 */
export interface StandardPreset {
  /** Keys of helper rows (1a, 1b, ...) that the acceptance turned from No to Yes. */
  orgs: string[];
  /** Item 7 before the acceptance, recorded only when the acceptance changed what row 7 shows. */
  devopsInstall?: { value: boolean; chosen: boolean };
}

export interface Choices {
  // ...existing fields...
  standardPreset?: StandardPreset;
}
```

Optional, so `initialChoices` needs no change (absent = nothing preset) and no test literal breaks.

### `acceptStandard` (Strict branch only; the re-run-under-Standard branch is unchanged)

```ts
next.trustProfile = 'standard';
const orgs: string[] = [];
for (const o of next.orgs)
  if (o.agentId && !o.notOffered) {
    if (!o.allow) orgs.push(o.key);   // only rows the preset actually changes
    o.allow = true;
  }
const item7Shown = c.devopsInstallChosen && c.devopsInstall;
next.devopsInstall = true;
next.devopsInstallChosen = true;
next.standardPreset = {
  orgs,
  ...(item7Shown ? {} : { devopsInstall: { value: c.devopsInstall, chosen: c.devopsInstallChosen } }),
};
```

The values written into `Choices` (allow, devopsInstall, chosen, depsRepoIds, trustProfile, standardAccepted) are the
same as today, so `applyChoices` writes exactly what it writes today (requirement 6, AC6). Re-accepting after a
narrowing builds a fresh record from the then-current values, so AC4 holds.

### `applyEdit`

At the top, after `structuredClone`: when the key is an org row, remove it from `next.standardPreset?.orgs`; when the
key is `'7'`, delete `next.standardPreset?.devopsInstall`. Any edit counts as "by hand", including confirming the same
Yes at the prompt (the owner looked at the row and kept it; that is their value). Other keys do not touch the record.
Do this only on the success path (an org without a helper still throws, a bad key still throws).

### `chooseStrict` and a helper for the line

```ts
/** GWP-180: the rows chooseStrict would put back (helper keys in screen order, then '7'). */
export function standardPresetRows(c: Choices): string[] {
  const p = c.standardPreset;
  if (!p) return [];
  return [...c.orgs.filter((o) => p.orgs.includes(o.key)).map((o) => o.key), ...(p.devopsInstall ? ['7'] : [])];
}

export function chooseStrict(c: Choices): Choices {
  const next: Choices = { ...structuredClone(c), trustProfile: 'strict', standardAccepted: false, depsRepoIds: [] };
  const p = next.standardPreset;
  delete next.standardPreset;
  if (!p) return next;
  for (const o of next.orgs) if (p.orgs.includes(o.key)) o.allow = false;   // recorded rows were No before
  if (p.devopsInstall) {
    next.devopsInstall = p.devopsInstall.value;
    next.devopsInstallChosen = p.devopsInstall.chosen;
  }
  return next;
}
```

Never raises: org rows only go to `false`; item 7 goes from Yes to No or to "not chosen". No other field is touched
(AC5). `depsRepoIds = []` and the rest of `chooseStrict` stay as they are.

### `editTrustProfile` (`trust.ts`)

```ts
const a = await p.choose('1) keep Standard  2) Strict: ask for everything', ['1', '2'] as const, '1');
if (a !== '2') return c;
const reset = standardPresetRows(c);
const next = chooseStrict(c);
if (reset.length === 1) say(`Strict: row ${reset[0]} was set back to its default.`);
else if (reset.length > 1) say(`Strict: rows ${reset.join(', ')} were set back to their defaults.`);
return next;
```

No line when nothing was reset (a re-run that started under Standard, or every preset row edited by hand). `runScreen`
re-renders right after, so the reset values show immediately (requirement 3). `askTrustProfile` and the first-run
path are not changed.

### Save path

No change to `applyChoices`, `setup.ts` or the policy schema. After a narrowing on a first run: `devops.agents` holds
only rows still Yes, `devopsInstall` is not chosen so the field stays as `current` had it (absent), and `trustProfile`
is not written (absent = Strict; the existing `else if` writes `'strict'` only when the policy held `standard`). The
policy is written once, at the end, as today.

### Docs (`docs/RUNNER.md`, l.919)

Append after "...or offers "keep Standard / Strict" under Standard.":

> Choosing Strict there sets the rows the sentence turned on (the DevOps helpers and line 7) back to what they showed
> before, unless you changed them by hand after the sentence, and says which rows it set back.

## Behaviour by case

| Case | Result |
|---|---|
| Fresh machine, sentence at the block, screen `0` -> Strict | 1a No, 7 "As set on the website"; line "rows 1a, 7 were set back to their defaults."; policy has no grant, no `devopsInstall`, no `trustProfile` |
| Machine with a held grant for 1a, Strict policy, sentence, Strict | 1a not recorded (already Yes) -> stays Yes (= fresh Strict); 7 reset; line names only 7 |
| Sentence, 1a edited by hand (Yes or No), Strict | 1a keeps the owner's value; 7 reset; line names 7 |
| Sentence, 7 edited by hand, Strict | 7 keeps the owner's value; helper rows reset |
| Sentence, Strict, `0` + sentence again | rows Yes again, new record (re-narrowing resets them again) |
| Re-run that starts under Standard (policy already standard), Strict | no record, nothing reset, no line (rows were not pre-set in this run; unchanged behaviour) |
| `--devops-orgs` flag gave 1a Yes, sentence, Strict | 1a not recorded -> stays Yes (= the fresh value with that flag) |

## Acceptance criteria mapping

| AC | Where |
|---|---|
| 1 reset + line | `acceptStandard` records, `chooseStrict` restores, `editTrustProfile` says the line, `runScreen` re-renders |
| 2 hand-set value kept | `applyEdit` removes the row from `standardPreset` |
| 3 saved policy, nothing before save | unchanged `applyChoices` + single `writePolicy` in `setup.ts` |
| 4 Standard again | `acceptStandard` re-records from current values |
| 5 other rows unchanged | `chooseStrict` touches only recorded rows (plus its existing three fields) |
| 6 first run / acceptance unchanged | `askTrustProfile` untouched; `acceptStandard` writes the same values as today |
| 7 tests | below |

## Tests (builder)

Unit, pure (extend `test/setup-choices.test.ts`, or a new `test/setup-strict-reset.test.ts`), using `initialChoices` with
two offered orgs with helpers and one repository:

1. `chooseStrict(acceptStandard(c))`: helper `allow` and `devopsInstall`/`devopsInstallChosen` equal those of `c`;
   `standardPresetRows(acceptStandard(c))` is `['1a', '1b', '7']`; `standardPreset` absent afterwards.
2. `applyEdit(acceptStandard(c), '1a', true)` then `chooseStrict`: 1a stays true, 1b and 7 reset; mirror with `'7'`
   (set to true and to false): 7 keeps the owner's value, helpers reset.
3. `acceptStandard(chooseStrict(acceptStandard(c)))`: helpers and 7 Yes again; narrowing again resets again.
4. Other fields: every field of `chooseStrict(acceptStandard(c))` except `orgs[*].allow`, `devopsInstall*`,
   `trustProfile`, `standardAccepted`, `depsRepoIds`, `standardPreset` equals `acceptStandard(c)`'s (and `c`'s).
5. Held grant: `current.devops.agents = { [ORG_A]: AGENT_A }`: after accept + Strict, 1a is still true and not in
   `standardPresetRows`; an `applyChoices` on that result keeps the grant.
6. Never raises: for every row, the value after `chooseStrict` is <= the value before it.

Integration through `runSetup` (extend `test/setup-trust-profile.test.ts`, its `machine()`/`prompter()` helpers already
answer `choose` for "keep Standard"):

7. `prompter(STANDARD_ACCEPT_PHRASE, ['0'], '2')` on a fresh machine: saved policy has `devops.agents` `{}`, no
   `devopsInstall`, no `trustProfile`, no `dependencyInstallRepos`; output contains
   `Strict: rows 1a, 7 were set back to their defaults.`; the screen rendered after it shows 1a `No` and 7
   `As set on the website`.
8. Same with keys `['1a', '0']` (confirm keeps the default Yes): saved `devops.agents` `{ [ORG_A]: AGENT_A }`, no
   `devopsInstall`; line names only 7.
9. Keys `['0', '0']` with choose `'2'`: the second `0` asks the sentence again (the prompter returns it): saved
   `trustProfile` `standard`, grant present, `devopsInstall` true.
10. Nothing before save: in the prompter's screen-prompt answer, after the narrowing, assert the policy file does not
    exist yet (first run) or is byte-identical to before the run (re-run on a Strict machine).
11. Existing tests stay green: setup-choices, setup-trust-profile (incl. "item 0 narrowed to Strict drops the profile
    list" and "1a set to No leaves the grant unwritten"), setup, setup-stale-grant, trust-deps-repos,
    docker-choice-keep, installer-policy-seal, quiet-approvals.

Do not run `test/setup-e2e-browser.test.ts` (browser; testers). Some `runSetup` cases may hit the policy-write guard in an
agent sandbox (ledger, GWP-36); compare with the base commit before counting a failure.

## Risks

- The test prompter's `text` answers every "Standard profile" prompt with the same sentence; test 9 relies on that.
  A test that needs Enter at the block and the sentence later needs its own small queue.
- `structuredClone` copies `standardPreset`; `chooseStrict` must delete it on the clone, not on the input.
- Keep `standardPreset` out of anything serialized (it is not: `applyChoices` copies named fields only).

## Out of scope

The trust-profile gate, the sealed policy format, the Standard sentence and block, the per-repository dependency
allowance, and the Approvals page "Switch to Strict" (that acts on a saved policy, not on the setup screen).
