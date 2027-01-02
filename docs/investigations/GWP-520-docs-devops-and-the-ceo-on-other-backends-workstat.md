# GWP-520: Docs for DevOps and the CEO on other backends, the workstation model switch and the override paragraph (design)

Status: design, 2026-12-22, revised 2026-12-23 after GWP-518 and GWP-519 landed (base `0ff1e4094`). Docs and UI text
only; no behaviour change. Section 6 records how each assumption about GWP-519 was checked against the landed code.

**Revision 2026-12-23 (assumptions 2 and 6).** GWP-519 landed with the E2 result: on opencode the outer box runs with the
guard shell, but release prep and read-only scans are still refused. It also already rewrote some of the texts this design
listed. The opencode wording below is now concrete (E2), and the work list leaves out what GWP-519 already did. Assumptions
1, 3, 4 and 5 hold as written.

## 1. The question

Now that GWP-519 lets DevOps run on opencode with the guard shell, the docs and in-app texts must:

1. say which runtimes and backends DevOps can run on, which it still cannot, and what the CEO can run on;
2. say where DevOps cannot follow the workstation model switch, and why;
3. remove the sentence in the user guide's workstation override paragraph that says the CEO and DevOps "normally need a
   Claude login";
4. remove any help text, notice or guide paragraph that still says DevOps is refused on opencode or that the CEO needs a
   Claude login;
5. leave the user guide tests passing.

## 2. Findings

### 2.1 The rules in the code (base `0ff1e4094`, after GWP-519)

All of these come from `packages/shared/src/models/runtimes.ts` (`devopsRuntimeProblem`, `devopsWorkProblem`,
`claudeBackendRoleProblem`, `ceoFullPowerProblem`), from `apps/runner/src/policy/devops-route.ts` (`devopsOuterProblem`:
`devopsWorkProblem` plus the opencode guard shell probe) and from the Claude adapter's start and chat guards.

| Where DevOps runs | Inner box (requests) | Outer box (approved job, resume, `aom devops-outside`) | Read-only scan | Release prep | DevOps chat |
|---|---|---|---|---|---|
| Claude Code, Claude model | yes | yes (hook guard) | yes | yes | yes |
| Claude Code, gateway (a local model too) | yes | yes | refused (all three guarantees) | refused (all three) | refused (`devopsBackendUnboxed`, `claude-code.ts:2683`) |
| Claude Code, Bedrock / Vertex | refused (all three: the box proxy does not sign or mint these credentials) | refused | refused | refused | refused |
| opencode (Linux, WSL2) | yes | **yes, with the guard shell** (no Docker gatekeeper and no tool-folder write yet; refused, naming the approval ceiling, on a computer where the guard shell cannot run) | refused (all three) | refused (approval ceiling) | yes, inner box |
| Gemini CLI, Codex | refused (all three) | refused | refused | refused | refused |

The bold cell is what GWP-519 changed. Checked: `devopsWorkProblem('opencode', '', w)` is `null` for `box` and `outer`
(with `env.guardShellMissing` unset), and returns a guarantee-named refusal for `scan` (all three) and `prep` (approval
ceiling). The tidy-up routine (hygiene) starts no AI session and runs on every runtime.

CEO (GWP-444, `ceoFullPowerProblem`, unchanged by GWP-519): it runs restricted (actions through `aom ceo ...`, shell
limited to `aom`) on every runtime and backend. Full power needs Claude Code on a Claude model. The only place it is refused
is Codex in its own sandbox (macOS). `apps/web/src/help/articles/your-ceo.md` ("On other runtimes and models") and the
table's footnote 1 already say this correctly.

### 2.2 The workstation model switch and DevOps (where DevOps cannot follow it)

Unchanged by GWP-519 (checked on the landed code):

- `resolveRoute` (`packages/shared/src/models/workstation-override.ts`, runtime `'claude-code'` at line 76): when the switch
  is on, every agent runs on **runtime `claude-code`** with the switch's `bedrock:`, `vertex:` or `gateway:` model. This
  includes a DevOps engineer hired on opencode. While the switch is on, the opencode rules therefore do not apply to it.
