# Runner: bind deploy pins to the commit per deploy target

## Question

Today `deployPinCommit` is one boolean in the runner's local policy (`policy.json`). Off: a `--pin`ned deploy runs for
any new commit without asking. On: every pinned deploy on that runner (a UAT site included) waits for a passkey at each
new commit. The owner decided to keep pinned commits but per deploy target. How do we make the setting per target
(policy, gate, `approve --pin`, CLI, Approvals on this computer, migration, docs) without changing the passkey and
local-approval rules?

## Findings

### Today's code paths

| Where | What it does with the boolean |
| --- | --- |
| `apps/runner/src/policy/schema.ts:124-126` | `deployPins: Sha256Hex[]`, `deployPinCommit: boolean` (default false). Unknown fields are dropped when parsed. |
| `apps/runner/src/policy/deploy-pin.ts:26` `deployPinHashes` | Always returns `{ base, bound }`: `base` = whole command without the commit, `bound` = with `p.commit` (null when the payload has no commit). It does not read the policy, so it needs no change. |
| `apps/runner/src/policy/gate.ts:203-224` `gateDeploy` | `pinned` = bound hash listed (boolean on) or base hash listed (boolean off). `commitOnly` (base listed, bound not, boolean on) gives kind `deploy.commit_redeploy`, otherwise `deploy.exec`. `commandHash` = bound when on, else base. |
| `apps/runner/src/policy/grants.ts:155-167` | `deployPinCommit(p, on)` sets the boolean; `deployPinHeld(p, pin)` adds `base` and, when on, `bound`; `deployUnpin` only touches hashes. |
| `apps/runner/src/policy/cli.ts:192-196, 233-236, 441-450, 649-651` | `approve --pin` text and pin write; the `deploy pin-commit <on\|off>` verb. There is no "deploy settings" output today (only `guildwise-runner policy` prints the raw JSON). |
| `apps/runner/src/window/api.ts:315, 452, 566-570, 735-740` + `static/window.js:780-790` | State `deploy.pinCommit`; change `{ action: 'deploy.pinCommit', on }` through `policyChange` (audited); approve-with-pin calls `deployPinHeld`. |
| `apps/runner/src/setup/setup.ts:434, 496`, `setup/options.ts:31, 99, 232` | `--deploy-pin-commit` / `DEPLOY_PIN_COMMIT` sets the boolean to true; the summary prints "pinned to the commit". |
| `passkey-kinds.ts` | `deploy.commit_redeploy` is already a passkey kind; the server (`workstation-holds.ts`) and the web (`WorkstationApprovals.tsx`) already know it. No change. |
| `held.ts`, `approved-requests.ts` | Import only `canonicalJson`/`sha256Hex`; they never read the setting. No change. |
| `HeldRecord.pin` | `{ base, bound }` only, no target id. The held deploy's payload (with `target.id`) is in `r.replay.body.payload`. |

### Which target id the runner sees at gate time

`DeployExecPayload.target.id` (`packages/shared/src/delivery/protocol.ts:189`). The server fills it from the
`deploy_targets` row (`apps/server/src/delivery/runs.ts:1076`): it is the deploy target's UUID, the same id the website
shows and uses for the target. The schema allows `null`. The server always sends a row id today, but the runner must
handle `null`.

- **Renamed target:** the id stays the same, so the per-target setting carries over. The name is part of the base pin
  hash (`deployPinHashes` hashes `target.name`), so a rename already makes the next deploy a changed command
  (`deploy.exec`, local yes). That is today's behaviour and does not change.
- **Removed target:** the server never sends its id again. A leftover id in the list matches nothing and is ignored.
  The CLI and the page show it as "not seen on this computer" and let you turn it off. It is never an error.

### "Known deploy targets" do not exist on the runner today

