# A12.1 Runner trust profile (Standard / Strict) in the sealed local policy

## Question

How do we add a trust profile (`strict` | `standard`) to the runner's sealed local policy so routine DevOps actions
(checksum-verified tool downloads, clones and writes in the runner code folder, dependency installs for the project's
repositories, Docker through the gatekeeper) run without a local hold under Standard? Strict must stay exactly as 1.10.x,
the ceiling must stay above the profile, and only the workstation owner, on this computer, may change the profile.

## Findings (what the code does today)

| Action | Where it is decided | Held today? |
| --- | --- | --- |
| `env.ensure` ("Check again") | `policy/gate.ts` `gateEnvEnsure` | Held when `access.allowInstall` or `access.allowedPaths` is set. With the local `toolInstall` tick, no paths and setup done it returns `{run, toolsOnly}`: only checksum-verified downloads run (`runner.ts` `ensureToolsOnly`). Dependency steps and tools without a checksum are then `deferred` and the same command is held again (`runner.ts:3222`, built with `{...policy, toolInstall: false}`). |
| Dependency installs (`pnpm install`, ...) | `toolchain/ensure.ts` `installDependencies`, run only inside `env.ensure` | Run only in a full (not tools-only) run, so they always need a local yes. They run in the deps box, only for repositories the runner has a clone of (`findRepo`), and only in script-free modes unless `installScripts` allows that repository (`policy/installs.ts`). |
| Checksum-verified tool download | `ensure.ts` `ensureTool` (resolver path); `runner.ts` `toolchainEnsure` (`aom toolchain ensure` in the box); `box/tool-box.ts` `toolchainWriteDir` | Not held only with `policy.toolInstall === true` and setup done. |
| Clone by the runner (`repo.clone`) | `gateCommand`: not in `ALWAYS_HELD` → `run`; `repo/clone.ts` clones into `config.repoRoots[0]` | Never held (both profiles today). |
| Writes in the runner code folder (`config.repoRoots`) | `env.ensure` paths are held at the gate. At run time `localEnvEnsure` calls `narrowAccess` **without** `folderOk`, so env.ensure paths are always dropped anyway. DevOps box folders go through `narrowAccess(..., ceilingFolderOk, 'proxy')` and `grantPrecheck` (a code folder itself or a folder above it is never opened; a new folder inside it is). | `env.ensure` with any path: held. |
| Docker | `narrowAccess`: `allowDocker && ceiling.docker && docker === 'proxy'`. Request shifts run in the box with no hold (`devops-route.ts` → `box`). | Not held; capped by `ceiling.docker`. |
| `devops.task` | `gateDevopsShift`, reached through `devops-route.ts` only for runs outside the box (box missing, conflict work, release prep, `devops-outside`). | Held unless `devopsRequests: 'auto'`. |
| `deploy.exec`, `recipe.write`, `release.*`, secrets, `vault.delivery`, `vault.configure` (new remotes) | `gateDeploy`, `ALWAYS_HELD`, `gateReleasePrepare`, ... | Held. |

Seal: `integrity.ts` seals the raw JSON object as written (HMAC over `JSON.stringify` without `integrity`). A field that
is absent from the file is not part of the MAC, so an old file without `trustProfile` stays valid. `PolicyStore.read`
falls back to `DEFAULT_POLICY` on a bad seal, which then reads as Strict. Nothing in the server message path writes
`policy.json`: writes go only through `PolicyStore.update` from the CLI (`policy/cli.ts`) and the approvals page
(`window/api.ts` `applyChange`, a strict allow-list), and `assertNotAgentSession` refuses writes from an agent session.

Takeaway: of the four Standard actions, (b) clones and (d) Docker already run without a hold. The real new behaviour is
in `env.ensure`: under Standard, tool downloads **and dependency installs** run, and extra paths inside the code folder no
longer cause a hold. Toolchain downloads in the box and the outside-run tool folder follow the same "tool downloads
allowed" rule.

## Options

**A. Profile as a preset that rewrites existing ticks** (`toolInstall: true`, etc.) when chosen. Simple, but it loses
what the owner chose for those ticks, Strict is no longer "today's behaviour" after a narrow, and there is no
single list to adjust.

