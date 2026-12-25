# GWP-707: Real-program Gemini and OpenCode tests start the session with the organization of the stored key

Revision 2, after GWP-654 and GWP-698 landed (base 0e32e6770). What changed against revision 1:

- Assumptions 1, 2 and 4 hold (section 6).
- Assumption 3 did not fully hold: GWP-698 kept `setup()`/`run()` of `gemini-real.test.ts` as they were, but its new concurrent test has the same missing `orgId`, and its Google-account session can never exit 0 with a fake token. The manager also asked (card thread, Ada, 2026-12-25) to repair a GWP-698 unit test in `gemini-adapter.test.ts`. Both are added: section 3.1 step 6 and section 3.4.

## 1. Question

Three tests fail on development 490b0a741 when they run against the real programs:

- `apps/runner/test/gemini-real.test.ts`: "runs a builder in the sandbox with the key injected by the proxy". It fails with "Gemini has no API key on this workstation".
- `apps/runner/test/opencode-real.test.ts`: "runs a builder through an OpenAI-compatible endpoint".
- `apps/runner/test/opencode-real.test.ts`: "sends each provider's calls to its own API shape".

Since GWP-698 landed, two more tests fail (named on the card thread):

- `apps/runner/test/gemini-real.test.ts`: "gives two sessions of one agent, running at the same time, each its own instructions and sign-in type".
- `apps/runner/test/gemini-adapter.test.ts`: "path-limited edit: an architect or a writer runs in the runner sandbox with a write scope" (on every computer where bubblewrap works).

What must change in the tests (and only in the tests) so that they pass? Where does the new "another organization does not get the key" case go?

Problem 2 of the parent card (`e2e/support/append-events.ts` and the server clock) belongs to **GWP-708**. This card does not touch `e2e/`.

## 2. Findings

### 2.1 How an organization key reaches a session today

Commit 29b40e444 made organization keys scoped to their organization:

- `ShiftStartInput.orgId` / `ChatStartInput.orgId` (`apps/runner/src/adapters/types.ts`) carry the organization of the shift, chat or session turn.
- Gemini: `start()` calls `assertCanRun(input.orgId, input.account)` (`gemini.ts:1566`), which calls `authSelection(orgId, account)` (`gemini.ts:978-1005`), which calls `store.get('google', orgId, …)`. Without `orgId`, the store looks only at the workstation slot. The selection is then `none` with the reason "Gemini has no API key on this workstation: …" (api_key mode), so `start()` **throws before the CLI starts**.
- OpenCode: `run()` calls `providerOf(model, input.orgId, …)` and `providers(input.orgId, …)`. These call `store.configured(orgId)`. Without `orgId`, an organization-only provider is missing, and `providerOf` throws "<id> is not set up on this workstation".
- `ProviderStore.get(provider, orgId)` returns the workstation key first, then that organization's key.

The unit tests already pass `orgId: ORG` and prove the scoping on the fake binary (`gemini-adapter.test.ts`, "never picks an organization key for a run that names no organization"). The real-program tests only gained `orgId: ORG` on the **stored** key, never on the **session**.

### 2.2 The failing tests: cause 1 (no `orgId` on the session)

| Test | Stored key | Session input | Result |
|---|---|---|---|
| gemini "runs a builder…" (`setup('a', [], { orgKey: true })`) | google, org, ORG | `adapter.start({...})` in `run()`, no `orgId` | throws "Gemini has no API key on this workstation" |
| gemini "gives two sessions…" session A (`setup('e', …, { orgKey: true })`) | google, org, ORG | inline `w.adapter.start({...})`, no `orgId` | same |
| opencode "runs a builder through an OpenAI-compatible endpoint" | openai-compatible, org, ORG | `adapter.start({...})` in `run()`, no `orgId` | throws "openai-compatible is not set up on this workstation" |
| opencode "sends each provider's calls…" | openai / anthropic / google, org, ORG | inline `adapter.startChat({...})`, no `orgId` | throws "<id> is not set up…" |

### 2.3 Further causes