The runner keeps no list of deploy targets. `setup-offers.json` (orgs, repos) has none, and the policy has only hashes.
The closest example is `DeployHosts` (`box/egress-allow.ts:118`), a small local file of the hosts this computer deployed
to, written when a deploy reaches the runner. So the page's "one toggle per known target" needs a new source, and so
does the card's "true becomes every currently known target".

### Migration and the policy seal

`PolicyStore.read()` (`store.ts:96-101`) checks the seal on the **raw** file body (`checkSeal`) and parses the schema
**after** that. `accept()`, `adopt()`, `update()`, `writeSealed()` and `setup/policy-file.ts` all go through
`PolicySchema.parse`. So a migration done inside the schema parse:

- leaves the file and its seal as they are, so the old sealed file still verifies;
- runs the same way on every read, in memory, and repeats cleanly until the next write;
- is written back in the new shape (and sealed with the existing key) on the next CLI, setup or page write. The old
  boolean is never written again, because the schema strips unknown fields.

Pins (`deployPins`) and held records are not touched, so nobody is asked to approve again.

### Baseline

These runner unit suites pass on the base commit (197 tests): `policy-gate`, `policy-approvals`, `policy-schema`,
`window-server`, `setup`, `policy-passkey-approvals`, `held-groups`, `quiet-approvals`. Run them with
`AOM_SHIFT_TOKEN`/`AOM_SHIFT_ID` unset (`env -u AOM_SHIFT_TOKEN -u AOM_SHIFT_ID pnpm --dir apps/runner exec vitest run ...`).
Inside a shift they fail on `assertNotAgentSession`; that comes from the test environment, not from a bug.

## Options

### A. Where "known targets" come from

| Option | For | Against |
| --- | --- | --- |
| A1. Server offers: add `deployTargets` to `SetupOffersWire`, sent with every `welcome` | Targets appear before their first deploy | Changes the server and the protocol; old servers send nothing; it widens a card that should only touch the runner |
| **A2. Local "seen targets" file written when a deploy reaches the gate** (like `DeployHosts`) | Runner only; every target that can matter has been seen, because a pin can only exist after a deploy was held and approved on this runner | A target shows up only after its first deploy request (the CLI accepts any UUID, so you can still list one in advance) |
| A3. Derive from held records | No new file | Held records expire; approved and pinned targets vanish from the list |

**Choice: A2.** The file is for display only: it supplies names for the toggles. The decision reads only the policy list.

### B. What the old `true` migrates to

| Option | For | Against |
| --- | --- | --- |
| B1. Enumerate the known targets at migration | Matches the card's wording | Parsing is pure and the runner has no target list at load time. Right after the upgrade the seen file is empty, so `true` would become `[]`: every pinned production deploy would then run any new commit without asking. That silently widens access, the opposite of the constraint. A target added later would also be unbound, unlike today's `true`. |
| **B2. A wildcard entry `"*"` = every target, new ones included** | Exactly today's `true`, including targets without an id and targets added later; pure; fails closed | The list holds one value that is not an id. The page and the CLI show it as its own row, "Every deploy target (also new ones)". |

**Choice: B2.** It is what the parent card says ("on means all targets, off means none") and keeps the rules unchanged.
The child card's AC wording "lists every known target" is met in effect: after migrating `true`, every target id
(seen, unseen, or `null`) counts as listed. The CLI and the page show the setting as "every deploy target" plus each
seen target as on. The unit test asserts this through `pinsCommitFor`.

### C. Turning one target off while "every target" is on

Turning it off could silently replace `"*"` with "the seen targets minus this one", but that changes how the other
targets are stored and quietly unbinds targets added later. **Choice: refuse with the fix.** "Every deploy target is
bound to its commit. Turn that off first (`guildwise-runner deploy pin-commit off`, or untick 'Every deploy target' on
the page), then turn it on for the targets you want." This keeps the AC "changes only that target" literally true. The
UAT runner is in this state only if its boolean was on.

## Design

### 1. Schema and migration: `apps/runner/src/policy/schema.ts`