**B. Profile as its own sealed field, read through one constant (recommended).** `trustProfile` is stored as given; the
gates ask `profileAllows(policy, action)`. The existing ticks (`toolInstall`, `devopsRequests`, `hygiene`) keep their
meaning and are OR-ed in exactly where they are read today. Narrowing to Strict restores precisely what the ticks said.
The list of what Standard covers lives in one constant.

**C. Per-action allow-list in policy** (`trust: { toolInstall, codeFolder, deps, docker }`). Most flexible, but it is a
second set of ticks next to the old ones and makes the typed acceptance meaningless (what was accepted?).

Recommendation: **B**.

## Design

### 1. Data model (`apps/runner/src/policy/schema.ts`)

```ts
/**
 * A12: the trust profile chosen on this computer (Approvals on this computer, later the installer). `standard`: the
 * routine DevOps actions listed in `policy/trust-profile.ts` run without a local yes; `strict`: everything asks, as in
 * 1.10.x. Absent: strict. Never taken from the server.
 */
trustProfile: z.enum(['strict', 'standard']).optional(),
```

- Use `.optional()`, not `.default('strict')`: `DEFAULT_POLICY` and every existing write stay byte-identical (existing
  `policy-schema`, `policy-integrity` and `installer-policy-seal` tests unchanged), and the field is only written once it
  is chosen. `POLICY_VERSION` stays 1. The seal covers it automatically (it is part of the written object).
- A file with an unknown value (`"trustProfile": "open"`) fails the schema → `PolicyStore.read` error → defaults (Strict).

### 2. The one list (new `apps/runner/src/policy/trust-profile.ts`)

```ts
import type { Policy } from './schema.ts';

export type TrustProfile = 'strict' | 'standard';
export type ProfileAction = 'toolInstall' | 'codeFolderWrites' | 'dependencyInstalls' | 'dockerViaGatekeeper';

/**
 * What Standard allows without a local yes. THE place to adjust (owner decision pending, see docs/RUNNER.md).
 * The ceiling, setup pending and the deny lists still apply above every entry.
 */
export const STANDARD_ALLOWS: Readonly<Record<ProfileAction, boolean>> = {
  toolInstall: true,         // (a) checksum-verified tool downloads into the runner's toolchains folder
  codeFolderWrites: true,    // (b) clones and writes in a NEW folder inside the runner code folder (config.repoRoots)
  dependencyInstalls: true,  // (c) dependency installs for repositories cloned in the code folder (script rules unchanged)
  dockerViaGatekeeper: true, // (d) Docker only through the gatekeeper and only with ceiling.docker
};

/** Plain lines for the approvals page and docs (one per entry above, same order). */
export const STANDARD_DESCRIPTION: Readonly<Record<ProfileAction, string>> = { ... };

export const STANDARD_ACCEPT_PHRASE = 'I accept the Standard profile';

export const profileOf = (p: Pick<Policy, 'trustProfile'>): TrustProfile => p.trustProfile ?? 'strict';
export const profileAllows = (p: Policy, a: ProfileAction): boolean =>
  profileOf(p) === 'standard' && STANDARD_ALLOWS[a];

/** Tool downloads without asking: the old local tick OR the Standard profile, setup done either way. */
export const toolDownloadsAllowed = (p: Policy): boolean =>
  (p.toolInstall === true || profileAllows(p, 'toolInstall')) && p.setupDone === true;

/** Strictly inside one of the code folders (never the folder itself, matching `codeFolderRefusal`). Lexical, resolved. */
export function inCodeFolder(path: string, codeRoots: readonly string[]): boolean { ... }

/** The "beyond the profile" sentence for a held kind under Standard (null under Strict). */
export function beyondKind(p: Policy, kind: string): string | null { ... }
```

`beyondKind` texts (Standard only): `deploy.exec`/`deploy.commit_redeploy` → "a deploy is not part of the Standard
profile"; `recipe.write` → "writing a deploy recipe is not part of the Standard profile"; `devops.task` → "a DevOps run
outside the safety box is not part of the Standard profile"; others → "`<kind>` is not part of the Standard profile".
Setup pending under Standard adds "setup is not finished on this computer: the profile applies only after setup".

