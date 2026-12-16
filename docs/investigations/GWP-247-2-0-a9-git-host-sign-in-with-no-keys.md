# GWP-247 (2.0 A9): Git host sign-in with no keys. Design

Status: design for build. Risk tier: large (already recorded). Repository: GuildwiseHQ only.

## 1. The question

How does a user connect GitHub with no terminal, no SSH key and no token, using GitHub's own command-line tool (gh) that
the installer brings? The design must also cover:

- keeping the repository limit on the computer;
- the default owner for new repositories;
- filling "Commit as" from the GitHub profile;
- disconnect;
- the doctor check;
- SSH as "advanced";
- not breaking the old ways.

## 2. Findings (code read on the working branch)

| Area | What is there today | File |
| --- | --- | --- |
| Device sign-in | `GitHubIntegration.begin()` already runs `gh auth login --web --hostname <h> --git-protocol https` through `LoginSession` and parses the code and URL (`parseGhDevice`). It uses `env.forge.ghBin ?? 'gh'`, which is the **system gh with the user-wide config**. | `apps/runner/src/integrations/github.ts`, `integrations/session.ts`, `integrations/index.ts` |
| Session relay | `IntegrationService.begin` → `integration.session` messages carry `{state, prompt{url,userCode}, status, error}` only. No token ever leaves the runner (redacted). There are already states for starting, awaiting the user, completing, connected, failed, cancelled and expired. | `integrations/index.ts`, `session.ts` |
| gh everywhere else | `GitHubForge.gh()` (list, create, PR, release, branch rules), `RepoCreator.gh()` (execa with `process.env`), `RepoCloner.authFor()`, and the clone config `credential.https://<host>.helper=!gh auth git-credential` written into every https clone. All of these use the system `gh`. | `forge/github.ts`, `repo/create.ts`, `repo/clone.ts` |
| Pinned downloads | `user-install.ts` (stage, lock, sha256, atomic rename, refuses root and a foreign HOME) and the "extras" pattern for yt-dlp (`extras.ts` with a pin in `pins.ts`, never looked up on PATH). | `toolchain/user-install.ts`, `toolchain/extras.ts`, `toolchain/pins.ts` |
| Installer | One renderer; the bash header is generated, and the body is `templates/common.sh` plus `linux.sh` or `macos.sh`. Windows runs the Linux script inside WSL2, so the runner is always Linux or macOS. | `apps/server/src/installer/render.ts`, `templates/` |
| Push chokepoint | Every runner push goes through `pushFrom` (and `pushFastForwardFrom` / `pushDeleteFrom`) in the private merge repository. | `git/merge-repo.ts` |
| Agent shells | Every role is denied `git push` (`GIT_PUSH_DENIED`). Sandboxes deny the runner data dir. The DevOps guard classifies commands (`gitPush`, `gitCloneShape`, `appRepoGh` with `originUrl(cwd)`). | `adapters/denied-shell.ts`, `adapters/claude-policy.ts`, `devops/guard.ts` |
| Repo create | The server builds `owner/name` from `aom repo create --name` and queues `repo.create` to the manager's workstation after Desk approval. The runner `RepoCreator` creates it with gh and records `outbound/repo-<requestId>.json`. | `apps/server/src/commands/repo-create.ts`, `repo/create.ts` |
| Commit as | The project setting (server, `projects.commit_as`) comes first, then the repository's git config, then global, then system. Otherwise the commit is refused. | `packages/shared/src/repo/commit-identity.ts`, `apps/runner/src/git/identity.ts` |
| Data dir | `~/.aom-runner`; `secrets/` is mode 0700. All of it is denied to agent sandboxes. | `apps/runner/src/paths.ts` |

External facts:

