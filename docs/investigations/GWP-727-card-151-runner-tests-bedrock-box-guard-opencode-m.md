# GWP-727: runner tests for the Bedrock box guard, the OpenCode model name and two Gemini adapter tests

Base: `development` at 72cea1b7b. GWP-707 has been merged into this base, so the dependency is met. The change touches test files only. Neither Gemini failure has a product cause.

## Question

1. Why do six Bedrock guard tests fail since GWP-665, and how can the guard accept the runner's own empty AWS file without becoming weaker?
2. How can `opencode-real.test.ts` choose its models without hard-coding names?
3. Why does `gemini-adapter.test.ts` fail (a) for the `detectGemini` test inside a shift and (b) now and then for the login/key session test in a full-file run?

## Findings

### 1. Bedrock box guard (reproduced: 4 of 10 fail in `bedrock-box-guard.test.ts` in this worktree)

- `writeBoxToolPins` (`apps/runner/src/box/tool-pins.ts:95,119-120`) writes `<roDir>/tools/empty` (mode 0444, empty). It sets both `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` to that file. `roDir` is `${configDir}.ro`, and `configDir = boxConfigDir(dirname(sandbox.home), level, requestId)` (`src/adapters/claude-code.ts:1946-1958`, `src/box/config-dir.ts:17`). On Linux, `sealBoxEnv` runs at `claude-code.ts:2197` before `launchInHarnessSandbox`, so both `cmd.env` and `spec.env` hold the two names.
- Both test files refuse any name that matches `CRED_KEY = /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/`. That regex matches the two pins, hence `expected [ 'AWS_CONFIG_FILE', …(1) ] to deeply equal []` at `bedrock-box-guard.test.ts:238` and `bedrock-box-guard-real.test.ts:212-217`.
- Bubblewrap gets the environment through `env`, not `--setenv`, so the argv check (`:252`) is not affected. The value checks (`/sentinel/`, the sentinel values, every file under the home) still pass: the pinned path holds no sentinel and the file is empty.
- Unit file: the spawn is stubbed, so the session's `onExit` never runs and `<roDir>/tools/empty` still exists after `adapter.start`. The test can `stat` it from outside.
- Real file: the session really ends, and `onExit` removes `roDir` (`claude-code.ts:2259`), so the file is gone when the test reads the output. The stand-in must report the file's size from inside the box. That is also the stronger check, because it is what the box really saw.

### 2. OpenCode model name

- `OpencodeAdapter.listModels(providers)` (`src/adapters/opencode.ts:617`) runs `opencode models` offline and keeps the ids of the given providers. `adapter.providers(ORG)` returns the providers whose keys are stored for ORG, so `await adapter.listModels(adapter.providers(ORG))` gives the list for the installed version.
- The installed opencode on this workstation lists `anthropic/claude-sonnet-4-6`, `-sonnet-5`, `-haiku-4-5`, ... but not `claude-sonnet-4-5`. Each provider's list also includes entries that are not chat models, such as `google/gemini-2.5-flash-preview-tts`, `google/gemini-embedding-001`, `google/lyria-3-*`, `google/deep-research-*`, `*-fast` and `*-flex` variants, and dated ids. "The first entry of the list" would therefore choose `google/deep-research-max-preview-04-2026`. The choice needs a family filter that only accepts plain chat ids. That is a pattern, not a fixed name.

### 3a. `detectGemini` "registers only when the binary exists" (reproduced in this shift; passes in CI and on devbox)

Root cause (confirmed): inside the shift sandbox (a bubblewrap user namespace where host root is not mapped), `/` and `/home` show owner uid **65534** (the overflow uid), not 0:

```
/home/guildwise-runner-prod/.aom-test 994 700
/home/guildwise-runner-prod          994 700
/home                                65534 755
/                                    65534 755
```

`detectGemini` → `findBinary` (`src/adapters/codex.ts:187`) → `lookupBin` (`src/adapters/bin-lookup.ts`) applies rule R3: every folder above the binary must belong to the runner's uid or to root (`writableByOthers`, `src/policy/startup.ts:152`). `/home` (uid 65534) fails this check. The lookup reports `/home is writable by group or others, or belongs to another user` and returns undefined. In CI and on devbox outside a shift, `/` and `/home` are uid 0, so the test passes there.

This is not a product cause. The runner never looks up a runtime binary from inside such a sandbox, and treating uid 65534 as root would let a binary under a nobody-owned folder through. The `.aom-test` read-only lead (GWP-85) does not apply here: the folder was writable and the fake binary was made.