### 3. Gate (`apps/runner/src/policy/gate.ts`)

Hold decisions get an optional `beyond?: string[]`. Under Strict it is never set, and summary/detail/commandHash are
exactly today's (existing tests unchanged). Under Standard, a held decision gets the beyond lines appended to `detail`
(`\n\nBeyond the Standard trust profile on this computer:\n  - ...`) and the first one appended to `summary`
(`... (beyond Standard: write to /opt/foo is outside the runner code folder)`, sliced to 300). `commandHash` never
changes with the profile (an approval stays bound to the same request).

`gateCommand` ctx gains (all optional; absent = nothing is inside the profile, i.e. fail closed):

```ts
ctx: {
  remoteOf?: (repoId: string) => string | null;
  codeRoots?: readonly string[];                                   // config.repoRoots
  folderOk?: (path: string, roots: readonly string[]) => boolean;  // runner.ceilingFolderOk
}
```

`gateEnvEnsure(policy, payload, ctx)` new order:

1. Parse; `!widens` → `run` (unchanged).
2. Existing `toolInstall` tick path (unchanged, still first, so Strict + tick behaves as today).
3. **Standard** (`profileOf(policy) === 'standard'`), setup done:
   - `outside` = for each path: not `inCodeFolder` → `write to <p> is outside the runner code folder (<roots>)`
     (or `write to <p>: this computer has no runner code folder` when `codeRoots` is empty).
   - `overCeiling` = paths that are inside the code folder but `!folderOk(p, policy.ceiling.mountRoots)` (or mountRoots
     empty) → **refuse**: `the folder <p> is inside the Standard profile but beyond the most this computer gives DevOps
     (Approvals on this computer > folders DevOps may be given): nothing ran`. The ceiling wins over the profile, and a
     refusal is checked before a hold.
   - `outside` non-empty → hold (`kind: 'env.ensure'`, today's text + `beyond: outside`).
   - otherwise → `{ action: 'run', toolsOnly: true, withDeps: profileAllows(policy, 'dependencyInstalls') }`.
4. Strict: today's hold, byte for byte.

Setup pending under Standard: today's hold with `SETUP_PENDING_NOTE`, plus the setup beyond line.

Other gates take `beyond` from `beyondKind` when Standard: `gateDeploy`, `gateReleaseSign`, `gateReleasePrepare`,
`gateVaultWrite`, `gateVaultConfigure`, the `ALWAYS_HELD` branch of `gateCommand`, `gateDevopsShift` (its hold only) and
`gateHygiene`. Implement once: a small `withBeyond(policy, decision, extra?)` wrapper applied in `gateCommand` and at
the end of `gateDevopsShift`/`gateHygiene`, so each gate body stays as today. `repo.clone` stays `run` in both profiles.
Docker stays decided in `narrowAccess` (unchanged): the profile never sets `allowDocker`; the test matrix proves that
Standard does not open Docker where `ceiling.docker` is false or outside the gatekeeper (`'direct'`).

Export a helper for the re-hold after a tools-only run:

```ts
/** env.ensure held after its allowed part ran: today's text, plus what was left and why (Standard: beyond lines). */
export function heldEnvEnsure(policy: Policy, payload: unknown, left: string[]): GateDecision
```

### 4. Run time

- `GateDecision` run variant: `{ action: 'run'; toolsOnly?: boolean; withDeps?: boolean }`.
- `runner.ts runCommandGated`: pass `codeRoots: this.freshConfig().repoRoots` and `folderOk: this.ceilingFolderOk` to
  `gateCommand`; forward `withDeps` to `ensureToolsOnly(commandId, payload, { withDeps })` → `ensureEnv(p, { toolsOnly:
  true, withDeps })`.
- `ensureToolsOnly`: build the re-hold with `heldEnvEnsure(policy, payload, report.deferred)` instead of
  `gateCommand({...policy, toolInstall: false}, ...)`. Under Strict the result must equal today's (same summary, detail
  prefix and commandHash); under Standard each deferred tool reads `<tool> is not a checksum-verified download`.
