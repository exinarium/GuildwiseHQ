# GWP-244 (2.0 A12): Office work only, as a fallback on Windows

Design report. Base: `development` at 1ce375658. Design set read from the project vault (`projects/gwp/docs/`), which GWP-232
copies to `docs/design/v2/`.

## 1. The question

What does it take for a Windows PC that cannot run WSL2 (no administrator rights, or virtualization off or unavailable)
to finish setup as an **office-only** computer? Such a computer runs business agents on an AI API key, with no files and
no shell. It must refuse code work with an explanation, report what it can do to the server, and become a full computer
when setup is rerun after WSL2 works.

## 2. Findings (what the code does today)

| Area | Today | Consequence for A12 |
| --- | --- | --- |
| `apps/server/src/installer/templates/windows.ps1` | Elevates at once (step 0, `Start-Process -Verb RunAs`). A refused or impossible elevation throws into the `trap`, which says "Unexpected problem". `Get-Virtualization` (GWP-253) returns `pass/off/maybe-off/unknown` without `wsl.exe`, but it needs elevation (`Get-WindowsOptionalFeature`). `off` → `Stop-Install`. WSL still not ready after two restarts → `Stop-Install`. | No "no admin" detection exists. Both "cannot" cases end as a dead stop. The checks must run **before** elevation and must report a reason instead of stopping. |
| Install progress | `Send-Report step/status/detail` → `POST /install/:token/progress`; the Add-a-workstation wizard shows it. | Gets a structured "needs you" report with a reason code. |
| Runner adapters (`adapters/registry.ts`) | `buildAdapters` always builds `claude-code`, plus codex/gemini/opencode when found, plus `direct-model` when a `ProviderStore` exists. | Office mode must build **only** `direct-model`. |
| `DirectModelAdapter` | Has no shell, no edit tool and no files. `capabilities: ['skills','resume']`. `start()` throws: "cannot work cards". `startChat()` runs chats and session turns with typed `aom` tools over IPC. | Chat already works. **Business card work does not**: it needs a tool-only "office shift" in `start()`. |
| Hiring (`server/commands/agents.ts sandboxGate`) | Refuses every agent on `direct-model` (`runtime_not_for_agents`). | Must allow it for **business roles**, and must require it on an office-only workstation. |
| CEO card actions (`ceo/actions6.ts`) | Refuses `direct-model` for card work. | Same narrow relaxation for business stages. |
| Business workflows (`shared/workflows/business.ts`) | The `prepare` stage: `worktree:'none'`, `environment:'none'`, `requiredCapabilities:[]`. Output = "the full text is in the handoff note". | An office shift only needs: read the brief, optional ledger/skill reads, comment/question, report `done` with the note. |
| Business roles (`shared/roles/business.ts`) | `defaultModel: claude-code sonnet`, permissions `read, edit` in scratch, no shell commands allowed beyond `aom`. | On an office computer they run on `direct-model` with the provider's model. |
| Provider keys (`runner/direct/store.ts`, `server/commands/provider-keys.ts`) | The browser seals the key to the runner's public key. The server **relays the ciphertext** through the command queue and empties it after. `ProviderStore.promote` already seals locally (precedent). | For A12 the key never goes through the server: it is entered on a runner-local page and sealed by the runner itself. |
| DevOps engineer (`server/commands/devops.ts devopsHireEvent`, `data-migrations/missing-devops.ts`) | Hired for every active workstation **at pairing**, before the first `hello`. | **Trap:** an office computer would get a DevOps agent that can never run. Pairing must carry the office mode, and both hire paths must skip office computers. |
| Dispatcher (`dispatcher/candidates.ts eligibility`) | Named SQL clauses (`caps`, `repo`, `env`, `vault`, ...). `vault` requires a vault clone for repo-less cards in a project with a vault. | Add an `office` clause. On office computers, skip the vault clause: they have no git and no files, so that clause would leave every business card in a project with a vault stuck. |
| Workability (`queries/workability.ts`) | Explains why nobody can take a card. | Add the office reason so no card is silently stuck. |
| Capabilities | `hello.capabilities` → `workstation_capabilities.capabilities` (handlers.ts:1266). | Office mode announces `office-only`. |
| Runner package | One portable tgz with `aom-runner.cmd`. The signed manifest's `nodeRuntime` covers linux/darwin only (`scripts/node-runtime.json`). | A native Windows office install needs pinned `win32-x64` (and `win32-arm64`) Node builds. |
| Desktop app (A4), Windows one-prompt flow (A5), AI sign-in app (A8) | **Not in the repository.** No card refs exist for them on the board (planner note). | See section 8. The design builds on the current PowerShell installer, web wizard and runner local page, behind one typed check model that A5's app can show unchanged. |