The same cause breaks 5 of 11 tests in `test/bin-lookup.test.ts` inside a shift (checked). That is outside this card, so a backlog suggestion is filed. In the Gemini file, only this one test goes through the real `lookupBin` (the other 67 pass in this shift).

### 3b. "a login session keeps its login while a key session of the same agent starts and ends" (not reproduced)

- 8 runs of the test alone and 3 full-file runs passed in this shift, at a machine load average of about 30 on 16 CPUs. The test takes about 1.3 s, well under the 30 s/120 s test timeout.
- Every step after the first one waits on an event: B is drained to its exit, A is released by a file and drained, and the fake writes `ends.jsonl` before it exits. The product reads nothing time-dependent here. The agent's token expires at `NOW + 50 min`, `geminiLoginProblem` allows up to 2 h, freshness is taken from the expiry, and the key session never writes the login copy (`prepareHome`, `gemini.ts:1493-1496`).
- The **only timing-dependent step** is `await waitFor(() => w.fake.calls().length === 1)` (`:1555`, helper `:1462-1465`). It gives the fake CLI (a new `node` process) a budget of 300 × 20 ms (at least 6 s) to start, read stdin and append its call, then fails with `expected false to be true`. Under heavy load, for example a full-file run in a shift on a busy devbox, a new node process can take longer than that.
- Root cause, found by elimination rather than observed: **a fixed polling budget for the fake CLI's start**. The fix waits on the session's own event instead, so no budget is involved.
- A partly written `calls.jsonl` line was ruled out for this test. A's record is the first line and fits in one page, so a concurrent read sees all of it or none of it.

## Options compared

| Problem | Option | Verdict |
| --- | --- | --- |
| 1 | Drop the two names from `CRED_KEY` | No: weakens the guard (the card forbids a broader exception) |
| 1 | Exact-name exception, value must equal the runner's computed `<configDir>.ro/tools/empty` and size must be 0 | **Chosen** |
| 2 | Use the first id in the list | No: picks TTS, embedding or deep-research ids |
| 2 | First id (sorted) matching a plain chat family per provider, with a clear error when none matches | **Chosen** |
| 3a | Product: trust uid 65534 like root | No: weakens R3 and is not a product fault |
| 3a | Make the expectation depend on the machine (expect undefined where R3 refuses) | No: the positive path would never be tested in a shift, and the result would depend on the environment |
| 3a | File-level passthrough `vi.mock` of `bin-lookup.ts` that turns off only the owner check (`uid: null`) for this test | **Chosen**: same result everywhere; R3 keeps its own tests in `bin-lookup.test.ts` (outside a shift) |
| 3b | Raise the `waitFor` budget or retry | No (forbidden; it hides the cause) |
| 3b | The fake signals its start on stdout; the test waits for the session's `session` event | **Chosen**: no time budget, and ordering is guaranteed because the fake appends the call before printing |

## Design

### Problem 1: new helper `apps/runner/test/aws-box-files.ts` (used by both Bedrock files)

```ts
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { boxConfigDir } from '../src/box/config-dir.ts';

/** GWP-665: the two AWS file variables the box's tool pins point at the runner's own empty file (box/tool-pins.ts). */
export const AWS_PIN_FILE_KEYS: readonly string[] = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE'];

/** The runner's empty file of a DevOps box: `<configDir>.ro/tools/empty`. */
export const boxEmptyFile = (agentDir: string, level: 'inner' | 'outer', requestId: string): string =>
  join(`${boxConfigDir(agentDir, level, requestId)}.ro`, 'tools', 'empty');

/** Size of a regular file on disk, undefined when missing or not a regular file. */
export function sizeOnDisk(p: string): number | undefined { /* statSync, isFile ? size : undefined */ }

/**
 * The credential variables the guard refuses: every name `credKey` matches, except exactly AWS_CONFIG_FILE and
 * AWS_SHARED_CREDENTIALS_FILE whose value is `emptyFile` itself and whose size (`sizeOf`) is 0.
 */
export function refusedCredentialKeys(
  env: Record<string, string | undefined>,
  credKey: RegExp,
  emptyFile: string,
  sizeOf: (path: string) => number | undefined,
): string[] {
  return Object.keys(env).filter(
    (k) => credKey.test(k) && !(AWS_PIN_FILE_KEYS.includes(k) && env[k] === emptyFile && sizeOf(emptyFile) === 0),
  );
}
```

Keep `CRED_KEY`, `VALUES`, the `/sentinel/` checks, the argv check (`:252`) and the file walk exactly as they are.

**`bedrock-box-guard.test.ts`**