- Since gh 2.26, `gh auth login` stores the token in the **OS keyring** by default (macOS Keychain, Secret Service). The keyring entry is keyed by host and user, so it is **shared with a user-wide gh**: a login or logout by the runner's gh would overwrite or delete the user's own token. `--insecure-storage` keeps the token in `hosts.yml` under `GH_CONFIG_DIR` instead.
- GitHub's add-key page (`https://github.com/settings/ssh/new`) has no documented parameter to prefill a key. We copy the key to the clipboard and open the page.
- The latest gh release is 2.107.0 (10 Dec 2026). Assets: `gh_<v>_linux_amd64.tar.gz`, `gh_<v>_linux_arm64.tar.gz`, `gh_<v>_macOS_amd64.zip`, `gh_<v>_macOS_arm64.zip`, and `gh_<v>_checksums.txt`.
- A device code lives 15 minutes. `LoginSession` gives up after 10 minutes and ends as `expired`.

Design files: GW2-01-SPEC §5.4 (G1c to G9c), GW2-02-SCREENS fr-15 to fr-18 and s-06, and GW2-04 A9. A1 has now landed
them in `docs/design/v2/`. I checked `GW2-prototype.html` (the `/start/github` route and the s-06 card): it draws the
empty, waiting, scope and connected states only. **Neither GW2-02-SCREENS, the boards nor the prototype draw the failed
states of fr-16** (expired, denied, gh missing, no network). See section 6.

Prototype words worth noting for the builder:

- fr-16 lead: "GitHub opened in a new window with this code already filled in." So "Open GitHub" opens
  `prompt.url` with `?user_code=<code>` and the web also copies the code (4.10).
- s-06 shortens the limit labels: "Only repositories Guildwise creates", "<n> chosen repositories and ones it creates",
  "All repositories". fr-17 uses "Repositories I choose" and "All my repositories". Use each screen's own words.
- The prototype's GitLab, Bitbucket and Azure DevOps tiles on fr-15 are out of scope (requirement 9): keep today's flows.

## 3. Options compared

### 3.1 Where gh lives and where its login is kept

| Option | Isolation from user-wide gh | Agents can use it? | Tool-pin impact | Verdict |
| --- | --- | --- | --- | --- |
| A. System gh, default config (today) | none | if they reach `~/.config/gh` | none | Rejected: the card forbids it |
| B. toolchains root `<home>/.local/share/guildwise/toolchains/gh/<v>` (like yt-dlp), config in the data dir | good | the binary is visible, the config is not | changes the pinned tool folder, so it must go through `keepingToolPin`; the bash installer cannot write there safely | Possible |
| **C. runner data dir: binary `<dataDir>/tools/gh/<v>/bin/gh`, config `<dataDir>/secrets/gh` (0700), `--insecure-storage`** | **full** (own config dir, no keyring, not on any PATH) | **no** (the data dir is denied to every sandbox) | none | **Chosen** |

C fits rule G3 ("agents never hold git access") by structure, not only by rule. The installer can write the binary there
directly. The runner and the installer use the same pin.

### 3.2 Enforcing the limit

| Option | Covers | Verdict |
| --- | --- | --- |
| Only at the command entry points (clone, create, push) | the named operations; misses fetches and pushes that plain git does through the stored credential helper | not enough |
| Only in a credential helper | every credentialed https operation, including fetch; misses public reads and ssh, and refuses *after* git starts | not enough |
| **Both, with one decision function** | entry points refuse before any network call with the clear message; the helper is the fail-closed backstop for every other credentialed operation; the DevOps guard uses the same function for agent shells | **Chosen** |

### 3.3 Default owner: who decides

The runner owns the limit, so the runner is the authority. The server only needs the default owner to show and build the
name on the Desk item. Chosen: the runner reports `defaultOwner` in its GitHub facts, the server fills in a missing owner
from those facts, and the runner checks the owner again (refuses when it is outside the limit).

## 4. Design

### 4.1 Pinned gh (requirement 1)

- **Pin, shared:** new `packages/shared/src/forge/gh-pin.ts`:
  `GH_CLI_PIN = { version: '2.107.0', files: { 'linux-x64': {file, sha256}, 'linux-arm64': {...}, 'darwin-x64': {...}, 'darwin-arm64': {...} } }`.
  The builder fills in the digests with `aom fetch-pinned --url <asset> --checksums https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_checksums.txt`. If fetch-pinned refuses because no key is pinned for gh, ask on the card and do not invent a digest (same rule as `pins.ts`).