## 3. Options compared

**Where the key is entered.**
(a) The web page seals it and the server relays it: the existing Model providers path. This breaks the card rule "never
sent to the server", even as ciphertext.
(b) A runner-local page on `127.0.0.1`, opened by the installer (later by A4's app). The runner seals the key with its
own public key and stores it through `ProviderStore.set`. **Chosen.** The key never leaves the PC except to the
provider.

**How office agents work cards.**
(a) Chat only. This leaves business workflow cards with no eligible agent, which breaks "business projects work as
normal" and "never a stuck card".
(b) An office shift in `DirectModelAdapter.start()`, with a small typed tool set over the existing IPC. **Chosen.**
(c) Run Claude Code unsandboxed natively. This breaks "no file or shell access by construction". Rejected.

**How the server learns the mode.**
(a) `hello.capabilities` only. Too late: the DevOps engineer is hired at pairing.
(b) The pair request carries `mode` and `officeReason`, and every `hello` confirms or changes it. **Chosen.**

## 4. Recommendation and design

### 4.1 Shared (`packages/shared`)

- `protocol/runner.ts`: `export const OFFICE_ONLY_CAPABILITY = 'office-only'`, announced in `hello.capabilities`.
- `api/workstations.ts` `RunnerPairRequestSchema`: optional `mode: z.enum(['full','office'])` (absent = `full`) and
  `officeReason: OfficeReason.optional()`.
- New `setup/office.ts`:
  - `OfficeReason = z.enum(['no_admin','virtualization_off','linux_feature_failed'])`.
  - `OFFICE_TEXT`: the screen words. Copy them **exactly** from GW2-02-SCREENS fr-10 and fr-09; see section 5.
  - `officeRefusal(kind: 'code_project'|'repository'|'code_role', reason?)` → `{ code: 'office_only_workstation', title, body, fix, helpHref }`.
    The server errors and the web dialogs both use it, so their wording never drifts.
  - `isOfficeStage(stage)`: `worktree==='none' && environment==='none' && requiredCapabilities.length===0`.
- Events (`events/workstation*.ts`): `WorkstationPaired.payload` gets optional `mode`/`officeReason`; new
  `WorkstationModeChanged { workstationId, mode, officeReason?, at }`.
- `sessions/tools.ts`: `OFFICE_SHIFT_TOOLS`, built with `SessionToolDef` in the same way as the session tools.
  `rpc` = exactly what the `aom` CLI sends over the runner IPC for these verbs (see `runner/src/aom/aom-cli.ts` and
  `ipc/server.ts`):
  - `card_show`
  - `comment`
  - `question` (non-blocking form)
  - `report` (the stage outcome plus the handoff note)
  - `ledger_search`, `skill_show`, `skill_list` (the `COMMON_TOOLS`)

  There is no file, shell, git, repository or DevOps verb. The server checks the shift token's permissions as it does
  today.

### 4.2 Runner (`apps/runner`)

- `config.ts`: `mode: z.enum(['full','office']).default('full')` and `officeReason?`. `setup` writes them. Setup in full
  mode later writes `mode:'full'` (the upgrade path).
- `adapters/registry.ts buildAdapters`: when `config.mode==='office'`, return a map with **only** `direct-model`. No
  `ClaudeCodeAdapter`, no codex, gemini or opencode detection, no mock. It is an early return before any other
  construction, so none of them can be built by construction.
- `runner.ts` start-up in office mode: do not start sandbox probes, the main-clone shield, toolchain ensure, docker,
  repo scans or vault clones, the run environments (`runs:*` not announced), the DevOps broker or `git-connect`. Hello:
  `capabilities` include `office-only`; `repos: []`; `runtimes: [direct-model]`.
  Guard: refuse a `shift.start` whose stage is not office-capable, a `repo.*`/`vault.*` clone command or a `run.start`,
  with the `office_only_workstation` error. This is defence in depth: the server already never sends them.
- `adapters/direct-model.ts start()`: the office shift.
  - Accept only `input` with no worktree and no repository. Otherwise keep throwing the current error.
  - `system` = the shift instructions/brief; `messages` = one user turn "Work this card as briefed."; tools =
    `OFFICE_SHIFT_TOOLS` via `buildToolSet` with `AOM_IPC_URL`/`AOM_SHIFT_TOKEN`.
  - Step cap `maxSteps` and timeout = the stage's `maxShiftMinutes`.
  - Emit the same `RuntimeEvent`s as `startChat`. Pass usage with `keySource:'workstation'`.
  - If the model ends without calling `report`, the session exits with code 1 and "the agent ended without reporting".
    The supervisor's existing no-report handling then applies, so the card is never left stuck.
  - Factor the shared stream loop out of `startChat` instead of copying it.
- `shifts/supervisor.ts`: for a direct-model shift, skip the worktree, sandbox settings, toolchain and git preparation.
  The stage says `worktree:'none'`, so most of this is already conditional; the builder checks each branch.
- Local key entry: add an "office setup" API to the runner's local page server (`window/server.ts`, `window/api.ts`).
  It is bound to 127.0.0.1 and uses the page's existing one-time local pairing/token (`window/pairing.ts`).
  - `POST /api/office/key {provider, key, model?}`:
    1. Validate the key with one cheap provider call (the model list, via `direct/models.ts` `ModelLister`).
    2. On success, seal it with the runner's own public key, the bound `h2` form, `source:'workstation'`, generation
       = held + 1 (as in `promote`).
    3. Store it with `ProviderStore.set` and register it for redaction.
    4. Answer `{state:'ok', provider, models}`, `{state:'rejected', message}` (401/403, `describeProviderError` text)
       or `{state:'failed', message}` (network).
  - `GET /api/office/state` → the check list (section 4.5) for the page and for A5's app.
  - The key is never logged and never put in any outbox frame. The test asserts it (section 7).
- `setup/options.ts` and `setup/setup.ts`: `--office [--office-reason <r>]` (non-interactive, used by the installer)
  writes the mode and skips the twelve-line screen, the trust profile, Docker and the toolchain questions (they do not
  apply). Pairing sends `mode:'office'` and `officeReason`.
- `health/readiness.ts` / `doctor`: in office mode, report "Office work only (reason)" and skip the sandbox/WSL lines.

### 4.3 Windows installer (`apps/server/src/installer`)

- `windows.ps1`, new **step 0a "Checking this PC"**, run before elevation:
  - `Test-CanElevate`: is the user in BUILTIN\Administrators (SID `S-1-5-32-544`, including the UAC-filtered deny-only
    group)?
  - `Get-Virtualization -NoElevation`: read VirtualMachinePlatform through `Get-CimInstance Win32_OptionalFeature`
    (readable without admin) instead of `Get-WindowsOptionalFeature`. Keep one function with a switch; do not
    duplicate it.
  - Map to a reason:
    - not an admin → `no_admin`
    - `off` → `virtualization_off`
    - "WSL2 is still not ready" after the restart budget (today's `Stop-Install` at l.504-511) → `linux_feature_failed`
      (this needs admin, so it is reached in the elevated run)
    - an admin who answered **No** to UAC (the `Start-Process -Verb RunAs` throws) is **not** a fallback case: show
      "Try again as administrator" only.
- When a reason is found, call `Send-Report 'linux-feature' 'needs_you' <detail>` with a `reason` field (extend the
  progress body; old servers ignore it). Instead of `Stop-Install`, show the drawn choices:
  - `no_admin` (fr-10): Ask my IT person / Use another computer or a server / Start with office work only / Try again
    as administrator.
  - `virtualization_off` and `linux_feature_failed` (fr-09): Show me how / Use an always-on server instead / **Start
    with office work only** (added as the last option, same words as fr-10) / I switched it on, check again.

  On the console these are numbered choices with **no default**: Enter repeats the question. The office option is
  always listed after the normal fixes.
- **Office branch** (no elevation, nothing under HKLM, no WSL):
  1. Download the pinned Node `win32-<arch>` zip. Check its sha256 against the value the server rendered into the
     script; the server reads it from its signed manifest. Unpack it to `%LOCALAPPDATA%\GuildwiseHQ\node`.
  2. Download the runner tgz and check it against the manifest exactly as the Linux installer does: verify the
     manifest's minisign signature with the unpacked node, then check that node's own sha matches the manifest
     `nodeRuntime` entry. Unpack it to `%LOCALAPPDATA%\GuildwiseHQ\runner\<version>`.
  3. Run `aom-runner.cmd setup --office --office-reason <r>` with the session's pairing, then start the runner.
  4. Autostart with `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (no admin needed). Do not use Task Scheduler.
  5. Open the default browser on the runner-local key page (`http://127.0.0.1:<port>/office#<one-time token>`). Report
     `office-key` `needs_you`.
  6. Wait (poll the local state) until the key is OK, then report `connected` and exit.
- `render.ts WindowsParams`: add `officeNode: { url, sha256 } | null` per arch, from the manifest's `nodeRuntime.win32-*`.
  If it is null (an older manifest), the office option is shown disabled with the line "This server's runner release
  cannot install office work only yet." It is never hidden silently.
- `scripts/node-runtime.json`, `scripts/package-runner.sh`: add `win32-x64` and `win32-arm64` (Node 22 zip). The pins
  come from `aom fetch-pinned` with `SHASUMS256.txt`.
- `scripts/lint-installers.sh` must still pass.
- **Upgrade path:** the next run of the normal installer on the same PC passes the checks and goes through WSL as
  today. The Linux runner pairs with `previous` (the existing re-link), so the same workstation, now `mode:'full'`.
  The installer stops the native office runner and removes its HKCU Run entry. It keeps the `%LOCALAPPDATA%` folder
  for one release as a rollback and removes it the next time.
  The key stays in the old native store. The user adds it again under Model providers if they want it; this is noted
  on the "connected" screen.

### 4.4 Server (`apps/server`)

- Migration: `workstations.mode text NOT NULL DEFAULT 'full' CHECK (mode IN ('full','office'))` and `office_reason text`.
  The projection handles `WorkstationPaired` (mode) and `WorkstationModeChanged`.
- Pair route: accept `mode`/`officeReason`. `mode:'office'` is accepted only when `platform` starts with `win32`.
- `runner-gateway/handlers.ts` hello: if `office-only` ∈ capabilities and `mode='full'`, emit `WorkstationModeChanged`
  to office. If it is absent and `mode='office'`, emit it back to full and run `devopsHireEvents` for that workstation
  (the upgrade). The hello is authoritative after pairing.
- `commands/devops.ts devopsHireEvent` and `data-migrations/missing-devops.ts`: skip `mode='office'`.
- `commands/agents.ts sandboxGate`:
  - `DIRECT_RUNTIME` is allowed when `isBusinessRoleKey(role.roleKey)`. Keep the current refusal text for every other
    role.
  - On an office workstation: refuse any non-business role or any runtime other than `direct-model` with
    `officeRefusal('code_role')` (409 `office_only_workstation`).
  - Default the model to the first model of the workstation's reported provider.
  - The same rule applies to move/reassign agent to a workstation (`commands/sharing.ts`) and to crew hires (GWP-241).
- Repositories: adding a repository or a clone for that workstation (the project repo add/clone commands, `workstation_repos`
  link) → `officeRefusal('repository')`.
- Projects: creating a project stays allowed (the org may have other computers). Starting code work on it is refused
  when the hire or clone targets an office workstation.
  For B5's "Start the project" job (GWP-239): the steps "create the repository", "install the tools" and "hire the
  team" must call the same check and fail **that step** with the `officeRefusal('code_project')` text. They must not
  leave a half-made job. Coordinate this; do not add the job here.
- `dispatcher/candidates.ts`: new clause `office`:
  `(NOT EXISTS (SELECT 1 FROM workstations ow WHERE ow.id = A.workstationId AND ow.mode='office') OR (c.repo_id IS NULL AND st.worktree='none' AND st.environment='none' AND c.required_capabilities = '{}'))`.
  Add it to every candidate SQL. For office computers, also bypass the `vault` clause (`OR ow.mode='office'`).
  `queries/workability.ts`: the office reason line.
- `ceo/actions6.ts`: allow `direct-model` for an office stage worked by a business role; keep the refusal otherwise.
- Workstation DTO and query: expose `mode` and `officeReason`.

### 4.5 Web (`apps/web`)

- **Setup / install progress** (`components/workstations/AddWorkstationWizard.tsx`, and A3's `/start/computer` once it
  exists):
  - When the report is `linux-feature needs_you`, render the fr-10 (no_admin) or fr-09 (virtualization) block with the
    office option last and **not selected**.
  - The page says why ("This PC is managed by someone else." / "A setting inside this PC is switched off.") and links to
    `help/install-troubleshooting#administrator-rights` or `#windows-virtualization`.
  - The page only follows along: the choice is made on the PC (console now, A4/A5 app later).
- **States of the office path** (the waiting/failed patterns of fr-13 and np-07; the office path itself is a toast in
  the prototype, see section 5):
  - waiting "Checking your key…"
  - failed "<Provider> refused this key." with **Try again** (the key field kept empty; nothing is registered or hired yet)
  - failed "This PC did not connect." with **Try again**
  - done: "<PC> is connected for office work only", followed by "Meet your office agent"
- **First office agent**: on done, one button hires a Personal Assistant on `direct-model` through the normal hire API,
  then opens the chat. The hire happens only after the workstation reported `direct-model` available, so a rejected key
  leaves no agent.
- **Workstations screen**: an "Office work only" badge plus the reason line, and "Set up the Linux feature" (link to the
  help) on the workstation card and the detail.
  - The hire form and the computer picker mark office computers. A code role shows the explanation dialog instead of
    submitting.
- **Projects** (`pages/Projects.tsx`, the new-project flow, add repository): when the chosen or only computer is office
  only, show the `officeRefusal` dialog (title, body, fix, help link). Also show it when a 409 `office_only_workstation`
  comes back.
- The empty state on an office-only org's Projects page: offer "Office work, no code" (np-01 words) first.

### 4.6 Docs

- `apps/web/src/help/articles/workstations-and-installer.md` (Windows section) and `install-troubleshooting.md`:
  add a new `#office-work-only` anchor and link it from `#administrator-rights` and `#windows-virtualization`.
  Cover:
  - what office work only can and cannot do
  - that the key stays on the PC
  - how to move to full setup later
- `docs/RUNNER.md`: a new "Office work only (native Windows, no WSL)" section next to "Native Windows (unsandboxed)".
  Explain that it differs: no Claude Code at all, `mode: office`.
- `docs/USER-GUIDE.md`: the workstations chapter.
- `CHANGELOG.md`.

## 5. Screen words

Copy these from GW2-02-SCREENS (`docs/design/v2/` after GWP-232) into `OFFICE_TEXT`; do not retype them.

- fr-10: "This PC is managed by someone else." / "Setup needs an administrator once, to turn on one Windows feature.
  After that, nothing runs as administrator." / "Ask my IT person" / "A ready-made note saying exactly what gets
  switched on, and why." / "Use another computer or a server" / "Agents work there. You still run everything from this
  PC." / **"Start with office work only"** / "Agents that write, research and answer, with no access to files or tools
  on this PC. Needs an AI key instead of a plan." / "Try again as administrator".
- fr-09: "A setting inside this PC is switched off." / "It is called virtualization and only you can switch it on, in
  the screen that appears before Windows starts." / "Use an always-on server instead" / "Skip this PC. Agents work on a
  server you rent." / "I switched it on, check again".
- fr-12 key option: "An API key" / "Pay per use, from any provider" / "Paste key".
- **Not drawn** (the prototype only shows a toast after the office choice):
  - the office option on fr-09 (the card requires it)
  - the key-checking, key-rejected and not-registered states

  Use the drawn waiting and failed patterns and plain words, and say so in the card thread.

## 6. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Fallback shown with reason and fix, not preselected | 4.3 step 0a + choices; 4.5 progress block; `OFFICE_TEXT` |
| Not shown when WSL can run | 4.3: no reason → the existing path, untouched |
| Valid key → registered workstation + agent answers, no WSL | 4.3 office branch, 4.2 local key API, 4.4 pair `mode`, 4.5 first agent + chat (`startChat`) |
| Rejected key → failed state with retry, no half agent | 4.2 `rejected`; 4.5 states; the hire only after `direct-model` available |
| No files/shell, only direct-model, no CLI adapter or sandbox | 4.2 `buildAdapters` early return, start-up skips, office shift tools |
| Key stays on PC; server makes no model call | 4.2 local seal; no server route involved; test on outbox frames |
| Server and web know office only | 4.4 `mode` + capability; 4.5 badge |
| Code project / repo / code role → explanation; no code card dispatched | 4.4 `officeRefusal`, `office` clause; 4.5 dialogs |
| Rerun setup → normal path, no longer office | 4.3 upgrade; 4.4 hello flips mode + DevOps hire |
| Drawn empty/waiting/failed states | 4.5 |
| Old ways still work | All changes are additive: `mode` defaults to `full`; installer branch only on a reason |
| Docs | 4.6 |

## 7. Tests

- Runner:
  - `buildAdapters` in office mode returns only `direct-model`, and builds none even when `codex` or `gemini` are on
    PATH.
  - The office shift: it reports through the `report` tool; no-report → exit 1; the tool set has no file, shell or git
    tool; it refuses a worktree input.
  - The local key API: ok, rejected (401) and network failure; the key is never in any `transport.send` or outbox frame
    (spy every frame and search for the key string).
  - `setup --office` writes the mode; the hello has `office-only`.
- Server:
  - Pairing with `mode:'office'` hires no DevOps; the hello flips both ways (full → DevOps hired).
  - Hire: a business role on `direct-model` is ok; a builder on an office workstation → 409 `office_only_workstation`;
    `direct-model` for a builder on a full workstation is still refused.
  - Dispatcher: a code card is never a candidate for an office agent; a business `prepare` card in a project with a
    vault is a candidate.
  - Workability text. Installer render: `officeNode` present/absent.
  - The PowerShell text contains the fallback branch and the reason codes; `lint-installers.sh`.
- Web:
  - The progress block only for `needs_you` with a reason; the office option is not selected.
  - Key states; the workstation badge; the refusal dialog on a code project, a repository and a code role.
- E2E (tester): the card's plan 1–5, with the progress report simulated through `/install/:token/progress` and a
  stubbed model endpoint (the existing direct-model test fetch).
- Manual: a real Windows standard user, and a PC with virtualization off.

## 8. Assumptions about unlanded dependencies

1. **GWP-232 (A1)**: `docs/design/v2/` will hold GW2-02-SCREENS with the fr-09/fr-10 words quoted in section 5 and
   GW2-prototype.html.
   If the words differ there, the `OFFICE_TEXT` strings follow the merged file.
2. **A4/A5/A8 (desktop app, Windows one-prompt flow, AI sign-in)**: they are not in the repository and have no board
   refs. This design does not wait for them: it runs on the PowerShell installer, the web wizard and the runner-local
   page.
   The typed check model (`OfficeReason`, the `linux-feature`/`office-key` progress steps, `GET /api/office/state`) is
   what A5's app should show, and A8's "An API key" path should call the same local key API.
   If A5/A8 land first with their own check model, the builder maps `OfficeReason` onto it and moves the choice UI
   into the app, keeping the server and runner parts unchanged.
3. Until A4 exists, "without a terminal" is met only partly: the office path opens the browser for the key, but the
   user started from the PowerShell one-liner. The A4 app removes that.

## 9. Risks

- **Size:** large. It spans 4 packages, plus the installer, the migration and docs. Suggested build order, one commit
  per step:
  1. shared
  2. runner mode + adapters + local key API
  3. office shift
  4. server pair/hello/hire/dispatch
  5. installer + Node pins
  6. web
  7. docs
- The supervisor assumes a sandbox or worktree in more places than the stage flags show. Read each skip carefully;
  the runner must never fall back to a shell on Windows.
- `Win32_OptionalFeature` readability for standard users differs across Windows builds. If it fails, treat the result as
  `unknown`, which does not stop setup and goes on to elevation, as today.
- Node pins for Windows need `aom fetch-pinned`. Without them the office option shows disabled, never broken.
- Business agents on `direct-model` lose what Claude Code gave them: scratch files and web. The prepare output is the
  handoff note, so business workflows still work. Integrations that need tools (mail and others) are out of scope;
  write this in the help.
- Overlaps: GWP-241 (crew hire must use the same office hire rule) and GWP-239 (bootstrap steps call `officeRefusal`).
- Rare cases, which go in the thread, not the backlog:
  - a PC that loses virtualization after a full setup
  - an office PC whose user later gets admin rights but does not rerun setup
  - an org whose CEO agent is on `claude-code` with no full computer (Ada cannot run there; she is shown as waiting
    for a computer, as today)