- `startBedrockBox` also returns `empty: boxEmptyFile(dirname(sb.home), level, requestId)`, where `sb` and `requestId` are the local variables it already has.
- `:238` becomes `expect(refusedCredentialKeys(env, CRED_KEY, r.empty, sizeOnDisk)).toEqual([])`. Also add `expect(env.AWS_CONFIG_FILE).toBe(r.empty)`, `expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(r.empty)` and `expect(sizeOnDisk(r.empty)).toBe(0)`, so the exception is shown to be used as intended.
- New `describe('the runner’s empty AWS file is the only exception (GWP-665)')`. Start one inner box (temporary key pair) and take `env = launched[0].command.env`, then:
  1. Another file: `other = join(tmp(), 'config')`, written empty. `{...env, AWS_CONFIG_FILE: other}` gives `['AWS_CONFIG_FILE']`, and the same for `AWS_SHARED_CREDENTIALS_FILE`. Use an empty file on purpose, so the path check alone causes the refusal.
  2. Not empty: `chmodSync(r.empty, 0o644)`, write `'[default]\n'`. Both names are refused.
  3. Missing: `rmSync(r.empty)`. Both names are refused.
  4. Other credential names are still refused, even when their value is the empty file: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_PROFILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, and a near-miss name `AWS_CONFIG_FILE_X`. Each is reported.

**`bedrock-box-guard-real.test.ts`**

- STANDIN: inside the `{ ... }` block, after `ENV-END`, add (escape `${` because this is a JS template literal; the lines below need none):

  ```sh
  for p in "$AWS_CONFIG_FILE" "$AWS_SHARED_CREDENTIALS_FILE"; do
    if [ -n "$p" ] && [ -f "$p" ]; then echo "SIZE $p $(wc -c < "$p" | tr -d ' ')"; else echo "SIZE $p none"; fi
  done
  ```

- Test: `expected = boxEmptyFile(dirname(r.sb.home), level, r.requestId)` (`startBox` already returns `...s`). Parse the env block into a map, splitting each line at its first `=`, and parse the `SIZE` lines into `path → number`. Then assert:
  - `envMap.AWS_CONFIG_FILE === expected` and `envMap.AWS_SHARED_CREDENTIALS_FILE === expected`
  - the size of `expected` is 0
  - `refusedCredentialKeys(envMap, CRED_KEY, expected, (p) => sizes.get(p))` equals `[]`, in place of `:212-217`

  Every other check stays.

### Problem 2: `opencode-real.test.ts` (test at `:407`)

- Add near the top:

  ```ts
  /** A plain chat model of each provider (no tts/embedding/image/live/preview/fast/flex/dated variants): picked from the list, never a fixed name. */
  const CHAT_MODEL: Record<'openai' | 'anthropic' | 'google', RegExp> = {
    openai: /^openai\/gpt-\d+(\.\d+)?$/,
    anthropic: /^anthropic\/claude-(sonnet|opus|haiku)-\d+(-\d+)?$/,
    google: /^google\/gemini-\d+(\.\d+)?-(pro|flash)$/,
  };
  async function listedModel(adapter: OpencodeAdapter, id: keyof typeof CHAT_MODEL): Promise<string> {
    const ids = await adapter.listModels(adapter.providers(ORG));
    const pick = ids.filter((m) => CHAT_MODEL[id].test(m)).sort()[0];
    if (!pick) throw new Error(`${id}: the installed opencode lists no model of ${CHAT_MODEL[id]} (it lists: ${ids.join(', ') || 'nothing'})`);
    return pick;
  }
  ```

- Replace the ternary at `:417-422` with `const model = await listedModel(adapter, id)`.
- Change the header comment (`1.19.4`) so it says the models come from the installed version's list.
- With the list on this workstation, this picks `openai/gpt-4.1`, `anthropic/claude-haiku-4-5` and `google/gemini-2.5-flash`. All three use the API shapes the test expects (`/v1/…`, `/v1/messages`, `/v1beta/models/…`).
- Do not touch the `lists the models` test (`:461`): it already checks prefixes only.

### Problem 3a: `gemini-adapter.test.ts`, owner check off for the detection test only

At file level (imports `vi`; `vi.hoisted` keeps the flag usable in the hoisted factory):

```ts
const binOwner = vi.hoisted(() => ({ check: true }));
vi.mock('../src/adapters/bin-lookup.ts', async (orig) => {
  const real = await orig<typeof import('../src/adapters/bin-lookup.ts')>();
  // a shift sandbox shows / and /home as uid 65534 (root unmapped): R3 would refuse every binary there; R3 has its own tests
  return { ...real, lookupBin: (n: string, p: string, o: Parameters<typeof real.lookupBin>[2]) =>
    real.lookupBin(n, p, binOwner.check ? o : { ...o, uid: null }) };
});
```