- **Runner:** new `apps/runner/src/forge/private-gh.ts`.
  - `privateGhPaths(paths)` returns `{ root: <dataDir>/tools/gh, bin: <root>/<v>/bin/gh, configDir: <dataDir>/secrets/gh }`.
  - `ghPlan(platform, arch)` returns a `UserInstallPlan`: tar for Linux, zip for macOS, `strip: true`, `tool: 'gh'`, **no `bins`** (nothing is linked).
  - `ensurePrivateGh()` installs it through `createUserInstaller({ root: <dataDir>/tools })`. Add an optional `root` to `UserInstallDeps`. It must lie inside the account home; `checkAccount` returns it instead of `toolchainsRoot`, and every other check stays the same.
  - `privateGhEnv()` returns the environment for every private gh process. It starts from the inherited environment, removes `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_HOST` and `GH_CONFIG_DIR`, then sets `GH_CONFIG_DIR=<configDir>`, `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1` and `NO_COLOR=1`. The app-actor `GH_TOKEN` (post as app) is still added per call by `GitHubForge.gh()` as today.
- **Installer:** `InstallerParams` gets `gh: typeof GH_CLI_PIN` from shared. `bashHeader` emits `GH_VERSION` and one `GH_SHA256_<PLATFORM>` per file.
  - New step `install_gh` in `templates/common.sh`: pick the asset by `uname -s`/`uname -m`, `curl -fsSL` it into a temp dir, check it with `sha256sum` or `shasum -a 256`, unpack into `$DATA_DIR/tools/gh/$GH_VERSION/`, and `chmod 700 $DATA_DIR/secrets/gh`.
  - **Fail-soft:** a failure prints one plain line and the install continues; the runner retries.
  - It never touches PATH, `~/.config/gh` or a system gh.
  - `windows.ps1` needs nothing: it runs the Linux script in WSL. Its rendered test asserts this.
- **Existing runners:** at start (after an update) the runner calls `ensurePrivateGh()` in the background when the pinned version is missing. `GitHubIntegration.begin()` also calls it before the sign-in starts. A failure gives the "gh missing" state.
- **Doctor:** `privateGhDoctorLine()` (see 4.7).

### 4.2 Which gh the runner uses (backwards compatibility)

New `githubMode(host)` in `private-gh.ts`:

- `private`: a GitHub access record exists for the host (4.3), so **only the private gh** is used for that host, with `privateGhEnv()`. The runner never falls back to the system gh or `~/.config/gh`, even after disconnect.
- `legacy`: no record. Behaviour is exactly as today (system gh or `forge.ghBin`). Old installs, terminal `git-connect github` and SSH users see no change and no limit.

`ForgeEnv` gets `gh?: { bin: string; env: Record<string,string> } | null`, resolved per host. These use it instead of `this.env.ghBin ?? 'gh'`:

- `GitHubForge.gh()`
- `GitHubForge.gitAuth()`
- `RepoCreator.gh()` (stop passing `process.env`)
- `RepoCloner.authFor()`
- `GitHubIntegration.gh()`

The persisted clone helper changes too (4.4).

### 4.3 The GitHub access record (requirements 3 to 6)

The file `<dataDir>/github-access.json` (mode 0600, atomic write) holds one entry per host. The data dir is denied to agents.

```ts
// apps/runner/src/forge/github-access.ts (zod schema; runner only)
interface GitHubAccess {
  version: 1;
  hosts: Record<string /* host, lower-case */, {
    connected: boolean;                  // false after disconnect
    account?: { login: string; id: number };
    limit: { mode: 'created' | 'chosen' | 'all'; repos: RepoId[] };   // default { mode: 'created', repos: [] }
    created: RepoId[];                   // repos Guildwise created; kept across disconnect
    defaultOwner?: string;               // a login or organisation name
    commitAs?: { name: string; email: string; source: 'profile' | 'user' };
    updatedAt: string;
  }>;
}
interface RepoId { fullName: string /* owner/name, as GitHub spells it */; id?: number /* GitHub repository id */ }
```