- `toolchain/ensure.ts`: new dep `withDeps?: boolean`. In step 3, `if (deps.toolsOnly && !deps.withDeps)` defer
  (today), `else if (deps.installDependencies !== false) installDependencies(...)`. Nothing else changes: deps box,
  `planInstall` script-free modes, `installScripts`, registries, `access.allowInstall` check, `findRepo` (only clones the
  runner knows in its code folders).
- `runner.ts toolchainEnsure` (`aom toolchain ensure`): replace `policy.toolInstall !== true || setupPending(policy)` with
  `!toolDownloadsAllowed(policy)`.
- `box/tool-box.ts toolchainWriteDir`: same rule (`toolDownloadsAllowed`); widen its parameter type to include
  `trustProfile`.
- `localEnvEnsure` stays as is (env.ensure paths are still never mounted); Standard changes only whether the request is
  held.

### 5. Approvals page (`apps/runner/src/window/`)

`api.ts` state (`allows`): `trustProfile: profileOf(p)`, `trustProfileContents: Object.values(STANDARD_DESCRIPTION)`
(only entries that are true), `trustProfilePhrase: STANDARD_ACCEPT_PHRASE`.

`ChangeSchema` gains one strict entry:

```ts
z.object({
  action: z.literal('trust.profile'),
  profile: z.enum(['strict', 'standard']),
  accept: z.string().max(200).optional(),
}).strict(),
```

Handler:
- `strict`: `policyChange('trustProfile', (p) => grants.trustProfile(p, 'strict'), (p) => p.trustProfile ?? null)`. One
  click, no phrase.
- `standard`: `accept !== STANDARD_ACCEPT_PHRASE` (exact, case-sensitive) → audit `{ action: 'refused', target:
  'trust.profile' }` and `refuse(400, 'Type the sentence exactly to switch to Standard.')`; nothing written. Otherwise the
  same `policyChange` with `'standard'`.
- `policyChange` already writes the sealed policy (`PolicyStore.update` → `writeSealed`) and the audit line
  (`before`/`after`). An invalid or tampered policy makes `update` throw, so no widening on a bad seal.

`grants.ts`: `export function trustProfile(p: Policy, v: TrustProfile): Policy { return { ...p, trustProfile: v }; }`.
Update the header comment of `api.ts` (the fixed list) to name it.

`static/window.js`: a "Trust profile" block at the top of "What this computer allows":
- shows the current profile and the Standard contents list;
- under Standard: button "Switch to Strict (ask for everything)" that sends `{action:'trust.profile', profile:'strict'}`
  directly (no confirm dialog: one click);
- under Strict: a text field with the phrase shown above it and a "Switch to Standard" button, enabled only when the
  field equals the phrase; it sends `{action:'trust.profile', profile:'standard', accept}`;
- under Standard, the "download tools without asking" row shows as on and disabled with "included in Standard" (the
  stored tick is not changed).

No server path: the `trust.profile` change exists only in the page's allow-list and in `grants.ts`. Do not add it to any
server message handler, to `setup/offers`, or to anything the runner reports and reads back.

### 6. Docs (`docs/RUNNER.md`, under "Local permissions and approvals")

New subsection "Trust profile (Standard / Strict)": what each profile does, the exact Standard list (the four entries,
with their limits: setup must be done, ceiling and deny lists still apply, install scripts still per repository,
Docker only through the gatekeeper with the ceiling's Docker on), what is never in Standard (deploys, recipe writes,
release packaging and signing, secrets, provider keys, vault delivery writes, new vault remotes, DevOps runs outside the
box, writes outside the code folder, tools without a checksum), how to change it (Approvals on this computer: one
click to Strict, the typed sentence to Standard), that the server cannot change it, and that a policy without the field
is Strict. Add one row to the "Approvals on this computer" list of what the page may change.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Missing field = Strict, 1.10.x behaviour | `.optional()` + `profileOf` → strict; Strict branches unchanged; existing `policy-gate`, `gate-fixes-*`, `quiet-approvals*` tests pass unchanged. |
| Standard: tool install, clone, dependency install run without hold | `gateEnvEnsure` Standard → `run{toolsOnly, withDeps}`; `ensure.ts withDeps`; `toolDownloadsAllowed` in `toolchainEnsure`/`toolchainWriteDir`; `repo.clone` → run. |
| Standard env.ensure inside → run; path outside → held | `inCodeFolder` check in `gateEnvEnsure`. |
| Outside action held with exact beyond text | `beyond` lines (`write to /opt/foo is outside the runner code folder (...)`, `beyondKind`). |
| Ceiling wins | Standard paths beyond `ceiling.mountRoots` → refuse; Docker still via `narrowAccess`; setup pending still holds. |
| Approvals: one click narrow, typed widen, sealed + audited | `trust.profile` change, exact phrase, `policyChange` (seal + audit). |
| No server path; tampered policy rejected | Allow-list only; seal check unchanged (bad seal → defaults → Strict); test it. |
| Unit tests for every decision under both profiles | Matrix below. |
| Docs | Section 6. |

