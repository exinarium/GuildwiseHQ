# GWP-125: Claude Code adapter: version-gate `--system-prompt-snapshot`

Follow-up of GWP-77 (design risk 5, backlog #35).

## Question

GWP-77 made the Claude Code adapter pass `--append-system-prompt-file <own>/instructions.md --system-prompt-snapshot off`
to every shift and chat session that has its own instructions file. The runner refuses Claude Code below 2.1.257 only when the
sandbox is on, and below 2.1 in every case. If the snapshot flag came after the version the gate lets through, an older CLI
exits at once with `unknown option` and no Claude session starts. Which version introduced the flag, and how should the
adapter handle CLIs that do not have it?

## Findings

### F1. When the flag arrived

| Source | What it says |
| :- | :- |
| `CHANGELOG.md` of anthropics/claude-code (tag `v2.1.267`, raw.githubusercontent.com) | Under **2.1.267**: "Added `--system-prompt-snapshot off` to render the system prompt fresh on every request instead of reusing …". No entry for 2.1.257 to 2.1.266 mentions the flag. |
| Claude Code CLI reference (code.claude.com/docs/en/cli-reference), row `--system-prompt-snapshot` | "… Requires Claude Code v2.1.257 or later". |
| Third-party release notes (claude-world.com, "Claude Code v2.1.267: maxEffortLevel Setting, `--system-prompt-snapshot off` …") | Present the flag as new in 2.1.267. |
| openclaw/openclaw issue #167799 | 2.1.221 rejects the flag with `unknown option` and exit code 1. |
| `claude --help` of 2.1.332 (installed on this workstation) | Lists `--system-prompt-snapshot <on|off>` (choices `on`, `off`). |

The two first-party sources disagree: the docs say 2.1.257, the changelog says 2.1.267. Neither can be checked against a
real binary here (only 2.1.332 is installed, and older binaries cannot be fetched from the sandbox). **We take the later
version, 2.1.267.** If the docs are right, CLIs from 2.1.257 to 2.1.266 just go without the snapshot flag. That is the safe
path in option (a) below: those sessions still start with the same system prompt. If we took 2.1.257 and the changelog is
right, those CLIs would fail to start at all.

So the flag is newer than the runner's minimum of 2.1.257 (and much newer than the 2.1 floor that applies with the sandbox
off). Requirement 3 of the card (flag available at or below 2.1.257, test-only change) does not apply.

### F2. Where the flag and the version live today

- `apps/runner/src/adapters/claude-code.ts:412` `instructionArgs(file)` returns
  `['--append-system-prompt-file', file, '--system-prompt-snapshot', 'off']` when a file is set, else `[]`.
- It is used by `buildClaudeCommand` (line 441) and `buildClaudeChatCommand` (line 512).
  - `startShiftSession` (line 2421) and `startChatSession` (line 2637) pass `instructionsFile`, so they get both flags.
  - The two boxed starts (lines 2026 and 2271) pass only `launchSettings`, so they get neither flag today. No change there.
  - The owner turn (`buildOwnerTurnCommand`, line 577) uses `--append-system-prompt-file` without the snapshot flag. No change there.
- `capabilities()` (line 1370) runs `claude --version`, parses `(\d+)\.(\d+)(?:\.(\d+))?`, and returns the match as
  `version`. It does not keep the version anywhere.
- `capabilities()` is called right before every start: `supervisor.ts:1615` for shifts, and `chat.ts:821/1105/1219/1282`
  for owner turns, session turns and chats. So a version cached by `capabilities()` is fresh for the start that follows (same
  adapter instance, same process).
- `apps/runner/src/toolchain/version.ts` already has `versionAtLeast(have, want)` (segment-wise numeric compare; a missing
  segment counts as 0, so `2.1` is below `2.1.267`).

### F3. A trap: probing `--version` from the start path

Many runner tests start the adapter with a fake `claude` shell script (for example `claude-session-settings.test.ts:155`).
Those scripts do not handle `--version`: that one touches `started-` and then waits forever for a `release-` file. If the
start path ran its own `claude --version` probe, every such test would hang until the probe timed out. Reading the version
that `capabilities()` already found avoids a second probe entirely.

## Options