```ts
/** A deploy target id (the server's deploy target UUID) or "*": every target, also ones added later and ones without an id. */
export const PIN_COMMIT_ALL = '*';
const PinCommitTarget = z.union([z.uuid(), z.literal(PIN_COMMIT_ALL)]);

// in the object, replacing deployPinCommit:
/** Deploy targets whose pins also bind the commit [rv4-5, GWP-11]: a new commit of a pinned command is held as
 *  deploy.commit_redeploy (passkey). Unlisted targets: a pinned command redeploys any commit. A stale id is ignored. */
deployPinCommitTargets: z.array(PinCommitTarget).max(200).default([]),

/** The boolean of before (deployPinCommit): true (or anything but false) -> ["*"], false -> unchanged. Never written again. */
export function migrateLegacyPolicy(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('deployPinCommit' in raw)) return raw;
  const { deployPinCommit, ...rest } = raw as Record<string, unknown>;
  if (deployPinCommit === false) return rest;
  return { ...rest, deployPinCommitTargets: [PIN_COMMIT_ALL] };
}

const PolicyObjectSchema = z.object({ ... }).superRefine(...);   // today's body, renamed
export const PolicySchema = z.preprocess(migrateLegacyPolicy, PolicyObjectSchema);
export type Policy = z.infer<typeof PolicySchema>;

/** Does this target's pin bind the commit? */
export const pinsCommitFor = (p: Policy, targetId: string | null): boolean =>
  p.deployPinCommitTargets.includes(PIN_COMMIT_ALL) || (!!targetId && p.deployPinCommitTargets.includes(targetId));
```

- If a file somehow holds both fields, a true boolean wins as `["*"]` (more approvals, never fewer); `false` keeps the
  list.
- A non-boolean leftover value binds all targets (fail closed); before this change it made the whole policy invalid.
- No refine for duplicates: the grant operations dedupe (a `Set`), so a duplicate never makes the policy invalid. Keep
  `.max(200)`.
- TypeScript removes `deployPinCommit` from `Policy`, so the compiler points at every reader.

### 2. Gate: `apps/runner/src/policy/gate.ts` `gateDeploy`

```ts
const bind = pinsCommitFor(policy, p.target.id);
const pinned = bind ? !!hashes.bound && policy.deployPins.includes(hashes.bound) : policy.deployPins.includes(hashes.base);
...
const commitOnly = bind && !!hashes.bound && policy.deployPins.includes(hashes.base) && !pinned;
...
commandHash: bind && hashes.bound ? hashes.bound : hashes.base,
```

Nothing else changes. A changed command misses the base pin, so it is `deploy.exec` (local yes), listed or not. A listed
target whose payload has no commit (`bound === null`) is `deploy.exec`, as with today's `true`. The setup-pending note
is unchanged.

Truth table (setup done):

| Target | base pinned | bound pinned | Result |
| --- | --- | --- | --- |
| unlisted | yes | any | run |
| unlisted | no | any | hold `deploy.exec` (local) |
| listed | yes | yes | run |
| listed | yes | no (new commit) | hold `deploy.commit_redeploy` (passkey or local) |
| listed | no | - | hold `deploy.exec` (local) |

### 3. Grants: `apps/runner/src/policy/grants.ts`