- **Written** at sign-in finish (`connected: true`, account, default limit `created`, default owner = own login), by `github.access.set` (4.6), when a repository is created (appended to `created` with its id from `gh repo view --json id,nameWithOwner`), and at disconnect.
- **Seeded once** on first write: every `outbound/repo-*.json` with a github.com `remoteUrl` (repositories this runner created before) goes into `created`.
- **Read fail-closed:** if the file exists but does not parse, every GitHub operation is refused with "the limit could not be read". A missing file means `legacy` mode.

### 4.4 The limit decision (requirement 3)

`checkGitHubRepo(op, target): { ok: true } | { ok: false; code: 'outside_limit' | 'not_connected' | 'unreadable' | 'unknown_repo'; message: string }`

- `op` is one of `'create' | 'clone' | 'fetch' | 'push' | 'api'`.
- `target` is a remote URL (https, ssh or scp form) or `owner/name` together with a host.
- It is a pure function of the record plus `parseRemote()`. It makes no network call.

The rules, in order:

1. The host has no record: allowed (legacy).
2. The record is unreadable: refused (`unreadable`).
3. The target cannot be parsed to owner/name: refused (`unknown_repo`).
4. `connected: false` and the operation would use the private sign-in (https or gh): refused (`not_connected`), with the message "GitHub is not connected on <computer>. Connect it in Settings > Code hosting."
5. Match the target against the lists, case-insensitively, without `.git`:
   - `created` always allows.
   - mode `all` allows any repository on the host.
   - mode `chosen` allows `limit.repos`.
   - anything else is refused (`outside_limit`).
6. `create`: the owner must be the default owner, or under `all` any owner gh reports (`/user` plus `/user/orgs`, cached in the record at sign-in and on each test). Otherwise refused.

**Renames and redirects:**

- A redirected old name still matches its record, so it is allowed, and GitHub redirects to the same repository.
- When the runner sees a repository with a known `id` under a new `nameWithOwner` (create, picker listing, `integration.test`), it updates `fullName` for that id.
- An unknown new name is refused until it is picked again. This fails closed.

**Message** (one function, used everywhere; screen words from s-06 and fr-17):

> `<owner/name>` is outside where the team may work on GitHub: **Only repositories Guildwise creates**. Change it in Settings > Code hosting > Guildwise keeps to.

The label is replaced by "Repositories I choose" or "All my repositories" for the other limits.

**Where it is called:**

| Point | Change |
| --- | --- |
| `RepoCloner.clone()` | First thing after `findExisting` (before `probe`): `checkGitHubRepo('clone', p.remoteUrl)` → `{ ok:false, state:'failed', error }`. With `p.create`, check `'create'` on the create name. |
| `RepoCreator.create()` | Before `gh api user`: resolve the owner (4.5), `checkGitHubRepo('create', name)`. On success, append to `created`. |
| `pushFrom()` (covers `pushFastForwardFrom`) and `pushDeleteFrom()` | After reading `url`: `checkGitHubRepo('push', url)` → `{ exitCode: 1, stderr: message, limit: true }`. No git run. |
| `GitHubForge.gitAuth(url)` and `GitHubForge.gh(args, input, repo)` when `repo` is set | `'fetch'`/`'api'` check; throw `RepoLimitError(message)`. Callers already turn errors into failed results. `createRepo` checks `'create'`. |
| Credential helper (backstop) | Clones get `credential.https://<host>.helper=!'<runner>' git-credential` and `credential.https://<host>.useHttpPath=true` instead of `!gh auth git-credential`. `guildwise-runner git-credential get` reads git's request (host, path), runs `checkGitHubRepo` (op `fetch`; git does not say whether it is a push), and on success pipes the request to `<private gh> auth git-credential get` with `privateGhEnv()`. Refused or unreadable: exit 1 with the message on stderr, so git fails and never sends a credential. `store` and `erase` do nothing. Rewrite the helper of known clones when the record is first written; `RepoCloner` and `RepoCreator` write the new form. Legacy hosts keep today's helper. |
| DevOps guard | `GuardConfig.githubLimit?: (target, op) => GuardVerdict \| null`. The new `limitGit(words, c)` resolves the target and calls it for `git push`, `git fetch`, `git pull`, `git clone <url>`, `git ls-remote`, `gh repo clone <owner/name\|url>`, `gh repo create <owner/name>`, `gh repo fork`, and every gh write with `-R/--repo` (reuse the target resolution of `appRepoGh`: named, else `originUrl(cwd)`). An unknown target while a record exists for github.com is refused (fail closed). Verdict code `repo_limit`. |
| Other roles | They already cannot push (`GIT_PUSH_DENIED`) and have no sign-in (the data dir is denied). For the AC "agent shell `gh repo clone` outside the limit is refused in the same way": if `claude-policy.ts` has a runner-side PreToolUse / command hook, call the same `limitGit`. If it only has static patterns, add `Bash(gh repo clone:*)` and `Bash(gh repo create:*)` to the deny list with the limit message as the reason. The builder confirms which one exists and says so in the handoff. |