**Cause 2: the OpenAI-compatible organization key on a loopback endpoint is never stored (opencode builder test).**
- `ProviderStore.set` checks an organization's endpoint with `orgCredentialEndpointProblem`. `packages/shared/src/models/private-endpoints.ts` refuses loopback, private hosts and plain http for an organization's endpoint **unless** the exact `host:port` is in the private endpoints list.
- The test's fake API is `http://127.0.0.1:<port>/v1`, so `set()` returns `{ stored: false, error }`. The test never reads the result (`opencode-real.test.ts:128` in `setup`, and `:260` in the test).
- Fix in the test: put `127.0.0.1:<port>` of the fake API in the list with `store.setEndpoints([...])` **before** `store.set(...)`. This is what the owner does on a real workstation, so the product rule is not relaxed. The egress side already allows it (`proxyTest: { allowPrivate: true }`, and the adapter passes `privateEndpoints: store.endpoints()`).
- The API-shapes test stores org keys **without** a `baseUrl`, so cause 2 does not apply to it.

**Cause 3: the instructions marker is written through a no-op (both builder tests).**
- Both `run()` helpers call `adapter.writeInstructions(sb, '…INSTRUCTIONS-MARKER…')` and then start with `instructionsMarkdown: ''`. `writeInstructions` is a no-op in both adapters (`gemini.ts:1126`, `opencode.ts`); the instructions travel only in `instructionsMarkdown` (Gemini writes `GEMINI.aom-<key>.md` from it, `gemini.ts:1376-1379`; OpenCode writes the session's own `AGENTS.md` only when it is non-empty).
- So `expect(…).toContain('INSTRUCTIONS-MARKER')` cannot pass. GWP-698 left this alone (its F1). The marker goes into `instructionsMarkdown`.

**Cause 4 (Gemini only, was not fixable here): exit code 41 because the CLI skipped the session's settings.** Fixed by GWP-698 (the session's settings are now bind-mounted read-only at the user settings path, `gemini.ts:1685-1686`). On devbox, key sessions passed with CLI 0.65.0 and 0.74.1 (card thread).

**Cause 5 (new, concurrent test, session B): a fake Google token always ends with exit 41.** The CLI checks an OAuth token with Google (`getTokenInfo`) before it uses it, so the fake `ya29.fake-access` never reaches the fake Code Assist API, and `expect(evB.at(-1)).toMatchObject({ code: 0 })` cannot pass on any machine. The useful thing a fake login session can still prove is that the CLI got the **Google account** sign-in type (oauth-personal) in its own settings: GWP-698's `geminiSignInExit` (`gemini-stream-parser.ts:36-64`) then names "the Google account sign-in" with the CLI's real reason, and not "the CLI found no auth type" / "an auth type it cannot use" (which would mean the session's settings were not read, or another session's were).

**Cause 6 (new, `gemini-adapter.test.ts` path-limited edit test): the session's settings file is gone when the test starts bubblewrap.** The test takes `sandbox` from the recorded launch after the session ended and runs `expectScopedWrites(sb, …)` (`apps/runner/test/scoped-box-check.ts`), which builds a real bwrap argv from it. GWP-698 added `fileBinds: [{ src: <own dir>/settings.json, dest: <ghome>/.gemini/settings.json }]` to the launch, and `harnessMounts` fails closed on a missing source ("sandbox: the file to bind is missing", `harness-sandbox.ts:340-346`). The session's own folder is removed at the end of the session, so the source no longer exists. The destination (the shared user settings file) stays: it is the mount point and is not removed.

### 2.4 Where the "another organization" case goes

| Option | What runs | Fails if started with the key's own org? | Verdict |
|---|---|---|---|
| A. `gemini-real.test.ts`: org key of ORG stored; session of OTHER; expect refusal "no API key", and no request at the fake API | The adapter's real start path with the real bin configured. The refusal happens before the CLI is spawned. | Yes: with ORG, `start()` resolves, the CLI runs and calls the fake API | **Chosen.** |
| B. `opencode-real.test.ts`: session of OTHER; read the generated opencode config | Real CLI | Yes, but only through product internals | Rejected |
| C. Gemini with a workstation key + org key; session of OTHER | Real CLI | **No**: the workstation key wins in every org | Rejected |

