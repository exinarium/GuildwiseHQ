# GWP-878: smaller Claude Code sessions (deny Workflow and ReportFindings, auto memory off)

## Question

A Claude Code session the runner starts begins at about 41,000 tokens, about 23,000 of them from Claude Code itself.
Three parts cost context in every session but are not used:

| Part | Cost per session | Use over 10,324 sessions |
| :- | -: | :- |
| `Workflow` tool definition | 8,348 tokens | 0 calls |
| `ReportFindings` tool definition | 907 tokens | 9 calls |
| Claude Code's own auto memory (system prompt section) | 810 tokens | 96 folders made, 0 files stored, 47 writes refused |

How do we switch these off for runner-started Claude Code sessions only, on all launch paths, without touching other
runtimes, the sandbox, permissions or the computer owner's own Claude Code?

## Findings

### 1. Every Claude Code deny list comes from four builders in `claude-policy.ts`

`apps/runner/src/adapters/claude-policy.ts`:

| Builder | Deny source | Used by |
| :- | :- | :- |
| `buildShiftSettings` (non-DevOps, non-CEO) | `ALWAYS_DENIED` (line 1084) | every role shift, `buildMentionWorkSettings`, `buildDevopsBoxSettings` (inner box), reviewer run (`review/reviewer-sandbox.ts`), role smoke (`health/role-smoke.ts`) |
| `buildChatSettings` | `ALWAYS_DENIED` (line 1393) | every chat, `consultShiftSettings`, `buildCeoSettings` (CEO shift and chat), `buildCeoReadBoxSettings` |
| `buildDevopsSettings` | `SESSION_TOOLS_DENIED` spread directly (line 997) | DevOps shift (`buildShiftSettings(..., isDevops=true)`), `buildDevopsChatSettings`, outer DevOps box, read-only scan |
| `buildDevopsBoxSettings` | `buildShiftSettings` + `SESSION_TOOLS_DENIED` again (line 1187) | inner DevOps box |

`ALWAYS_DENIED` (line 430) is module-private and starts with `...SESSION_TOOLS_DENIED`. So adding the new list in
**three places** (`ALWAYS_DENIED`, the `buildDevopsSettings` deny, and next to `SESSION_TOOLS_DENIED` in
`buildDevopsBoxSettings` for symmetry) reaches every Claude Code session: normal shifts of every role, chats, CEO,
consult, mention, DevOps, scan and both box levels (`forRunnerBox` keeps `permissions.deny` unchanged; `withBoxWorkDirs`
only adds to it).

Other runtimes do not read these lists: `codex.ts` imports `BRANCH_MOVING_DENIED`, `GIT_PUSH_DENIED`,
`STASH_REMOVING_DENIED`, `shellDeny`, `agentEnv`, ...; `gemini.ts` and `opencode.ts` import `agentEnv`,
`toolchainReadPaths`, `scopedVaultHidden`; `denied-shell.ts` imports the git lists. None imports `ALWAYS_DENIED`,
`SESSION_TOOLS_DENIED` or a `build*Settings` function. Leaving `SESSION_TOOLS_DENIED` itself unchanged keeps them
byte-identical.

### 2. Every Claude Code environment comes from one function, `sessionEnv` in `claude-code.ts`