## Tests (unit only, new file `apps/runner/test/trust-profile.test.ts` plus additions)

Matrix, each under `strict` (absent field and explicit `'strict'`) and `standard`, setup done unless named:
- `env.ensure`: no widening → run; installs only → Strict hold (today's exact text) / Standard `run{toolsOnly, withDeps}`;
  path inside code folder + ceiling ok → Strict hold / Standard run; path outside code folder → both hold, Standard
  detail contains `write to /opt/foo is outside the runner code folder`; inside code folder but not under
  `ceiling.mountRoots` → Strict hold / Standard refuse; the code folder itself → Standard hold; no `codeRoots` given →
  Standard hold; setup pending → both hold with the note.
- `devops.task` (`gateDevopsShift`), `recipe.write`, `deploy.exec`: both hold; Standard detail contains the beyond line;
  commandHash identical across profiles.
- toolchain install: `toolDownloadsAllowed` (strict/no tick false, strict+tick true, standard true, setup pending false);
  `toolchainWriteDir` same.
- clone: `gateCommand(policy, 'repo.clone', ...)` → run in both.
- dependency install: `ensureEnvironment` with `toolsOnly + withDeps` runs the deps step through `depsExec`; with
  `toolsOnly` alone it is deferred (today).
- Docker: `narrowAccess` with `ceiling.docker` true/false, `'proxy'`/`'direct'`, under both profiles: identical results.
- Schema: missing → `profileOf` strict; invalid value → store error and defaults; sealed write with `trustProfile`
  re-reads `ok`; hand edit of the field after sealing → `bad` seal → defaults (strict).
- Approvals page (`window-page.test.ts` style): strict in one request; standard without `accept`, with a wrong phrase,
  with different case → 400 and nothing written, a `refused` audit line; exact phrase → written, sealed, audited with
  before/after; extra field → 403 (strict schema).
- Runner re-hold: `heldEnvEnsure` under Strict equals today's hold of `{...policy, toolInstall: false}` (summary, detail
  prefix, commandHash).

Run the existing runner unit suite to show Strict unchanged (with the hang limit). End-to-end suites are not run.

## Risks

- **Owner decision pending**: which actions Standard covers by default (asked through the manager). Built as the
  proposed four in `STANDARD_ALLOWS`; changing the list touches only that constant, its descriptions and the docs.
- **Ceiling vs. code folder**: if the code folder is not under `ceiling.mountRoots`, Standard env.ensure with paths is
  refused (by design). The refusal text names the fix; the installer card (GWP-30) should offer to add the code folder
  to the ceiling when Standard is chosen.
- **Refuse vs. hold**: under Standard a ceiling-beyond path refuses (AC "ceiling wins"); Strict still holds as today.
- **GWP-28** (grouping, same group, builds next) touches the same hold creation in `gate.ts`; keep `withBeyond` small
  and separate so the grouping can wrap it.
- **GWP-29** (park while a grant is missing) owns `devops-route.ts` refusals: do not change them here.
- `heldEnvEnsure` must keep the Strict text identical, or the existing quiet-approvals runner tests break.

## Out of scope

Installer and setup screens (GWP-30), passkey approvals (GWP-31), grouping (GWP-28), parking (GWP-29), reporting the
profile to the server or the Desk, a CLI command to change the profile.