In the test at `:639`, set `binOwner.check = false` in a `try` and restore it to `true` in `finally`, around the `detectGemini` and `buildAdapters` calls. Every other test in the file keeps the real behaviour (`check: true`). The cases on missing binary, disabled runtime, win32 and blocked PATH stay. With `uid: null`, the missing path is still refused by the existence check.

Add a short comment in the test that explains why: it checks the detection rules, not the owner rule.

### Problem 3b: wait on the session's start event, not on a polling budget

- Add `FakeMode.announce?: boolean`. When set and the session is a WAIT session, the fake prints `mode.lines[0]` (the `init` line, which the parser turns into a `session` event) right after `appendFileSync(calls.jsonl)`. At `finish()` it prints the remaining lines (`lines.slice(1)`). Without `announce`, nothing changes for the other tests.
- Helper in the describe at `:1451`:

  ```ts
  /** Reads `s`'s events until its `session` event (the fake prints it after it recorded its call); the rest stay queued for `drain`. */
  const started = async (s: { events(): AsyncIterable<RuntimeEvent> }): Promise<void> => {
    for await (const e of s.events()) if (e.kind === 'session') return;
    throw new Error('the session ended before it started');
  };
  ```

  `EventQueue` (`src/adapters/process-session.ts:79`) is one shared queue, and its iterator has no `return`, so a later `drain(a)` receives the rest of the events.
- In the test at `:1549`: `w.fake.set({ lines: REAL_LINES, waitFile: release, announce: true })` and `await started(a)` in place of `waitFor(...)`. Every assertion stays.
- Recommended, same cause and cheap: use `announce` and `started` (one shared helper next to `fakeGemini`) for the other WAIT-start waits in the file: `:1234`, `:1275`, `:1307`, `:1369`, `:1382`, and the GWP-698 two-session test if it uses the same pattern. Keep `waitFor` only where the wait is for cleanup after an exit (`:1373`).

## Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Both Bedrock files pass | `refusedCredentialKeys` replaces the plain name filter in both files |
| Exception only for the two names, path equal and size 0 | `refusedCredentialKeys`: exact name list, `env[k] === emptyFile`, `sizeOf === 0`; the path is computed from `boxConfigDir`, never read from the env |
| Fails for another file, and for a non-empty runner file | New describe, cases 1–3 (missing file too) |
| Other credential variables refused; sentinel checks kept | Case 4; `CRED_KEY`, `VALUES`, `/sentinel/`, argv and file walk unchanged |
| OpenCode: no fixed names; picked from the adapter's list; clear error naming the provider | `listedModel` via `listModels(providers(ORG))`; `throw new Error(\`${id}: …\`)` |
| Gemini file passes inside and outside a shift | 3a: owner check off only for the detection test; 3b: event wait |
| Login/key test passes 10 full-file runs in a row; cause removed, no timeout or retry | 3b: no polling budget left in that test |
| Root causes on the card | Posted as a card comment by the architect (3a confirmed, 3b by elimination); the builder confirms in the handoff |
| No product code changes | None proposed: both Gemini causes are in the tests or the environment |
| Unit tests, type check, lint | Builder runs `pnpm -C apps/runner exec vitest run <the four files>`, then the runner unit suite, `tsc` and biome |
| Devbox run of `opencode-real.test.ts` | Not blocking; done after the build from outside (set `AOM_OPENCODE_REAL_BIN`) |

## Risks and traps

- `bedrock-box-guard-real.test.ts` and `opencode-real.test.ts` cannot run in a shift (bubblewrap cannot nest; opencode needs bwrap). The builder runs the unit file and type checks there. The real runs are done in CI (the Bedrock real file runs in core CI) and on devbox.
- The real Bedrock check depends on the stand-in's `SIZE` lines. If one is missing, the size lookup returns undefined and the test fails, which is the safe direction.
- `chmodSync(r.empty, 0o644)` in case 2: the file belongs to the test user, so this works. CI does not run as root.
- 3a mock: register it with `vi.mock` at the top level (hoisted). Do not call it inside a test. Restore the flag in `finally`, so a failing assertion cannot leak `check: false` into later tests.
- 3b: do not consume A's events with `for await` in a way that ends the queue. `started` returns as soon as it sees `session`.
- The family regexes in the OpenCode test may need to change if the vendor renames its models. The error message lists what the installed version offers, so that change is easy.

## Follow-ups (outside this card)

- `test/bin-lookup.test.ts`: 5 of 11 tests fail inside a shift sandbox for the same uid 65534 reason (checked here). Filed as a backlog suggestion.