`sessionEnv` (`apps/runner/src/adapters/claude-code.ts:356`) builds the `extra` block (`CLAUDE_CONFIG_DIR`,
`CLAUDE_CODE_TMPDIR`, `BASH_*_TIMEOUT_MS`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS`, ...) for:

- `buildClaudeCommand` (line 626): normal shifts, inner/outer DevOps box (line 2203, 2443), scoped box (line 2659), CEO
  read box (line 3297);
- `buildClaudeChatCommand` (line 699): chats (line 3131).

The box paths keep the command env: `boxedModelEnv` (line 181) spreads `cmdEnv` first and removes only credentials;
`scopedClaudeEnv` (`claude-scoped-box.ts:283`) drops only `ANTHROPIC_*` / `CLAUDE_CODE_OAUTH_TOKEN`. So one key in
`sessionEnv`'s `extra` reaches every runner-started Claude Code process.

`sessionEnv` is Claude-only: Gemini and OpenCode have their own private `sessionEnv` methods, and the shared helper
`agentEnv` (claude-policy.ts:1502) must **not** be changed (Codex, Gemini and OpenCode call it).

`buildClaudeOwnerTurnCommand` (line 767) is the owner's own Claude Code (real `~/.claude`, real HOME, `--setting-sources
user,project,local`). It is not a role session and the card forbids touching the owner's Claude Code: it stays as it is.

### 3. The memory switch: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`

Claude Code documentation (https://code.claude.com/docs/en/memory, "Enable or disable auto memory"), read on 2026-12-29:

> To disable auto memory via environment variable, set `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.

The settings key is `autoMemoryEnabled: false` (saved by `/memory` into user settings, or put in a project settings file).

Installed version on the runner: `claude --version` prints `2.1.332 (Claude Code)`
(`~/.local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe`). The binary itself lies outside the folders this
investigation could read, so the name is verified against the documentation for current versions, not by searching the
binary. The builder should confirm it once (see "Verification" below); if the string is absent from 2.1.332, stop and
ask rather than guess another name.

Why the environment variable and not `autoMemoryEnabled` in the session settings file:

- **Older Claude Code**: an unknown environment variable is ignored by any program; nothing parses it. A settings key
  goes through Claude Code's settings validation, which is a (small) risk on an older CLI.
- **One place for all launches**: `sessionEnv` covers shift, chat and both box levels. The settings file is written in
  three different places (`writeOwnSettings` for shift/chat, `resetBoxConfigDir` for boxes, `forRunnerBox` launch file).
- **Never the owner's files**: the variable lives only in the spawned process's environment. Nothing is written to
  `~/.claude`, `~/.claude.json` or the agent's shared `settings.json` (`AGENT_WIDE_CLAUDE_SETTINGS` stays as is).
- **Same pattern as today**: `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS`, `CLAUDE_CODE_PROMPT_CACHE_TTL`,
  `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` (`NATIVE_SUBAGENT_ENV`) are already switched this way.

### 4. Denying a tool by bare name removes it from the model's context

Claude Code documentation (https://code.claude.com/docs/en/permissions):

> A bare tool name like `Bash` removes the tool from Claude's context entirely, so Claude never sees it.

> A deny or ask rule whose tool name matches no known tool produces a startup warning to catch typos.

So a bare `Workflow` / `ReportFindings` deny is exactly what saves the tokens, and on an older Claude Code that does not
know the names it is a startup warning, not a failure. `SESSION_TOOLS_DENIED` already relies on this: it holds names
(`ScheduleWakeup`, `PushNotification`, `EnterWorktree`, ...) newer than `CLAUDE_MIN_VERSION` (2.1), and sessions on such
versions start.

The names are exact: this investigation ran in a runner-started Claude Code 2.1.332 session whose tool list has
`Workflow` and `ReportFindings` under exactly these names.

### 5. No prompt, role text or skill tells an agent to use them

Searched `apps/runner/src`, `apps/server/src`, `packages/shared/src` (prompts, role texts, shift prompts, built-in skills,
assistant pack topics) and `docs`:

- `ReportFindings`: **0 hits**.
- `Workflow` as a word: only the product's own workflow feature (card workflows, workflow builder, help texts such as
  `apps/server/src/assistant/pack/topics/project-conversion.md` "Step 1: Workflow"), never the Claude Code tool.
- Phrases `workflow tool`, `use a workflow`, `run a workflow`, `ultracode`, `code-review ultra`, `report findings`,
  `fan out agents`: **0 hits**.

No line needs changing. The 9 `ReportFindings` calls came from Claude Code's own built-in review instructions, not from
a Guildwise text; the reviewer reports through `aom review`, which is unaffected.

## Options compared

| Option | Tokens saved | Older CLI | Scope risk | Verdict |
| :- | :- | :- | :- | :- |
| A. Bare-name deny in the policy + env var in `sessionEnv` | ~10,000 per session | warning only / ignored | Claude-only code paths | **Recommended** |
| B. `--disallowedTools Workflow ReportFindings` CLI flag | same | an unknown flag value is fine, but a new flag on every launch builder (shift, chat, box argv snapshots in `box-work-dirs.test.ts` change) | more test churn | no |
| C. Add the names to `SESSION_TOOLS_DENIED` | same | same | wrong reason in its comment; card forbids | no |
| D. `autoMemoryEnabled: false` in settings instead of the env var | same 810 | settings validation on old CLIs | three settings writers | no (env is simpler and safer) |

## Design

### `apps/runner/src/adapters/claude-policy.ts`

Add beside `SESSION_TOOLS_DENIED`:

```ts
/**
 * Claude Code tools no session of the runner uses: over 10,324 sessions Workflow was never called and ReportFindings
 * 9 times, yet their definitions cost about 8,300 and 900 tokens of every session's context. A bare-name deny removes a
 * tool from the model's context; an older Claude Code that does not know a name only warns at start. A cost rule, not a
 * safety rule (those are SESSION_TOOLS_DENIED).
 */
export const UNUSED_TOOLS_DENIED = ['Workflow', 'ReportFindings'];
```

Then:

```ts
const ALWAYS_DENIED = [
  ...SESSION_TOOLS_DENIED,
  ...UNUSED_TOOLS_DENIED,
  ...GIT_PUSH_DENIED,
  ...
];
```

`buildDevopsSettings`: `const deny = [...SESSION_TOOLS_DENIED, ...UNUSED_TOOLS_DENIED, ...]`.

`buildDevopsBoxSettings`: `...SESSION_TOOLS_DENIED, ...UNUSED_TOOLS_DENIED,` (already inherited through
`buildShiftSettings`; the `Set` dedupes; written for symmetry so a future edit of one list does not miss the box).

`SESSION_TOOLS_DENIED` keeps exactly its 10 entries and its comment.

### `apps/runner/src/adapters/claude-code.ts`

Export the switch as a constant (next to the other limits near line 342) and add it to `sessionEnv`'s `extra`,
unconditionally (DevOps included: it is still a runner session with the agent's own `CLAUDE_CONFIG_DIR`):

```ts
/**
 * Claude Code's own auto memory is off: the runner keeps its own (agent profiles, handoffs, standing orders), the memory
 * section costs about 800 tokens of every session and its writes are refused by the session's policy anyway. Documented
 * switch; an older Claude Code ignores an unknown variable.
 */
export const AUTO_MEMORY_OFF_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as const;

// in sessionEnv, inside `extra`:
    ...AUTO_MEMORY_OFF_ENV,
```

Do not touch `agentEnv`, `buildClaudeOwnerTurnCommand`, `ownerBoxEnv`, `AGENT_WIDE_CLAUDE_SETTINGS`,
`writeAgentWideSettings`, or any non-Claude adapter.

### Data model / API

No data model, API, migration or config change. Two new exported constants.

## Tests (new file `apps/runner/test/claude-unused-tools.test.ts`, or a `describe` in `claude-args.test.ts`)

Use `policy-fixtures.ts` (`policyCtx`, `POLICY_PATHS`) and `BUILTIN_ROLES` from shared (as `role-smoke.ts` does).

1. **Deny list, every role, normal launch**: for each built-in role, `buildShiftSettings(role.permissions, ctx, paths,
   role.key, role.key === 'devops')` (check how the adapter decides DevOps and mirror it) has `Workflow` and `ReportFindings` in `permissions.deny`.
2. **Chat launch**: `buildChatSettings(true|false, ...)`, `consultShiftSettings`, `buildCeoSettings`,
   `buildCeoReadBoxSettings`, `buildMentionWorkSettings`, `buildDevopsChatSettings` all contain both names.
3. **Box launch**: `buildDevopsBoxSettings` and `forRunnerBox(..., 'inner'|'outer')` of both box settings, plus
   `withBoxWorkDirs`, still contain both names.
4. **Lists stay separate**: `SESSION_TOOLS_DENIED` `toEqual` its exact 10 previous entries and contains neither name;
   `UNUSED_TOOLS_DENIED` `toEqual(['Workflow', 'ReportFindings'])`.
5. **Memory off, every launch**: `buildClaudeCommand(input)` env (plain, `agent.isDevops`, `devopsBox`,
   `devopsGuard.readOnlyScan`, `kind: 'card'`), `buildClaudeChatCommand(input)` env (plain and DevOps), and the box envs
   `boxedModelEnv(cmd.env, plan, port)` and `scopedClaudeEnv(cmd.env, access)` all have
   `CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1'`.
6. **Other runtimes unchanged**: for fixed inputs, `buildCodexCommand`, `buildGeminiCommand`, `buildOpencodeCommand`
   (the fixtures in `codex-adapter.test.ts`, `gemini-adapter.test.ts`, `opencode-adapter.test.ts`) have no
   `CLAUDE_CODE_DISABLE_AUTO_MEMORY` in env and no `Workflow`/`ReportFindings` in args or written config; and
   `agentEnv(session, provider, parent, extra)` returns exactly `{...inherited, ...session, ...provider, ...extra}` for a
   fixed input (explicit `toEqual`). Strongest form: record each builder's output on the base commit as an inline
   expected value and compare.
7. **Owner untouched**: `buildClaudeOwnerTurnCommand(...)` env has no `CLAUDE_CODE_DISABLE_AUTO_MEMORY` (unless the
   parent env had it); `sessionEnv(...).CLAUDE_CONFIG_DIR` is the agent's config dir, never `homedir()/.claude`.

Existing suites to run (all should pass unchanged; every existing deny assertion uses `arrayContaining` / `toContain`):
`claude-args`, `ceo-settings`, `claude-session-settings`, `session-env-*`, `chat`, `git-deny-*`, `devops-box-runner-built`,
`box-work-dirs` (argv inline snapshots: args do not change), `claude-subagents`, `claude-skills`, `quiet-approvals`,
`sandbox-caches`, `policy-integrity`, `codex-adapter`, `gemini-adapter`, `opencode-adapter`. Skip the `*-real` suites
(need a real sandbox/CLI) and name them for the tester.

## Acceptance criteria mapping

| Criterion | Design / test |
| :- | :- |
| Both names on the deny list for every role, normal/box/chat | `UNUSED_TOOLS_DENIED` in `ALWAYS_DENIED`, `buildDevopsSettings`, `buildDevopsBoxSettings`; tests 1-3 |
| Auto memory off for normal/box/chat | `AUTO_MEMORY_OFF_ENV` in `sessionEnv`; test 5 |
| Own named list with an honest comment | `UNUSED_TOOLS_DENIED` + comment; test 4 |
| Other runtimes same launch | no shared helper changed; test 6 |
| Existing tests pass | only additive changes; suites listed above |
| No prompt/role/skill tells an agent to use them | search in Finding 5; nothing to change |
| Memory setting only in runner-session env, never owner files | env var only, owner turn untouched; test 7 |
| Sandbox, denied paths, permissions, other tools unchanged | only two bare names added to deny; existing policy tests |
| Handoff: setting name, version, older CLI, measurement | Findings 3-4, "Verification" below |

## Verification and measurement (for the builder's handoff and the tester)

**Confirm the variable in the installed binary** (once, outside the sandbox if needed):
`grep -aoc CLAUDE_CODE_DISABLE_AUTO_MEMORY "$(readlink -f "$(which claude)")"` should print a non-zero count on 2.1.332.

**Older Claude Code**: the env var is ignored by a CLI that does not know it; a bare deny of an unknown tool name is a
startup warning only (documented), the same mechanism `SESSION_TOOLS_DENIED` has relied on for newer tool names.
No flag or argv changes, so no "unknown option" exit is possible.

**Measure the effect** in a shift log (`<runner root>/logs/shifts/`) or the stream-json output of one session, before
and after:

1. The first line `{"type":"system","subtype":"init", ..., "tools":[...]}`: `Workflow` and `ReportFindings` must be
   absent after the change.
2. The first `{"type":"assistant", ...}` event's `message.usage`: compare
   `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` for the same role and model. Expected drop:
   about 8,348 + 907 + 810 = ~10,000 tokens (from ~41,000 to ~31,000).
3. No new `<agent config dir>/projects/<project>/memory/` folder appears after the session.

## Risks

- **The variable name is wrong for 2.1.332**: the memory section stays; nothing breaks. Mitigated by the binary check
  above.
- **A startup warning on an older CLI is treated as a failure**: the runner reads stream-json stdout; stderr warnings do
  not end a session today (the same holds for `SESSION_TOOLS_DENIED`).
- **Someone later wants `Workflow` for a role**: remove the name from `UNUSED_TOOLS_DENIED`; the comment says why it is
  there.

Size: about 20 lines of product code and 100-150 lines of tests. Not large.