### 4.5 Default owner (requirement 4)

- **Runner:** `defaultOwner` lives in the record. Its owner list is `gh api user --jq .login` plus `gh api user/orgs --jq '.[].login'`, and is reported. `RepoCreator.create()`: if `p.name` has no owner (new: `RepoCreatePayload.name` may be a bare repository name for github), use `defaultOwner`; with no default owner, refuse "Pick where new repositories are created in Settings > Code hosting." An explicit owner goes through `checkGitHubRepo('create')`.
- **Shared:** in `RepoCreateParamsSchema` and `RepoCreatePayload`, `name` accepts `<repo>` **only for provider github**. Other providers keep their full-name rules.
- **Server** (`repoCreateRpc`, `repoCreateRequestEvents`): when a github name has no owner, take the `defaultOwner` from the manager workstation's latest GitHub facts (4.6) and store the full name on the request, so the Desk item shows `owner/name`. With no facts, return the current usage error, which asks for `owner/repo`. The runner re-checks; the server is not trusted for the limit.

### 4.6 Facts, commands and wire (requirements 2 to 6; no token anywhere)

- **Shared** (`packages/shared/src/forge/index.ts`): add `GitHubAccessFactsSchema` = `{ limit: {mode, repos: string[] (≤200)}, createdCount, defaultOwner?, owners: string[] (≤50), commitAs?: CommitAs & {source}, connectedVia: 'private' | 'legacy' }`, as an optional `access` on `GitConnectionSchema` and on `IntegrationStatus` for kind `github`. A test asserts the payload schemas contain no `token` key.
- **New runner command** `github.access` (add to `CommandPayloadSchemas`):
  - `{ host, action: 'get' }`
  - `{ host, action: 'set', limit?, defaultOwner?, commitAs? }`
  - It goes through `IntegrationService` with `refusal(machine = true)`, the same policy as connect and remove.
  - **Widening** the limit (created → chosen or all, or adding repositories) is logged in the integrations audit log.
  - The answer is the fresh facts. It is followed by `integrations.report`.
- **Picker:** reuse `forge.repos` (`GitHubForge.listRepos`, `gh repo list --limit 200`). Owner choices come from the facts.
- **Server:** relay route `POST /api/workstations/:id/github-access`, org Owner or Admin only, which enqueues `github.access`. No storage beyond the reported facts already kept with the integrations report. Server logs must not print the payload beyond its keys.
- **Disconnect** is today's `integration.remove`. Its adapter change is in 4.8.

### 4.7 Sign-in flow on the runner (requirements 2 and 7)

`GitHubIntegration.begin(host, 'device')`:

1. `await ensurePrivateGh()`. On failure return `{ code: 'gh_missing', error }`.
2. The `LoginSpec` is `cmd: <private gh>`, `args: ['auth','login','--web','--hostname',host,'--git-protocol','https','--insecure-storage','--scopes','workflow']`, `env: privateGhEnv()`, `pty: false`.
   - `workflow` lets a push that touches `.github/workflows` work. GitHub's page then lists "workflow" next to the drawn "repositories · organizations (read)". Remove it if the owner objects: one flag.
3. `parse`:
   - `parseGhDevice` as today.
   - Add `failed` matchers: `access_denied` gives the denied state; `expired_token` or "code has expired" gives the expired state; `dial tcp`, `no such host`, `connection refused` or `timeout` give the no-network state.
   - `IntegrationSessionMsg` gets an optional `reason: 'expired' | 'denied' | 'gh_missing' | 'network' | 'other'` so the web picks the drawn words, not the gh text.