- `backendRoleProblem` (`apps/runner/src/adapters/claude-backend.ts:33-41`) lets the exact switch pair through for the CEO
  and DevOps. This is the GWP-462 exception, and it is still the only check that reads `workstationOverride`. A search
  of `apps/runner/src` finds no other reader.
- `devopsWorkProblem` / `devopsOuterProblem` (runner routing, before anything is held), the start guard
  (`claude-code.ts:1646-1652`: a DevOps engineer on a backend model runs only in the runner-built box) and the chat guard
  (`claude-code.ts:2682-2683`) all judge the backend model **without** the switch exception. Result:
  - **Switch on a gateway** (a local model too): DevOps requests run in the inner box and, after a yes, the outer box. DevOps
    chats, read-only scans and release prep are refused, naming the three guarantees. They would run outside the box, and
    only the box's model proxy may carry a backend credential for DevOps.
  - **Switch on Bedrock or Vertex AI**: every kind of DevOps work on that workstation is refused, naming the approval
    ceiling, worktree protection and grant folders. The box's model proxy does not yet sign Bedrock requests (SigV4) or
    mint Vertex tokens, and a backend credential never enters the box (`DEVOPS_BOX_BACKENDS = ['gateway']`). GWP-521 and
    GWP-522 are planned for this and have not landed.
  - Nothing falls back to Claude: `resolveRoute` "never falls back to Claude", and the runner refuses the work (shift
    rejected with `runtime_role_refused`). To let DevOps do that work, the owner turns the switch off (with a Claude
    sign-in) or chooses a gateway.
- The CEO under the switch runs restricted. A backend model has no full power (`ceoFullPowerProblem`), so its
  standing-order turns are refused.

**Why** (the sentence the docs need): DevOps's model calls must go through the safety box's model proxy, which adds the
credential outside the box. Only a gateway's token can be added that way today.

### 2.3 Text that is wrong or incomplete (search of docs and help texts on base `0ff1e4094`)

Search terms: "Claude login", "DevOps" with "refuse"/"opencode", "normally need", "DevOps' included", "one backend",
"workstation override", "owner's own Claude login", "HARNESS_REFUSED_ROLES".