```ts
/** `deploy pin-commit on|off` without a target: every target ("*") or none. */
export function deployPinCommitAll(p: Policy, on: boolean): Policy {
  return { ...p, deployPinCommitTargets: on ? [PIN_COMMIT_ALL] : [] };
}

/** One target on or off; refuses turning one off while "*" is set (see design C). Only that id changes. */
export function deployPinCommitTarget(p: Policy, targetId: string, on: boolean): Policy {
  if (!UUID_RE.test(targetId)) throw new Error('a deploy target id is a UUID');
  const cur = p.deployPinCommitTargets;
  if (!on && cur.includes(PIN_COMMIT_ALL)) throw new Error(ALL_IS_ON_MESSAGE);
  const next = on ? [...new Set([...cur, targetId])] : cur.filter((t) => t !== targetId);
  return { ...p, deployPinCommitTargets: next };
}

/** `approve --pin`: the base hash, and the commit-bound one when THIS target binds the commit. */
export function deployPinHeld(p: Policy, pin: NonNullable<HeldRecord['pin']>, targetId: string | null): Policy {
  const add = [pin.base, ...(pinsCommitFor(p, targetId) && pin.bound ? [pin.bound] : [])];
  return { ...p, deployPins: [...new Set([...p.deployPins, ...add])] };
}

/** The deploy target id of a held deploy (from its replay payload), or null. */
export function heldDeployTargetId(r: HeldRecord): string | null { /* DeployExecPayloadSchema.safeParse(r.replay.body?.payload)?.data.target.id ?? null */ }
```

- Turning "on" for a target that is covered by `"*"` already is a no-op that still succeeds. Remove the old
  `deployPinCommit` function.
- `deployPinHeld` always adds `base`, so later toggling works both ways. Listing a target after its pin was approved
  makes its next deploy a `deploy.commit_redeploy` (fail closed, passkey). Unlisting makes it run.

### 4. Seen deploy targets: new `apps/runner/src/policy/deploy-targets-seen.ts`

- File `<policy dir>/deploy-targets.json`, next to `held/`, so the CLI, the page and the runner all reach it through
  `store.dir`. Written with `writeFileAtomic` mode 600 and sealed with `sealIfKeyed(dir, ...)`. On read, `checkSeal`
  `bad`/`unsealed` gives an empty list: names are then not shown, ids still are.
- Entry: `{ id: uuid, name: PlainName(80), kind: string(20), env: string(40), projectKey: string(10), seenAt: iso }`.
  At most 200 entries, newest `seenAt` first; the same id is replaced. Lenient per-entry parse (as `setup/offers.ts`).
- API: `class DeployTargetsSeen { constructor(dir); list(): SeenTarget[]; record(p: DeployExecPayload, now): void }`.
  `record` is best effort (try/catch), and skips a `null` id.
- Written by the runner in `runner.ts` where commands are gated (around line 3405, `gateCommand(...)`): for
  `command === 'deploy.exec'`, parse with `DeployExecPayloadSchema.safeParse` and call `record` **before** the decision.
  That way a target whose first deploy is held already has a toggle. `assertNotAgentSession` is not needed: the runner
  process writes it, as it does held records.
- It never decides anything; only `policy.deployPinCommitTargets` does.

### 5. CLI: `apps/runner/src/policy/cli.ts`

- `deploy pin-commit <on|off> [--target <id-or-name>]`. Without `--target`: every target (`"*"`) or none, as today's
  verb. With `--target`: a UUID is taken as is, even if not seen yet (say so: "not seen on this computer yet"). A name
  is matched case-insensitively against the seen targets; no match or several matches gives an error that lists the
  ids. Afterwards print the deploy settings.
- New `deploy settings` (no arguments) prints the mode, the number of pins, and the targets bound to the commit:

  ```
  deploys        ask
  pins           3 pinned deploys (redeploy unattended while unchanged)
  pinned to the commit (a new commit asks again; a passkey may approve it):
    every deploy target (also new ones)        <- only when "*" is set
    on   Production (production, GWP)   3f2a....-....
    off  Test site (test, GWP)          9c1d....-....
    on   5b7e....-.... (not seen on this computer)
  ```

  Rows = seen targets ∪ listed ids (minus `"*"`); a listed id with no seen entry is marked as such.
- `deploySettings(d, what, value, opts?: { target?: string })` keeps its name. `'pin-commit'` with a target calls
  `grants.deployPinCommitTarget`, without one `grants.deployPinCommitAll`. Add `deploySettingsShow(d)` and give
  `PolicyCliDeps` an optional `deployTargets?: () => SeenTarget[]` (default `new DeployTargetsSeen(store.dir).list()`).