4. `finish`:
   - Do **not** run `gh auth setup-git` (it writes git config); the helper is ours.
   - `gh api user` gives `{login, id, name, email}`, and `/user/orgs` gives the owners.
   - Write the record: connected, account, default limit if new, `defaultOwner ??= login`.
   - Fill Commit as (4.9).
   - `touchRecheck()`, then return `test(host)`.

`terminalHint` stays `guildwise-runner git-connect github`. That CLI path uses the same private flow, prints the code, and asks for the limit with three numbered choices.

**Doctor** (A2 check id `git-host-github`):

| State | Condition |
| --- | --- |
| ok | Private gh present and `gh auth status --hostname h` (private env) exits 0. Detail "GitHub · <login>". |
| failed, "not installed" | gh is missing. Fix id `install-gh` runs `ensurePrivateGh`. |
| failed, "not signed in" | Not signed in, or the record says `connected:false`. Fix id `connect-github` opens `/start/github`. |
| failed, "sign-in expired" | `auth status` reports an invalid token. |
| ok, detail "signed in the old way (gh on this account)" | Legacy mode with the system gh signed in. |

Until A2 lands, add the same result as one line to today's `doctor` output.

### 4.8 Disconnect (requirement 6)

`GitHubIntegration.remove(host)` in `private` mode:

1. Run `<private gh> auth logout --hostname host` with `privateGhEnv()`. It touches only `<dataDir>/secrets/gh`; the user-wide gh is never named.
2. Remove `hosts.yml` for the host if logout failed but the file remains.
3. Set the record to `connected:false`, `limit → {mode:'created', repos:[]}`, clear `defaultOwner`, and clear `commitAs` only if `source:'profile'`. Keep `created`, so a reconnect recognises Guildwise's repositories.
4. Leave clones alone.
5. Report.

Later https operations and gh calls on that host are refused by rule 4 with the not-connected message; the helper refuses too. **Not** done: revoking the OAuth grant on GitHub. The grant belongs to GitHub's "GitHub CLI" app, which a user-wide gh may share, so revoking it would sign the user out there too. s-06 already says "switch it off here or on GitHub".

### 4.9 "Commit as" from the profile (requirement 5)

- The runner record's `commitAs` is computed at sign-in **only when it is empty**: `name = profile.name || login`, `email = profile.email || "<id>+<login>@users.noreply.github.com"`, `source: 'profile'`.
- `github.access.set { commitAs }` stores it with `source:'user'`, and a later sign-in never replaces it.
- `resolveCommitIdentity` gets a new **lowest** level after system: source `'github'` (add it to `COMMIT_IDENTITY_SOURCES` with the label "the GitHub profile on this computer"). It is used only when the project setting, the repository, global and system all give nothing. An identity the user has set is therefore never overwritten, at any level.
- The fr-18 and s-06 "Commits appear as" shows the effective identity, and "Change" edits the record value.

### 4.10 Web (requirements 2 to 6 and 8)

Reuse the Integrations session plumbing (`integration.begin`, `integration.cancel` and the `integration.session` stream the web already consumes for device codes).

- `apps/web/src/components/github/GitHubConnect.tsx` is the flow:
  - **empty** (fr-15)
  - **waiting** (fr-16: code with Copy, "Open GitHub" opening `prompt.url`, with `?user_code=` tried; if GitHub ignores it the user pastes, and the copy is already done; Cancel → `integration.cancel`)
  - **scope** (fr-17: three choices; the "Repositories I choose" picker via `forge.repos`; "Create new repositories in" from `owners`; "Finish" → `github.access.set`)
  - **connected** (fr-18)
  - **failed** (section 6), each with retry (`integration.begin` again)
  - It moves on from `integration.session` and the integrations report, with no reload.
- `GitHubAccessCard.tsx` is s-06: account line, "Guildwise keeps to … Change", "New repositories", "Commits appear as", "Keys: None." and "Disconnect".
- **Mount:**
  - Into today's `GitConnections.tsx` GitHub card, replacing the "Connect on the Integrations page" link for GitHub only. GitLab, Bitbucket and Azure DevOps stay as they are.
  - Under `/start/github` if the A3 route exists, otherwise as a plain page at that route.
  - Into the Settings "Code hosting" section if D4 has made it, otherwise the GitConnections page is the settings place.