To stop option A passing by accident, the case first asserts that the store **does** hold the key for ORG: `adapter.authSelection(ORG)` is `{ via: 'key', source: 'org' }`.

## 3. Design (tests only)

No file under `apps/runner/src`, `apps/server/src` or `packages/shared/src` changes. `bin-home.ts`, `seal-helpers.ts` and `scoped-box-check.ts` do not change (the last is shared by the codex, claude and opencode tests).

### 3.1 `apps/runner/test/gemini-real.test.ts`

1. Add `const OTHER_ORG = '22222222-2222-4222-8222-222222222222';` next to `ORG` (same value as in `gemini-adapter.test.ts`).
2. In `setup()`, check the result of `store.set` in `put` (`expect(await store.set({...})).toMatchObject({ stored: true })`, or without `await` if `set` is synchronous), so that a refused key fails there with its reason.
3. Change `run`:
   ```ts
   const run = async (perms: object, roleKey = 'builder', chat = false, over: { orgId?: string } = {}) => {
     const orgId = 'orgId' in over ? over.orgId : ORG;
     // no writeInstructions call: it is a no-op; the instructions travel in the start input
     ...
     chat
       ? adapter.startChat({ ..., ...(orgId ? { orgId } : {}) } as never)
       : adapter.start({
           ...,
           instructionsMarkdown: '# Instructions\nBe brief. INSTRUCTIONS-MARKER\n',
           ...(orgId ? { orgId } : {}),
         } as never);
   ```
   Tests "limits a role…" and "streams a chat…" use workstation keys, which win in every organization, so nothing changes for them. The login test ("uses the owner's Google login…") builds its own start call: leave it alone.
4. No other change in the builder test.
5. New case, inside the same `describe.skipIf(!BIN || !bwrapOk)`:
   ```ts
   it('does not give an organization key to a session of another organization', async () => {
     resetHarnessProbe();
     const w = await setup('o', [{ text: 'must not be asked' }], { orgKey: true });
     try {
       // the key is held, for its own organization (guards against a vacuous pass)
       expect(w.adapter.authSelection(ORG)).toMatchObject({ via: 'key', source: 'org' });
       expect(w.adapter.authSelection(OTHER_ORG)).toMatchObject({ via: 'none' });
       await expect(w.run(BUILDER, 'builder', false, { orgId: OTHER_ORG })).rejects.toThrow(/no API key/);
       expect(w.api.seen).toEqual([]);
     } finally {
       w.ipc.close();
     }
   }, 120_000);
   ```
   **Mutation check (test plan step 3).** Change `{ orgId: OTHER_ORG }` to `{ orgId: ORG }`: the `rejects` assertion then fails (the real CLI runs and calls the fake API; without the real CLI, the same mutation is visible because `authSelection(ORG)` is `key`). Restore it and report the result in the handoff.