- `approve`: line 192, pick the text with `pinsCommitFor(policy, heldDeployTargetId(r))`. Unlisted text names
  `guildwise-runner deploy pin-commit on --target <id>`. Line 235 calls `grants.deployPinHeld(p, pin, heldDeployTargetId(r))`.
- Update the doc comment at line 155.

### 6. Approvals on this computer: `apps/runner/src/window/api.ts`, `static/window.js`, `server.ts` deps

- State (line 315): `deploy: { mode, pins, pinCommitAll: boolean, targets: [{ id, name, env, kind, projectKey, pinCommit, seen }] }`.
  It uses the same union as the CLI. `pinCommit` = `pinsCommitFor(p, id)`.
- Change schema (line 452): `{ action: 'deploy.pinCommit', target: z.union([z.uuid(), z.literal('*')]), on: z.boolean() }.strict()`.
  - `target: '*'` calls `grants.deployPinCommitAll`.
  - A UUID calls `grants.deployPinCommitTarget`. Turning one **on** is allowed only for a seen or listed id (403
    otherwise, as with `repo.scripts` for unoffered repos). Turning one off is allowed for any listed id.
  - A refusal from the grant (all is on) gives 409 with its message.
  - Go through `policyChange(\`deployPinCommitTargets:${target}\`, set, (p) => target === '*' ? p.deployPinCommitTargets.includes('*') : pinsCommitFor(p, target))`
    so it is audited like every other change.
- Approve with pin (line 569): `grants.deployPinHeld(p, pin, grants.heldDeployTargetId(r))`.
- `WindowDeps` gets an optional `deployTargets?: () => SeenTarget[]` (default from `deps.policy.dir`). Wire it in
  `server.ts` `startApprovalsWindow` the same way as `offers`.
- `window.js` (around line 780): replace the single check with a small block "Pinned publishes must also match the exact
  version (a new version asks again; a passkey can approve it)":
  - one check "Every target, also new ones" (`target: '*'`);
  - then one check per target, labelled `name (env, projectKey)`, with a stale one labelled "not seen on this computer".
  - While "every target" is on, the per-target checks show ticked and disabled, with the hint "untick 'Every target'
    first".
  - Confirm texts: on = "Make pinned publishes to <name> ask again for every new version?"; off = "Let pinned publishes
    to <name> run any new version without asking?".
- `scripts/approvals-screenshots.ts`: add two seen targets to the fixture's `deploy-targets.json` (a production-like
  target listed, a test site unlisted) and set `deployPinCommitTargets` to the first. Refresh
  `docs/guide/assets/approvals-allows.jpg` if Playwright/chromium is available, otherwise say so in the handoff.

### 7. Setup: `apps/runner/src/setup/setup.ts`, `options.ts`

- Line 434: `next.deployPinCommitTargets = opts.deployPinCommit ? [PIN_COMMIT_ALL] : current.deployPinCommitTargets;`.
  The flag and env var keep their meaning: every target. Mention `--target` in the help text.
- Line 496 summary: `, pinned to the commit for every target` / `for N targets` / nothing.

### 8. Docs

- `docs/USER-GUIDE.md`:
  - **3.4c "What this computer allows"**: one tick per deploy target for "pinned publishes must match the exact
    version", plus "every target". Explain that a new version for a ticked target waits for a passkey (or the computer),
    while an unticked target re-publishes unchanged commands for any version.
  - **3.4 held items paragraph** (line 396): "a redeploy at a new commit *of a deploy target bound to its commit*".
  - A short "Pinning a production deploy" note: you may now `--pin` the production deploy and bind only that target
    (`guildwise-runner deploy pin-commit on --target <id or name>`, `deploy settings`). The test site stays unbound and
    deploys by itself after a merge.
  - The migration sentence: "Runners that had pinning to the commit on keep it for every target; off stays off."