- **SSH advanced** (fr-15 "My company requires SSH keys or its own git server"): this opens the existing SSH panel unchanged and adds one button, "Add the key on GitHub". It copies `ssh.publicKey` (`copyText`) and opens `https://<host>/settings/ssh/new`; for other hosts it opens the page from `sshUploadHelp`. The panel says the key was copied.
- **Words:** use the GW2-02-SCREENS text exactly as written.

### 4.11 Docs (requirement 10)

`docs/USER-GUIDE.md` §3.4: rewrite as "Connect GitHub". Cover:

- device sign-in;
- the three limits and what "refused" looks like;
- default owner;
- Commit as;
- disconnect, which does not revoke on GitHub;
- that gh lives in the runner's own folder and a user-wide gh is untouched.

Keep the classic token and terminal routes as "Other ways". Add "SSH keys (advanced)". Keep §3.4b (GitHub App) as it is, with one line saying it is optional and separate. Update `docs/RUNNER.md` with where gh and its config live and the `git-credential` subcommand.

## 5. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Clean machine, connect in under 1 minute, gh in the private space and signed in | 4.1 installer step and ensure; 4.7 begin; 4.10 flow |
| No PATH change; user-wide gh untouched after connect and disconnect | 4.1 (no links, data dir), `--insecure-storage`, `privateGhEnv` strips the inherited config; 4.8 logout only on the private config. Test: a fake HOME with `~/.config/gh/hosts.yml` is byte-equal before and after |
| Code + open GitHub, connected without reload; waiting, cancelled, expired, denied and gh-missing states with retry | 4.7 parse reasons, 4.10, section 6 |
| Limit `created`: create, clone, push succeed | 4.4 `created` list appended at create; helper allows |
| Push, clone and create outside the limit refused before the network, naming the repository and the limit; tests for each operation × 3 limits | 4.4 entry points; unit tests on `checkGitHubRepo` (each op × created/chosen/all, rename, redirect, unknown, unreadable) and on `RepoCloner`, `RepoCreator` and `pushFrom` with an executor that fails the test if git or gh is spawned |
| Agent `git push` / `gh repo clone` outside the limit refused | 4.4 DevOps guard `limitGit`, plus the role policy |
| Default owner; owner outside the limit refused | 4.5 |
| Commit as filled only when empty; noreply | 4.9 |
| Doctor green or red with the reason | 4.7 |
| Disconnect: auth status logged out, screen not connected, later clone or push gets the not-connected message | 4.8 + rule 4 |
| Server holds no token | 4.6 schemas (test: no `token` key), the session relays only code and state, logs redact |
| Old ways work | 4.2 legacy mode; SSH panel unchanged; the terminal installer gets one fail-soft step |
| Docs | 4.11 |

## 6. Failed-state words (not drawn; please check)

GW2-02-SCREENS and the boards do not draw the fr-16 failures, and GW2-01-SPEC §4 is a vocabulary table, not sentences.
Proposed words, in the product vocabulary. **Before building, search `GW2-prototype.html` (after A1) for any failure text
and use it instead where it exists.**

| Reason | Title | Line | Button |
| --- | --- | --- | --- |
| expired | The code ran out before it was approved. | Codes last a few minutes. Get a new one and approve it on GitHub. | Get a new code |
| denied | GitHub was not authorized. | Nothing was connected. If that was a mistake, try again and choose Authorize. | Try again |
| cancelled | Connecting GitHub was cancelled. | Nothing was connected. | Connect GitHub |
| gh_missing | GitHub's sign-in tool is not on <computer> yet. | Guildwise installs it for you. If this keeps failing, the download was blocked. | Install it and try again |
| network | <computer> could not reach GitHub. | Check that it is online, then try again. | Try again |

## 7. Open points for the card thread (rare cases, no backlog items)