| | (a) Gate the flag on the detected version | (b) Raise the minimum to 2.1.267 |
| :- | :- | :- |
| CLIs ≥ 2.1.267 | Unchanged argv | Unchanged argv |
| CLIs 2.1.257–2.1.266 (sandbox on) | Start, no snapshot flag | Refused |
| CLIs 2.1–2.1.256 (sandbox off) | Start, no snapshot flag | Refused (a new refusal for sandbox-off runners) |
| Uncertain first version (F1) | Costs nothing if the docs are right | Would refuse CLIs that may support the flag |
| Card constraints | Keeps the minimum-version path untouched | Would change the refusal path and docs |

The only loss under (a) is that a resumed chat on an old CLI replays its first launch's system prompt. That was the
behaviour before GWP-77 for every CLI, and it ends at the first compaction.

## Recommendation

**Option (a).** Gate the snapshot flag at 2.1.267. Keep `--append-system-prompt-file` in every case.

## Design

### 1. Constant and helper (`apps/runner/src/adapters/claude-code.ts`, next to `instructionArgs`)

```ts
import { versionAtLeast } from '../toolchain/version.ts';

/**
 * First Claude Code version that accepts `--system-prompt-snapshot`. Claude Code's CHANGELOG.md lists it under 2.1.267
 * ("Added `--system-prompt-snapshot off` to render the system prompt fresh on every request …"). The CLI reference
 * (code.claude.com/docs/en/cli-reference) says "Requires Claude Code v2.1.257 or later". We take the later of the two:
 * an older CLI exits with "unknown option" (seen on 2.1.221), so a version below this one only loses the flag.
 */
export const SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION = '2.1.267';

const warnStderr = (m: string) => process.stderr.write(`WARN claude: ${m}\n`);

/**
 * GWP-77 … (keep the existing comment). The snapshot flag only for a CLI known to accept it (GWP-125): below
 * SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION, or with no detected version, the file flag goes alone (same system prompt text).
 */
export function instructionArgs(
  file: string | undefined,
  cliVersion: string | undefined,
  warn: (m: string) => void = warnStderr,
): string[] {
  if (!file) return [];
  const args = ['--append-system-prompt-file', file];
  if (cliVersion === undefined)
    warn(`Claude Code version unknown: starting without --system-prompt-snapshot off (needs ${SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION})`);
  else if (versionAtLeast(cliVersion, SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION)) args.push('--system-prompt-snapshot', 'off');
  return args;
}
```

- Warn only when there is an instructions file (no file means no question about the flag).
- Below the gate, no warning is needed: that is a known, supported state. A debug line is optional; leave it out to keep
  the logs quiet.

### 2. Pass the version through the builders

- `ClaudeCommandFiles` gets one optional field:
  `/** GWP-125: the CLI version `capabilities()` detected; decides `--system-prompt-snapshot`. */ cliVersion?: string;`
- `buildClaudeCommand` and `buildClaudeChatCommand` call `instructionArgs(opts.instructionsFile, opts.cliVersion)`.
  Same position in argv as today, so for a CLI at or above the gate the argv is byte-identical to today's.

### 3. Remember the version in the adapter

- New private field on `ClaudeCodeAdapter`: `private cliVersion: string | undefined;`.
- In `capabilities()`:
  - on a parsed version: `this.cliVersion = m[0];` (before the `ok` checks, so a refused CLI is still remembered);
  - when the probe fails (`exitCode !== 0`, no match, or the `catch`): `this.cliVersion = undefined;`.
  - The early `realClaudeBlocked()` return leaves it alone (no session starts there anyway).
- `startShiftSession` (line 2435 options object) and `startChatSession` (line 2639 options object) add
  `...(this.cliVersion ? { cliVersion: this.cliVersion } : {})`.
- Do not add a `--version` probe to the start path (F3).
- Boxed starts and the owner turn: no change (they pass no instructions file / build their own argv).

A start that runs without a `capabilities()` call first (only tests do that) has no version, so it takes the safe path and
warns once per start. That is the "undetectable" case from the card.

### 4. Docs

- `docs/investigations/GWP-77-n4-per-session-agent-configuration-for-every-adapt.md`, risk 5: append one line with the
  finding: the flag arrived in 2.1.267 (changelog; the CLI reference says 2.1.257); the adapter passes it only when
  `capabilities()` saw a version at or above 2.1.267 (GWP-125).