| File:line (base `0ff1e4094`) | Text | Verdict |
|---|---|---|
| `docs/USER-GUIDE.md:1872` | "the CEO's and DevOps' included (they normally need a Claude login; the owner's switch is the one exception…)" | **Wrong**: backlog item 3. Rewrite (4.1 b) |
| `docs/USER-GUIDE.md:404` | "DevOps works in a safety box … The boxes never hold your Claude login: the runner adds it on the way out" | Incomplete: reads as Claude-only. Add the gateway and opencode keys, and a pointer to the table (4.1 a) |
| `docs/USER-GUIDE.md:1708` (4.22 "Full power in your own chat") | does not say where the CEO runs | Add one sentence (4.1 c) |
| `docs/USER-GUIDE.md:2441` | "DevOps runs on opencode in the runner's box" | Vague after GWP-519: name the inner and outer box and what is still refused (4.1 d) |
| `docs/USER-GUIDE.md:2453` = `docs/RUNNER.md:2013` (DevOps row of the shared table) | opencode cell: "yes in the inner box (Linux, WSL2); outer-box work and release prep refused (approval ceiling), scans refused (all three)" | **Wrong after GWP-519** (not touched by it): change in both files (4.1 e) |
| `docs/RUNNER.md:1943` (last sentence of the Claude Code backends paragraph) | "With the workstation override on … the CEO and DevOps run on exactly that backend and model too (`backendRoleProblem` lets exactly that pair through)" | **Wrong for DevOps**: Bedrock and Vertex are refused, and on a gateway only requests run (4.2 a) |
| `docs/RUNNER.md:1997` (sandbox parity row) | "DevOps: opencode in the runner's inner box, and in the outer box with the runner's guard shell (…; scans and release prep refused)" | **Already correct** (GWP-519). No change |
| `docs/RUNNER.md:4255` ("Inner box, no click") and the "Refused before anything is held" bullet | way-out wording, `devopsOuterProblem` | **Already correct** (GWP-519). No change |
| `docs/RUNNER.md` "DevOps on every runtime and backend" (from 4276) | opencode bullet and Tests bullet | **Already correct** (GWP-519). Only the switch bullet is missing (4.2 c) |
| `docs/ARCHITECTURE.md:2926` (Claude Code on Bedrock, Vertex AI or a gateway) | "(`claudeBackendRoleProblem`: only DevOps and the CEO are refused: they work with the owner's own Claude login and full workstation access, which a backend credential cannot give)" | **Wrong** (stale since GWP-443 and GWP-444) (4.3) |
| `docs/ARCHITECTURE.md` runtime-agnostic role check | "`HARNESS_REFUSED_ROLES` (DevOps, CEO)" | **Already fixed** by GWP-519 ("no role is refused on them as such"). No change |
| `docs/ARCHITECTURE.md` Codex paragraph | "Roles its sandbox cannot confine (DevOps, CEO, …) are refused" | Stale for the CEO (restricted in the harness box). Optional fix (4.3) |
| `apps/web/src/help/articles/devops-and-hygiene.md:37` | "Today that is Claude Code …, a gateway …, and **opencode** on Linux." | Incomplete: say inner and outer box with the guard shell (4.4) |
| `apps/web/src/help/articles/devops-and-hygiene.md:43` | "Release prep and the read-only repository scans on opencode: …" | **Already correct** (GWP-519, E2). No change |
| `apps/web/src/help/articles/devops-and-hygiene.md` (after the gateway-chat bullet, :44) | no word on the workstation switch | Add a switch bullet (4.4) |
| `apps/web/src/help/articles/workstations-and-installer.md:343` | "including the CEO's and the DevOps engineer's" | Incomplete: add the limits (4.5) |
| `apps/web/src/components/workstations/WorkstationModelSwitch.tsx:86-88` (help text of the switch) | "every shift on this workstation, the CEO's and DevOps' included, runs on the backend you choose" | Incomplete: add one sentence (4.6) |
| `docs/investigations/GWP-462-…md` 2.4 and D4.2 | "The CEO and DevOps refuse backend models today" / "The DevOps engineer still runs outside the agent sandbox with its usual guard" | History. **Annotate only** (4.7) |
| `docs/design/ceo-front-door.md` section 8 | `aom ceo devops`, routing, the UI change | Nothing says DevOps or the CEO needs Claude. Optional one-line pointer (4.8) |
| `docs/design/ceo-front-door.md` 0.1 ("Only `claude-code` … is registered") | "What exists today" at the design date | History: leave |
| `apps/server/src/commands/workstation-notices.ts` `claudeAuthText` | "Claude login expired … Agents on X cannot work until Claude Code is signed in again" | About the claude-code runtime; already closed while the switch is on. **No change** |
| `apps/server/src/commands/claude-account-notices.ts` | per-project Claude account notices | About Claude accounts only. **No change** |
| `apps/server/src/commands/shifts.ts` | "The Claude login on this workstation has expired, so the shift could not run" | Only for a shift that needed it. **No change** |
| `apps/web/src/help/articles/agents.md:90` | "if the Claude login itself expires, agents on that workstation pause" | About Claude-model agents. **No change** |
| `apps/web/src/help/articles/your-ceo.md:16` | CEO on every runtime; full power needs Claude Code on a Claude model | Correct. **No change** |
| `apps/runner/src/box/launch.ts`, `claude-code.ts` `NEEDS_API_KEY` | Claude login credential comments / refusal for a Claude-model DevOps box | Code, correct. **No change** |
| `packages/shared/src/models/runtimes.ts` | the old `backendRoleRefusal` text ("owner's own Claude login") | **Removed** by GWP-519 (`bccd52e89`: "drop the dead harness and backend role refusals"). Risk R3 is closed |
| `docs/design/ceo-agent-v2.md`, `cloud-workstations-and-forges.md`, `integrations-page.md` | Claude login in old designs | Superseded design history. **No change** |
| `docs/guide/guide.html` | generated from `USER-GUIDE.md`, still holds the old sentence | Regenerate (4.9) |