6. **(New in revision 2.) The concurrent test** "gives two sessions of one agent, running at the same time, each its own instructions and sign-in type":
   - **Instructions: two key sessions.** Start A and B on the same `w.adapter` (api_key mode, the org key of ORG), both with `orgId: ORG`, A with `instructionsMarkdown` `MARK-A`, B with `MARK-B`, each in its own worktree (`w.wt`, `wtB`) and shift id (`sA`, `sB`), both through `Promise.all`. One adapter is what production has; both reach the one fake Gemini API (`w.api`, its script falls back to `{ text: 'finished' }`). Assert:
     - both exit events `{ kind: 'exit', code: 0 }`;
     - the `streamGenerateContent` calls are at least 2 and all carry the key `AIza-ORG-KEY-never-in-sandbox`;
     - every stream body contains exactly one of `MARK-A` / `MARK-B` (`(b.includes('MARK-A')) !== (b.includes('MARK-B'))`), and each marker appears in at least one body. That is the "own instructions" proof without a second API.
   - **Sign-in type: the Google account session.** Keep the login adapter and its `oauth_creds.json` copy (as now), start it concurrently with A and B (a third entry in the same `Promise.all`, with `orgId: ORG` like every product start, its own worktree and shift id). Its token is fake, so the CLI ends with exit 41. Assert instead of `code: 0`:
     ```ts
     expect(evC.at(-1)).toMatchObject({ kind: 'exit', code: 41 });
     const err = (evC.at(-1) as { error?: string }).error ?? '';
     expect(err).toContain('did not accept the Google account sign-in');
     expect(err).not.toMatch(/found no auth type|auth type it cannot use|Invalid auth method|Please set an Auth method/i);
     expect(err).not.toContain('AIza-ORG-KEY');
     ```
     This shows that the login session read its own settings (oauth-personal) while the two key sessions ran with gemini-api-key in the same agent home at the same time.
   - Drop the fake Code Assist server (`fakeCodeAssist`, `caUrl`, `CODE_ASSIST_ENDPOINT`) if nothing else uses it; the CLI never reaches it with a fake token. If the builder keeps it for a later real-token run, the assertions on `ca.seen` must go, because it gets no stream call.
   - Rename the test if its title no longer fits, for example "gives sessions of one agent, running at the same time, each its own instructions and sign-in type".

### 3.2 `apps/runner/test/opencode-real.test.ts`

Unchanged since revision 1 (the file and the code under test did not change with GWP-654 or GWP-698 beyond the DevOps box):

1. In `setup()`:
   - Before the store loop, list the fake endpoints of the **org** providers that have a `baseUrl`:
     ```ts
     const hostPort = (u: string) => new URL(u).host; // '127.0.0.1:41234'
     const orgEndpoints = providers.filter((p) => p.org && p.baseUrl).map((p) => hostPort(p.baseUrl as string));
     if (orgEndpoints.length) expect(store.setEndpoints(orgEndpoints)).toEqual({ stored: true });
     ```
   - Check each `store.set(...)` with `toMatchObject({ stored: true })`.