- Optional, `docs/RUNNER.md` line 99: "(2.1.257 or newer; 2.1.267 or newer recommended, so a resumed chat picks up changed
  instructions)". Keep it to that half sentence or leave it out; do not change the stated minimum.

### Not in scope (do not touch)

- The minimum-version refusal in `capabilities()` (lines 1414–1420). Note for a later card: its check
  `minor >= 1 && patch >= 257` would refuse a future 2.2.0 to 2.2.256 with the sandbox on. This is suggested separately on
  the backlog.
- `codex.ts`, `gemini.ts`, `read-only-dirs.ts` (GWP-126 / GWP-127).
- The system prompt text and how `writeSessionInstructions` writes the file.

## Tests (`apps/runner/test/claude-args.test.ts`)

Update the existing test at lines 88–103 and add cases next to it:

1. **At the gate** (`cliVersion: '2.1.267'`) and **above** (`'2.1.332'`, `'3.0.0'`): the args contain
   `'--append-system-prompt-file', '/own/instructions.md', '--system-prompt-snapshot', 'off'` as one contiguous run, in the
   same position as today (right after `--settings <file>`, before `--strict-mcp-config`). Do this for `buildClaudeCommand`
   and `buildClaudeChatCommand`.
2. **Below** (`'2.1.266'`, `'2.1.257'`, `'2.1'`): `--append-system-prompt-file /own/instructions.md` is there exactly
   once, and `--system-prompt-snapshot` is absent.
3. **Undetectable** (no `cliVersion`): no snapshot flag, file flag kept, and a warning is written. Either call
   `instructionArgs('/own/instructions.md', undefined, warn)` with a `vi.fn()` and assert it was called once with text that
   names `--system-prompt-snapshot`, or `vi.spyOn(process.stderr, 'write')` around `buildClaudeCommand`. Also: no file
   means no warning (`instructionArgs(undefined, undefined, warn)` → `[]`, `warn` not called).
4. Keep the existing "without a file: no flag" assertions.
5. Optional adapter-level test: a fake `claude` that prints `2.1.200 (Claude Code)` for `--version` and records its argv
   otherwise. `capabilities()` then `start()` gives no snapshot flag; with `2.1.332` both flags. Use `sandbox: 'off'`
   so the old version is not refused. If this is fiddly, the unit tests above cover the acceptance criteria.

Run `claude-args.test.ts`, `claude-session-settings.test.ts` and `owner-turn-command.test.ts` with vitest. The sessions in
`claude-session-settings.test.ts` will now start without the snapshot flag and print the warning. None of them assert on that
flag, so they pass unchanged.

## Acceptance criteria → design

| Criterion | Where |
| :- | :- |
| Introducing version and source next to the constant | `SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION` comment (Design 1) |
| Below the gate: no snapshot flag, file flag kept | `instructionArgs` + tests 2 |
| At or above: both flags, unchanged | tests 1 (same position as today) |
| Undetectable: no snapshot flag, warning | `instructionArgs` warn path + test 3 |
| Existing tests pass | claude-args, claude-session-settings, owner-turn-command |

## Risks

- **The docs are right and the changelog is wrong (2.1.257).** Then 2.1.257–2.1.266 lose the snapshot flag without
  needing to. The only effect is a stale system prompt on a resumed chat until it compacts. Lowering the constant later is
  a one-line change.
- **The version is out of date at start time.** Someone upgrades or downgrades the CLI between `capabilities()` and the
  spawn, which is milliseconds apart. A downgrade in that window would fail one start, and the next `capabilities()`
  corrects the cached version. Acceptable.
- **Per-account binaries.** All accounts use `this.cfg.bin` (`accountClaudeConfig` keeps `bin`), the same binary
  `capabilities()` probes. If accounts ever get their own binaries, the version would need to be kept per binary.

## Sources

- Claude Code CHANGELOG, tag v2.1.267: https://raw.githubusercontent.com/anthropics/claude-code/v2.1.267/CHANGELOG.md
- Claude Code CLI reference: https://code.claude.com/docs/en/cli-reference
- Release notes for 2.1.267: https://claude-world.com/articles/claude-code-21267-release/
- 2.1.221 rejecting the flag: https://github.com/openclaw/openclaw/issues/167799
- `claude --help`, Claude Code 2.1.332 (this workstation)