Line numbers are on base `0ff1e4094`. The builder finds each place by its text.

Note on the card's "packages/shared/src/release/user-guide.ts": that file is the release-prep guide *editor* (section
numbering, scrubbing). It holds no guide text. The guide text is `docs/USER-GUIDE.md`. The AC5 tests are
`packages/shared/test/user-guide.test.ts` (it reads the real guide's contents block) and
`packages/shared/test/role-runtime-docs.test.ts` (the DevOps/CEO table must be byte-equal in `USER-GUIDE.md` and
`RUNNER.md`).

## 3. Options

| | A. Text only, in every file of 2.3 (**recommended**) | B. A also adds a small test that ties the table's DevOps row to `devopsWorkProblem` | C. A conditional callout in the switch UI when Bedrock or Vertex is chosen |
|---|---|---|---|
| Meets the ACs | yes | yes, and stops the table drifting from the rule again (this card exists because it drifted, and GWP-519 left the row stale) | yes |
| Behaviour change | none | none (test only) | yes: new rendering logic. The card forbids it |
| Cost | small | small (+~20 lines of test) | medium |

Recommendation: **A + B**. C goes to the backlog only if the owner wants it (section 8).

## 4. Design (files and the text to write)

Style: follow the surrounding paragraphs. Bold UI names, plain sentences, the guarantee words exactly as
`DEVOPS_GUARANTEES` ("approval ceiling", "worktree protection", "grant folders"). Do not change any heading: the user
guide's contents block and the help anchors are tested. Where GWP-519's wording for the same fact exists (the help bullet
at `devops-and-hygiene.md:43`, RUNNER.md's opencode bullet), reuse its words so the texts agree.

### 4.1 `docs/USER-GUIDE.md`

**a) Line 404, "DevOps works in a safety box".** Replace the last sentence ("The boxes never hold your Claude login: …")
with:

> The boxes never hold your AI login or keys: the runner adds them on the way out (your Claude login, a gateway's
> token, or opencode's provider key). With a Claude subscription this is checked on your first test; if it does not work
> there, DevOps needs an API key on that computer and says so. Which runtimes and backends DevOps can run on, and which
> work each one takes, is in the DevOps row of the table under **Other runtimes and model providers for agents**.

(Keep the existing subscription/API-key sentence if it is there in another form; the point is the three keys and the
pointer.)

**b) Line 1872, "Run every agent on one backend (workstation override)".** Replace "the CEO's and DevOps' included (they
normally need a Claude login; the owner's switch is the one exception, and only for that workstation)." with:

> the CEO's and the DevOps engineer's included. The CEO runs there in its restricted profile: full power needs Claude Code
> on a Claude model (see the table under **Other runtimes and model providers for agents**). DevOps follows the switch
> only as far as its safety box can carry the backend's model calls, because its model calls must go through the box's
> model proxy, which adds the credential outside the box. On a gateway (a local model behind one too) its requests run
> in the inner box and, after your yes, the outer box, but DevOps chats, release prep and the read-only repository scans
> are refused. On Bedrock or Vertex AI all DevOps work on that workstation is refused, naming the approval ceiling,
> worktree protection and grant folders: the box's proxy does not sign Bedrock requests or mint Vertex tokens yet, and a
> backend credential never enters the box. Refused DevOps work never falls back to Claude. Turn the switch off, or choose
> a gateway, to let DevOps do it. While the switch is on, a DevOps engineer hired on opencode also runs on the switch's
> backend (through Claude Code), so the opencode rules do not apply then.

Leave the rest of the paragraph unchanged.

**c) Line 1708, 4.22 "Full power in your own chat".** Append one sentence:

> Full power needs Claude Code on a Claude model. On any other runtime or backend (a gateway, Bedrock, Vertex AI,
> opencode, the Gemini CLI, Codex in the runner's sandbox, a direct model) the CEO runs restricted and says so; see the
> table under **Other runtimes and model providers for agents**.

**d) Line 2441, "Gemini CLI and opencode".** Replace "and DevOps runs on opencode in the runner's box" with (E2, as
delivered):

> and DevOps runs on opencode in the runner's inner box and, after your yes, its outer box (Linux, WSL2), where the
> runner's guard shell checks each command against your approvals; release prep and the read-only repository scans stay
> on Claude Code

Keep the sentence's end as it is (what follows "When a role …"). If the sentence also names Gemini for DevOps, keep
"DevOps is refused on the Gemini CLI" as it is.

**e) Line 2453, the DevOps row of the shared table.** Replace the opencode cell (6th data column, only that cell) in
**both** `docs/USER-GUIDE.md:2453` and `docs/RUNNER.md:2013`. The two rows must stay byte-equal.

Old: `yes in the inner box (Linux, WSL2); outer-box work and release prep refused (approval ceiling), scans refused (all three)`

New: `yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (no Docker or tool-folder write there yet); release prep refused (approval ceiling), scans refused (all three)`

Leave the gateway, Bedrock/Vertex, Gemini and Codex cells as they are (they match the delivered rule).

### 4.2 `docs/RUNNER.md`

**a) Line 1943.** Replace the last sentence ("With the workstation override on (GWP-462), … lets exactly that pair
through).") with:

> With the workstation override on (GWP-462), the server marks the spec with `workstationOverride`, and
> `backendRoleProblem` lets exactly that pair through for the CEO and DevOps. The CEO then runs restricted (no full power
> on a backend model). DevOps is still judged by `devopsWorkProblem` and the adapter's start and chat guards, which do not
> read the override. On a gateway its requests run in the inner and outer box, and its chats, scans and release prep are
> refused. On Bedrock or Vertex every kind of DevOps work is refused, naming the three guarantees. The box cannot carry
> those credentials yet, and the override never puts a backend credential into a DevOps session outside the box. Nothing
> falls back to Claude.

**b) Line 1997 (sandbox parity row).** Already correct after GWP-519. No change.

**c) "DevOps on every runtime and backend" (from line 4276).** GWP-519 already rewrote the opencode bullet, the
"Refused before anything is held" bullet and the Tests bullet; leave them. Add one bullet after the gateway bullet:

> - **The workstation override.** With the switch on, every DevOps shift and chat of that workstation runs on Claude Code
>   with the switch's backend model (an opencode DevOps engineer too). The rules above for that backend apply. A gateway:
>   requests in the inner and outer box, while chats, scans and release prep are refused. Bedrock or Vertex: everything is
>   refused. The override exception in `backendRoleProblem` does not reach `devopsWorkProblem` or the adapter's start and
>   chat guards.

### 4.3 `docs/ARCHITECTURE.md`

- **2926** (Claude Code on Bedrock, Vertex AI or a gateway): replace "(`claudeBackendRoleProblem`: only DevOps and the CEO
  are refused: they work with the owner's own Claude login and full workstation access, which a backend credential cannot
  give)" with "(`claudeBackendRoleProblem`: the CEO runs restricted on a backend model, since full power needs a Claude
  model (`ceoFullPowerProblem`); DevOps runs on a gateway in the runner's safety box and is refused on Bedrock and Vertex,
  naming its three guarantees (`DEVOPS_BOX_BACKENDS`); with the workstation override see docs/RUNNER.md)".
- The `HARNESS_REFUSED_ROLES` sentence: **already fixed by GWP-519**. No change.
- Codex paragraph (optional, same sentence style): "Roles its sandbox cannot confine (DevOps; the CEO and roles without a
  shell outside the harness box; path-limited editors outside the harness box) are refused".

### 4.4 `apps/web/src/help/articles/devops-and-hygiene.md`