2. `run`: add `orgId?: string` to its `opts`, with default `ORG`, and pass it to both `start` and `startChat`. Move the marker into `instructionsMarkdown: '# Instructions\nINSTRUCTIONS-MARKER\n'` and drop the no-op `writeInstructions` call. "limits a role without a shell…" still reads the repository `AGENTS.md` (the adapter lists the session's own file first and the repository's second), so `REPO-AGENTS-MARKER` stays.
3. In the OpenAI-compatible builder test, before the second `w.store.set(...)` (for `api2`): `expect(w.store.setEndpoints([hostPort(`${api2.url}/v1`)])).toEqual({ stored: true })`, and check that `set` returns `{ stored: true }`. `setEndpoints` replaces the list; the first fake is not used any more.
4. In the API-shapes test, add `orgId: ORG` to the inline `adapter.startChat({...})`.
5. Leave "lists the models…" alone (`reportConfigured()` counts every organization's keys by design).

### 3.3 Not changed

- `e2e/**`: GWP-708.
- Product code, `bin-home.ts`, `seal-helpers.ts`, `scoped-box-check.ts`.

### 3.4 (New in revision 2) `apps/runner/test/gemini-adapter.test.ts`, path-limited edit test

Keep the write-scope assertions; let the real-bubblewrap check run with a settings file that exists. In the `if (realBwrap)` branch, before `expectScopedWrites`, give each file bind a source the test writes, keeping the destination (the shared user settings file, which still exists):

```ts
if (realBwrap) {
  // the session's own settings file is removed with the session; the box needs one that exists at launch
  const stubDir = mkdtempSync(join(sb.tmp, 'settings-'));
  const fileBinds = (sb.fileBinds ?? []).map((f, n) => {
    const src = join(stubDir, `settings-${n}.json`);
    writeFileSync(src, '{}\n');
    return { ...f, src };
  });
  expect(fileBinds.length).toBe(1); // the launch does carry the session's settings bind
  expectScopedWrites({ ...sb, fileBinds }, { allowedFile: 'README.md', blockedFile: 'package.json', outside: binHome() });
}
```

Notes for the builder:
- `sb.tmp` exists after the session (`expectScopedWrites` itself makes a temp folder in it). If the type of `HarnessLaunch['sandbox']` does not expose `fileBinds`, read it through the launch's sandbox type that `harnessBwrapArgs` takes; do not change the helper.
- Assert also that the recorded bind's destination ends with `.gemini/settings.json`, so a later change that drops the bind is seen.
- Do not touch `scoped-box-check.ts`: codex, claude and opencode tests share it.

## 4. Acceptance criteria → design

| AC | Covered by |
|---|---|
| Gemini builder-with-org-key test starts with the key's org and passes on devbox | §3.1 step 3 (`orgId: ORG` in `run`) and the instructions fix (cause 3). Exit 41 is fixed by GWP-698 (cause 4). |
| OpenCode compat builder and API-shapes tests start with the key's org and pass on devbox | §3.2 steps 1-4 |
| New case: another org's session does not receive the org key, and passes | §3.1 step 5, with its mutation check |
| No file under `apps/runner/src`, `apps/server/src`, `packages/shared/src` changed | Only three test files change. `git diff --stat 0e32e6770 -- apps/runner/src apps/server/src packages/shared/src` must be empty. |
| Normal runner suite still passes | The real files stay inside `describe.skipIf(!BIN \|\| !bwrapOk)`, skipped without `AOM_GEMINI_REAL_BIN` / `AOM_OPENCODE_REAL_BIN`. The path-limited edit test (§3.4) runs in the normal suite and must pass where bubblewrap works. Run the runner unit tests plus typecheck and lint. |
| Devbox run after the build, non-blocking, result on the card | Handoff note: run `AOM_GEMINI_REAL_BIN=… vitest run test/gemini-real.test.ts` and `AOM_OPENCODE_REAL_BIN=… vitest run test/opencode-real.test.ts` on devbox and post pass, or the cause of any remaining failure. The concurrent test (§3.1 step 6) is part of that run. |

## 5. Risks

- **Exit 41 text for the login session** depends on the CLI's stderr on a refused token. The assertion only needs `did not accept the Google account sign-in` (fixed text from `geminiSignInExit`) and the absence of the two configuration reasons, so a CLI version change in the wording of its own message does not break it.
- **Two key sessions on one fake API**: the script counter is shared. The default `{ text: 'finished' }` covers the extra calls; do not assert which reply each session got.
- **Other failures in the real runs** (a CLI version change): report the cause on the card; do not change product code.
- **Size:** small (about 80 to 120 changed lines in three test files).

## 6. Assumptions about the dependencies, checked against the landed code (0e32e6770)

1. **Holds.** GWP-698 gives each session its whole settings in its own `settings.json`, bind-mounted read-only at the user settings path (`gemini.ts:1341-1379`, `:1685-1686`; `harness-sandbox.ts` `fileBinds`). On devbox, key sessions passed with CLI 0.65.0 and 0.74.1 (card thread). A fake Google token still ends with exit 41, which is cause 5, not a failure of this assumption.
2. **Holds.** `authSelection(orgId?, account?)` is unchanged in shape (`gemini.ts:978-1005`); `store.get('google', orgId, …)` keeps workstation-before-org; the api_key reason text is still "Gemini has no API key on this workstation: add a Google Gemini key under Model providers", so `/no API key/` stays.
3. **Partly wrong; revised.** `setup()`/`run()` are as before (no `orgId`, no `instructionsMarkdown`, the no-op `writeInstructions` remains), so §3.1 steps 1-5 stand. But GWP-698's concurrent test needs `orgId: ORG` too, and its login session cannot exit 0 with a fake token: §3.1 step 6. Its unit test change also left the path-limited edit test failing where bubblewrap works: §3.4.
4. **Holds.** GWP-654 changed only the DevOps box (box config dir keep rules, pins, read-only config home) and passes `scopedVaults` to the box of card shifts. `providerOf`/`providers(orgId)`, `ProviderStore` and `private-endpoints.ts` are unchanged since 490b0a741, so §3.2 stands as designed.