- `docs/RUNNER.md` line 1050 table row and line 932: `deploy pin-commit <on|off> [--target <id|name>]`, `deploy settings`,
  `deployPinCommitTargets` (`"*"` = every target), the stale-id rule, the seen-targets file.
- `packages/shared/src/release/user-guide.ts` holds no text about pins (it is the guide parser), so it needs no change.
  The GWP-11 docs live in the Guildwise-Cloud repository and belong to the follow-up card (N2b). They are not changed
  here.

## Acceptance criteria and tests

| AC | Design | Test (apps/runner/test) |
| --- | --- | --- |
| Listed target, new commit, held as `deploy.commit_redeploy`, passkey-approvable | §2 `bind` | `policy-gate.test.ts`: policy `{deployPinCommitTargets:[T], deployPins:[base,bound]}`, payload with another commit: kind `deploy.commit_redeploy`, `passkeyMayApproveRecord` true. Plus one case in `policy-passkey-approvals.test.ts` that approves such a hold. |
| Unlisted target, new commit, runs | §2 | `policy-gate.test.ts`: list holds another id (and an empty list), base pinned: `run`. |
| Changed command needs the local yes, listed and unlisted | §2 | `policy-gate.test.ts`: host or recipe changed, for both: `deploy.exec`, `passkeyMayApprove('deploy.exec')` false. |
| Migration true / false / already migrated / seal | §1 | `policy-schema.test.ts`: `parsePolicy('{"deployPinCommit":true}')` gives `["*"]` and `pinsCommitFor(p, anyUuid)` and `pinsCommitFor(p, null)` true; false gives `[]`; `parse(parse(x)) === parse(x)`; output has no `deployPinCommit`. A store test: a file sealed with the old boolean reads with `error: null`; after `update(x => x)` the file has `deployPinCommitTargets` and no boolean, and reads `ok` again. |
| `approve --pin` honours the target | §3, §5 | `policy-approvals.test.ts` (rewrite the test at line 160): listed target adds base and bound; unlisted adds base only. Same for the page in `window-server.test.ts`. |
| CLI on/off per target; settings output | §5 | New cases in `policy-approvals.test.ts` (or a new `deploy-pin-commit-cli.test.ts`): on for T1 leaves T2; off for T1 leaves T2; name resolution; refusal while `"*"`; output lists each row. |
| One toggle per target on the page | §6 | `window-server.test.ts`: state lists the seen targets; `{action:'deploy.pinCommit', target:T1, on:true}` changes only T1; an unknown id `on` gives 403; audit line written. Update the existing test at lines 625-645 (`deploy.pinCommit` now needs `target`). |
| UAT scenario | whole | Tester and UAT: one runner, the prod-like target listed, the test site unlisted (see the test plan in the card). |
| Docs | §8 | Review. |

Existing tests to adjust because of the boolean: `policy-gate.test.ts:106`, `policy-approvals.test.ts:160`,
`policy-schema.test.ts:25,55`, `setup.test.ts:158,197,206,335`, `window-server.test.ts:635-644`. Spreads such as
`set({ deployPinCommit: true })` still work through the migration, but prefer the new field in rewritten cases. No E2E
spec mentions the setting.

## Risks

- **Silent widening at upgrade:** avoided by B2. Enumerating targets would have unbound production; `"*"` keeps it bound.
- **Seen file tampering** (an agent swaps names so the owner unticks the wrong target): the file is sealed, both the
  page and the CLI show the id, and the file never decides anything.
- **Zod `preprocess` wrapper:** `PolicySchema` becomes a pipe. Only `.parse`/`.safeParse` are used on it (checked: store,
  setup/policy-file, tests), so nothing calls `.shape`.
- **Null target ids:** only `"*"` binds them. Documented.
- **Size:** about 300 to 450 changed lines across policy, CLI, window (TS and JS), runner, setup, tests and docs.
  Recorded as large.