- Line 37: change "and **opencode** on Linux." to "and **opencode** on Linux (in the inner box and, after your yes, the
  outer box, where the runner's **guard shell** checks each command; see below for what still needs Claude Code)." Keep
  the gateway sentences.
- Line 43 (the opencode bullet): **already correct** (GWP-519). No change.
- Add a bullet after the gateway-chat bullet (line 44):
  > - **With the workstation switch on** ("Run every agent on one backend", see [Workstations](/help/workstations-and-installer#model-override)):
  >   DevOps runs on the switch's backend through Claude Code, an opencode DevOps engineer too. On a gateway its requests
  >   run in the box, and its chats, release prep and scans are refused. On Bedrock or Vertex AI all DevOps work on that
  >   workstation is refused. DevOps's model calls must go through the box's proxy, which adds the credential outside the
  >   box, and that proxy can do this for a gateway only today. Nothing falls back to Claude.
- The list intro "Hiring or moving the DevOps engineer elsewhere is refused…" stays.

Check that `#model-override` exists in `workstations-and-installer.md` (the card's brief names it); `help.test.tsx` checks
every link.

### 4.5 `apps/web/src/help/articles/workstations-and-installer.md:343`

After "including the CEO's and the DevOps engineer's.", insert:

> The CEO runs restricted there (full power needs Claude Code on a Claude model). DevOps follows the switch on a gateway
> for its requests only (its chats, release prep and scans are refused there) and not at all on Bedrock or Vertex AI,
> because its safety box cannot carry those credentials yet; see [DevOps](/help/devops-and-hygiene). Nothing falls back
> to Claude.

**Then regenerate the assistant pack:** `pnpm --filter @aom/server assistant:pack`, and commit the changed
`apps/server/src/assistant/pack/topics/*.md`. `apps/server/test/assistant-pack.test.ts` ("is up to date", `packDrift`)
fails otherwise.

### 4.6 `apps/web/src/components/workstations/WorkstationModelSwitch.tsx:86-88`

UI text only; the JSX structure stays as it is. After "runs on the backend you choose.", add: "The CEO runs restricted on
it; DevOps works only on a gateway (not on Bedrock or Vertex AI)." Add one assertion in
`apps/web/src/test/workstation-model-switch.test.tsx` (the off state shows the sentence). Lines stay under Biome's width.

### 4.7 `docs/investigations/GWP-462-one-workstation-switch-to-run-every-agent-on-a-cho.md` (annotate only)

Follow the repository's convention (`> **Update <date> (GWP-…): …**`). Insert directly under the heading "### 2.4 The CEO
and DevOps refuse backend models today", leaving the paragraph below it untouched:

> **Update <date of the build> (GWP-443, GWP-444, GWP-519):** no longer true as written. The CEO runs restricted on every
> backend (full power needs Claude Code on a Claude model). DevOps runs on a gateway in the runner's safety box (requests
> in the inner and outer box; chats, scans and release prep refused) and is still refused on Bedrock and Vertex. With the
> switch on, DevOps follows it only where the box can carry the backend (docs/USER-GUIDE.md, "Run every agent on one
> backend"). The finding below is kept as the state at design time.

And one line under D4 point 2 (after "…and no login is attempted."), indented as part of the list item:

> **Update <date> (GWP-443):** DevOps no longer runs outside the sandbox. Its requests run in the runner's safety box, and
> on a backend model only where the box carries it (see the note in 2.4).

Do not touch the other sections.

### 4.8 `docs/design/ceo-front-door.md` section 8

No statement there says DevOps or the CEO needs Claude (checked). Add one bullet at the end of section 8:

> - **Runtimes.** The request runs on the DevOps engineer's own runtime and model, under the rules in docs/RUNNER.md,
>   "DevOps on every runtime and backend". A request that DevOps's runtime or backend refuses comes back with the refusal,
>   which names the guarantees. The CEO that calls `aom ceo devops` may itself run on any runtime (restricted outside
>   Claude Code on a Claude model).

If the builder finds that a refused request does **not** come back to the CEO as text (for example it only parks), they
should write what it does.

### 4.9 Generated guide

Run `node docs/guide/assemble-guide.mjs` and commit `docs/guide/guide.html`. It needs no browser. It also rewrites the
contents block in `USER-GUIDE.md`, which must come out unchanged because no heading changes. Do **not** rebuild the PDF.

### 4.10 Test (option B): `packages/shared/test/role-runtime-docs.test.ts`

Add one `it` next to the CEO one (it reuses the file's `table()` helper):

```ts
it('matches the shared rule for DevOps: a refusal word in a cell only where devopsWorkProblem refuses work there', () => {
  const row = table('RUNNER.md').split('\n').find((l) => l.startsWith('| DevOps |'));
  const cells = row?.split('|').slice(2, -1).map((c) => c.trim()) ?? [];
  expect(cells).toHaveLength(7);
  // header order: Claude model, backend, Codex box, Codex own, Gemini, opencode, Direct
  const opencodeRefuses = (['box', 'outer', 'scan', 'prep'] as const).some(
    (w) => devopsWorkProblem(OPENCODE_RUNTIME, '', w) !== null,
  );
  expect(cells[5]?.includes('refused')).toBe(opencodeRefuses); // true today: scans and release prep
  expect(cells[5]?.startsWith('yes')).toBe(devopsRuntimeProblem(OPENCODE_RUNTIME) === null);
  // the outer box is named as allowed exactly when the rule allows it
  expect(cells[5]?.includes('outer box with')).toBe(devopsWorkProblem(OPENCODE_RUNTIME, '', 'outer') === null);
  // Gemini and Codex: "no:" exactly when the runtime refuses DevOps
  expect(cells[4]?.startsWith('no:')).toBe(devopsRuntimeProblem(GEMINI_RUNTIME) !== null);
  expect(cells[2]?.startsWith('no:')).toBe(devopsRuntimeProblem(CODEX_RUNTIME, { harness: true }) !== null);
});
```

The names are exported from `../src/index.ts` (`models/index.ts` re-exports `runtimes.ts`; the runtime constants are at
`runtimes.ts:10-12`). Check the column order against the table header before relying on the indexes. If the header
differs, adjust the indexes, not the table.

## 5. Acceptance criteria and the design

| AC | Covered by |
|---|---|
| 1. Help and user guide state the backends DevOps and the CEO run on, as delivered | 4.1 a, c, d, e; 4.2 c; 4.4; 4.5; RUNNER parity row and the help's opencode bullet (GWP-519, already correct); the table and footnote 1 (CEO, correct); `your-ceo.md` (correct); test 4.10 ties the DevOps row to the rule |
| 2. Where DevOps cannot follow the switch, and why | 4.1 b (user guide), 4.2 a and c (RUNNER.md), 4.4 (help), 4.5 (help), 4.6 (switch UI), 4.7 (GWP-462 annotation). Why: the model calls must go through the box's proxy, which carries a gateway's credential only |
| 3. The override paragraph no longer says the CEO needs a Claude login | 4.1 b |
| 4. No text says DevOps is refused on opencode or the CEO needs a Claude login | the 2.3 table is the search record (the builder repeats the search on the built branch and posts the hits on the card); 4.1 d/e, 4.3, 4.4 |
| 5. User guide tests pass | `pnpm --filter @aom/shared exec vitest run test/user-guide.test.ts test/role-runtime-docs.test.ts test/guide-path.test.ts`; also `pnpm --filter @aom/server exec vitest run test/assistant-pack.test.ts` and `pnpm --filter @aom/web exec vitest run src/test/help.test.tsx src/test/workstation-model-switch.test.tsx` |

Search to repeat on the built branch and post on the card (`aom comment`):
`grep -rn -i "claude login\|normally need\|DevOps' included\|owner's own Claude login\|HARNESS_REFUSED_ROLES. (DevOps" docs apps/web/src/help apps/web/src/components apps/server/src/commands apps/server/src/assistant`,
plus `grep -rn -i "opencode" docs/USER-GUIDE.md docs/RUNNER.md apps/web/src/help/articles/devops-and-hygiene.md | grep -i "devops"`.
Every remaining "refused" next to opencode/DevOps must be about release prep, scans, Docker/tool-folder, or a computer
without the guard shell.

## 6. Assumptions about GWP-518 and GWP-519, checked on the landed code (base `0ff1e4094`)

| # | Assumption | Result | How checked |
|---|---|---|---|
| A1 | `devopsWorkProblem('opencode','', 'outer')` returns null (outer box with the guard shell) | **Holds** | `runtimes.ts:367-378`: null when `devopsGuardShell` and no `guardShellMissing`; `RUNTIME_GUARANTEES.opencode.devopsGuardShell = true` |
| A2 | E1: scans and release prep also run on opencode | **Did not hold: E2.** Scan refused (all three), prep refused (approval ceiling), `runtimes.ts:357-366`. The opencode outer box also has no Docker gatekeeper or tool-folder write yet (RUNNER.md opencode bullet) | 4.1 d/e now carry the concrete E2 wording; test 4.10 asserts it |
| A3 | Only opencode changed; gateway chats/scans/prep stay refused; Bedrock/Vertex refused | **Holds** | `DEVOPS_BOX_BACKENDS = ['gateway']`; `devopsWorkProblem` claude-code branch `runtimes.ts:380-389`; chat guard `claude-code.ts:2682` |
| A4 | Override path unchanged; only `backendRoleProblem` knows the override | **Holds** | `workstation-override.ts:76` runtime `claude-code`; `workstationOverride` read only in `claude-backend.ts:37` within `apps/runner/src` |
| A5 | CEO rules unchanged | **Holds** | `ceoFullPowerProblem` and the CEO branch of `runtimeRoleRefusal` as in GWP-444 |
| A6 | GWP-519 may already have edited RUNNER.md, `devops-and-hygiene.md` or the table | **Partly: it did, except the table.** Done by GWP-519: help opencode bullet (:43), RUNNER parity row (:1997), "Inner box, no click", "Refused before anything is held", opencode and Tests bullets in "DevOps on every runtime and backend", ARCHITECTURE `HARNESS_REFUSED_ROLES` sentence, and the old `backendRoleRefusal` code text. **Not done:** the shared table row (USER-GUIDE 2453 / RUNNER 2013, still the old opencode cell), USER-GUIDE 404/1708/1872/2441, RUNNER 1943, ARCHITECTURE 2926, help line 37, the switch texts and the annotations | Work list in 4 trimmed to what is missing |

## 7. Risks

- **R1 Table drift.** The DevOps row lives in two files and is stale right now, after GWP-519 changed the rule without it.
  Mitigation: the byte-equality test plus the new test 4.10.
- **R2 Assistant pack drift.** Any help article edit needs `assistant:pack` regenerated, or the server test fails.
- **R3 Refusal strings in code.** Closed: GWP-519 removed `backendRoleRefusal`'s "owner's own Claude login" text.
- **R4 Overstating.** The opencode wording follows the delivered rule (section 6). Do not say "scans" or "release prep" run
  on opencode, and do not say Docker or tool installs work in its outer box.
- **R5 No E2E.** Docs only; nothing for the tester beyond reading the texts against devbox (the card's test plan).

## 8. Follow-ups (not this card)

- A callout in the switch UI when Bedrock or Vertex is chosen: "DevOps cannot work on this backend yet" (option C). It is
  a UI behaviour change, so it is a backlog suggestion if the owner wants it.
- When GWP-521 (Bedrock) and GWP-522 (Vertex) land, the same texts (4.1 b, 4.2 a/c, 4.4, 4.5, 4.6 and the table's
  backend cell) change again. Those cards should list these places.
- When opencode gets release prep, scans, Docker or tool-folder writes, the table's opencode cell, USER-GUIDE 2441 and the
  help bullet change; test 4.10 fails until they do.

## 9. Recommendation

Build options A and B as in section 4, with the E2 opencode wording. Size: about 50-100 changed lines of docs and text and
one small test. It is not large.