- **fr-16 says "The code goes from GitHub straight to Sam's PC. It does not pass through Guildwise."** When started from the web page the *code* is relayed through the server (the card allows this). Only the *access* goes straight to the computer. The builder keeps the drawn words. I recommend the owner change "The code" to "Your GitHub access" in a later pass.
- **Spec G6c says disconnect works "from every computer".** Each computer has its own sign-in, so this design disconnects the computer named on s-06. Disconnecting every computer is one button per computer for now.
- **Upgraders:** a user whose existing project repositories were added by URL (not created by Guildwise) and who signs in the new way gets the default "Only repositories Guildwise creates". Those repositories are then refused with the clear message, and the user picks "Repositories I choose". This is the safe default the design asks for.
- **Widening the limit** changes what the team can reach. Under C1 it should become a "Needs your passkey" item. Today it goes through the integrations policy and the audit log.
- **"built with Guildwise"** in fr-18's commit line is not part of this card.

## 8. Risks

- **gh output wording changes:** parse by error codes (`access_denied`, `expired_token`), and keep the fixture transcripts under `apps/runner/test/fixtures/integrations`.
- **Helper speed:** `git-credential` starts a Node process for each credentialed git network call, roughly 0.2 to 0.3 s. Acceptable; measure once.
- **Clones from before this change** keep the old `!gh auth git-credential` helper. Rewrite them when the first record is written, and on start for clones of a `private` host.
- **Windows native or old macOS** without `shasum`: the installer step is fail-soft, and the runner path covers it.
- **Overlaps:** GWP-245 and GWP-244 edit `render.ts`/`common.sh` (same group, built in order). GWP-242 (toolbox) touches `toolchain/registry.ts`: gh is not registered there on purpose (it is not a stack tool). GWP-246 (keep code on this computer) touches repo create: keep the `owner` resolution in one helper so A10 can call it.

## 9. Assumptions about unlanded dependencies

- **GWP-232 (A1)** has merged; `docs/design/v2/` is in the repository. The prototype was checked and draws no failure states, so section 6 stands. The boards (PDF) were not opened as pictures; if a board shows failure words, those win and only the web strings change.
- **A2 (doctor checks as data)** is not a recorded dependency and has not landed: there is no `DoctorCheck` type or `git-host-github` id in the code, and `doctor` is still the function in `apps/runner/src/cli.ts`. I assume it provides a typed check record `{id, title, detail, state, fixId}`. If it is not there when building, the GitHub check is one line in today's doctor and is moved into A2's list later (no runner logic changes).
- **A3 and D4** (the `/start` hub and Settings "Code hosting") may not exist. The flow is a component mounted into today's GitConnections page and `/start/github`. If they exist, mount it there.

## 10. Files to change (summary)

- **shared:** `forge/gh-pin.ts` (new), `forge/index.ts` (access facts), `repo/commit-identity.ts` (source `github`), the repo-create params (bare name for github), and the command payload schemas (`github.access`, session `reason`).
- **runner:**
  - new: `forge/private-gh.ts`, `forge/github-access.ts`, `forge/repo-limit.ts`, and a `git-credential` subcommand in `cli.ts`;
  - changed: `toolchain/user-install.ts` (`root` option), `forge/github.ts`, `forge/types.ts`, `integrations/github.ts`, `integrations/index.ts`, `repo/clone.ts`, `repo/create.ts`, `git/merge-repo.ts`, `git/identity.ts`, `devops/guard.ts`, `adapters/claude-policy.ts` (if hookable), the doctor in `cli.ts`, and start-up (`ensurePrivateGh` in the background).
- **server:** `installer/render.ts` and `templates/common.sh` (+ tests for linux, macOS and windows), `commands/repo-create.ts` (default owner), and a route plus command for `github.access`.
- **web:** `components/github/GitHubConnect.tsx`, `GitHubAccessCard.tsx`, `GitConnections.tsx` (GitHub card plus the SSH "Add the key on GitHub" button), and the `/start/github` route.
- **docs:** `USER-GUIDE.md` §3.4, `RUNNER.md`.
- **Tests left for the testers:** the E2E with a stub gh (a script that prints the device lines and exits 0, 1 with `access_denied`, or 1 with `expired_token`). Browser E2E may be blocked by the missing Chromium (see the ledger waivers on GWP-22, GWP-40 and GWP-33).
