# Hire from a pack: sandbox warning and confirmation for an unsandboxed runtime

## Question

The "Hire from a pack" dialog (`apps/web/src/components/capabilities/HirePackDialog.tsx`, opened from `PacksTab` and
`PickPackToHire`) lets the user pick a workstation and a model (and with it a runtime) that has no OS sandbox. It shows no
warning and asks for no confirmation. Every other hire dialog uses the shared check (`isRuntimeUnsandboxed` in
`apps/web/src/lib/sandbox.ts`) and the shared `SandboxWarning` component. How should the pack dialog do the same, and does the
server need a change?

## Findings

### The dialog today

- Workstation: `station = mine.find((w) => w.id === (workstationId || mine[0]?.id))`.
- Runtime: there is no runtime select. The `ModelSelect` value is `"<runtime>/<model>"` or `''` ("The role's default").
  `submit()` splits it: `const [runtime, ...m] = model.split('/')` and sends `runtime` + `model` only when both are present.
- `ready` gates the `confirm-hire` button (selection, names, station, access, private-pack consent). Nothing about the sandbox.
- The body never carries `acknowledgeUnsandboxed`.

### Which runtime the server checks

`hireFromPack` (`apps/server/src/commands/pack-hire.ts:226`) only queues a read of the persona text and returns
`{ requestId }` (202). The agents are hired later in `completeHire` (`pack-hire.ts:~520-560`), which calls `hireAgent` once per
persona and forwards `params.acknowledgeUnsandboxed` (`pack-hire.ts:554`). `hireAgent` runs
`sandboxGate(..., req.runtime ?? dm.runtime, req.acknowledgeUnsandboxed, ...)` (`commands/agents.ts:~460`), which throws
`409 unsandboxed_ack_required` for an `unsandboxed` runtime without the flag (`agents.ts:~315`).

When no model is picked, `dm.runtime` is the role's default runtime. For a persona role that is `claude-code`
(`roleFromPersona`, `packages/shared/src/capabilities/authoring.ts:690`). For a persona seated on a built-in business role it is
also `claude-code` (`packages/shared/src/roles/business.ts:52`). So the runtime the dialog must check is:

```ts
const [pickedRuntime] = model.split('/');
const effectiveRuntime = (model && pickedRuntime) || 'claude-code';
```

`HirePackAgentForm` uses the same `'claude-code'` fallback (`HirePackAgentForm.tsx:79`).

Two server cases skip the gate, and the client check is harmless there: a simulated workstation (runtime becomes `mock`) and
an office PC with a business seat (runtime becomes `direct-model`, which returns before the sandbox check). Such a workstation
does not report `claude-code` as `unsandboxed` in practice. If it ever did, the dialog would ask for a confirmation the server
does not need, and the flag would be ignored. That is the safe side.

### Server contract: no change needed

`HireFromPackRequestSchema` (`packages/shared/src/api/capabilities.ts:423`) already has
`acknowledgeUnsandboxed: z.boolean().optional()`. The command forwards it. `useHireFromPack`
(`apps/web/src/api/queries/my-capabilities.ts:208`) posts the body unchanged, so it needs no change either.

### Server refusal arrives without a code

The sibling dialogs set `serverWantsAck` when the mutation error has `code === 'unsandboxed_ack_required'`. That cannot happen
here. The refusal happens in `completeHire`, after the 202, and comes back through `/api/pack-hires/:id` as
`{ status: 'failed', error: '<message>' }`. `useHireFromPack` turns that into a plain `Error(message)` with no `code`.
A `code` check in `onError` would never fire, and matching the message text would copy the rule into a second place, which the
card forbids. The client check uses the same `station.runtimes` data the server checks, so the two only differ when the
workstation list is stale. In that case the server message ("... runs the X runtime without an OS sandbox ...") appears in the
dialog's `ErrorBox`, and no agent is hired (the gate fails on the first persona, before any hire). **Recommendation: no
`serverWantsAck` in this dialog.** This is a deliberate difference from the siblings, and the code should say so in a comment.

### Pattern to copy (the shared rule, not a copy of it)

`HirePackAgentForm.tsx:79-83, 136, 302-321` and `HirePackTeamDialog.tsx:181-186, 204, 233, 547-565`:

```ts
const unsandboxed = !!station && isRuntimeUnsandboxed(station.runtimes, effectiveRuntime);
const ackKey = `${station?.id}:${effectiveRuntime}`;
const acked = ackedFor === ackKey;          // state: const [ackedFor, setAckedFor] = useState('');
...
ready = ... && (!unsandboxed || acked)
body: ...(unsandboxed && acked ? { acknowledgeUnsandboxed: true } : {})
```

```tsx
{unsandboxed && station && (
  <div className="flex flex-col gap-2" data-testid="persona-hire-unsandboxed">
    <SandboxWarning testId="persona-hire-sandbox-warning" role="alert" lead="Warning:">
      {agentWarning(station.name, sandboxReasonOf(station.runtimes, effectiveRuntime))}
    </SandboxWarning>
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1" checked={acked}
        onChange={(e) => setAckedFor(e.target.checked ? ackKey : '')} />
      <span>I understand {chosen.length > 1 ? 'these agents run' : 'this agent runs'} without an OS sandbox on {station.name}</span>
    </label>
  </div>
)}
```

The wording comes from `agentWarning` / `sandboxReasonOf` / `SandboxWarning`. The checkbox sentence is the same as the
siblings' (singular as in `HirePackAgentForm`, plural as in `HirePackTeamDialog`). The test id uses its own prefix
(`persona-hire-…`) so it cannot clash with `pack-hire-sandbox-warning` of `HirePackAgentForm` in a test or page query. It still
ends in `sandbox-warning`, like all the others.

### Resetting the confirmation (AC 3)

With `ackKey`, a confirmation is tied to one workstation and runtime. Moving to another combination makes `acked` false right
away, so it never carries over. One gap: A → B → A would bring back the tick for A, because `ackedFor` still holds A's key.
The card says switching "clears the earlier confirmation". To meet that literally, also clear it in the change handlers:

- Workstation `Select` `onChange`: `setWorkstationId(v); setAckedFor('');`
- `ModelSelect` `onChange`: `setModel(v); if (runtimeOf(v) !== effectiveRuntime) setAckedFor('');` (changing only the model on
  the same runtime keeps the tick). `runtimeOf(v) = (v && v.split('/')[0]) || 'claude-code'`.

Keep `ackKey` as well, because the station can also change without a handler running (for example `mine[0]` changes when a
workstation goes inactive).

## Options compared

| Option | Verdict |
|---|---|
| A. Copy the sibling pattern in `HirePackDialog` (shared helpers, `ackKey`, flag in body), no server change | **Recommended.** Small, uses only the shared rule and component, contract already supports it. |
| B. Pull a shared `useUnsandboxedAck` hook out of the three dialogs | Nicer, but it changes the two sibling dialogs, which the card says must not change. Better as a follow-up. |
| C. Also return an error code from `/pack-hires/:id` so the dialog can set `serverWantsAck` | Server and shared schema change for a stale-data case only. Not needed for the acceptance criteria. |

## Design (option A)

Files to change:

1. `apps/web/src/components/capabilities/HirePackDialog.tsx`
   - Imports: `agentWarning, isRuntimeUnsandboxed, sandboxReasonOf` from `../../lib/sandbox.ts`; `SandboxWarning` from
     `../SandboxWarning.tsx`.
   - State: `const [ackedFor, setAckedFor] = useState('');`
   - Derived: `effectiveRuntime`, `unsandboxed`, `ackKey`, `acked` (see above).
   - `ready`: add `&& (!unsandboxed || acked)`.
   - `submit()` body: add `...(unsandboxed && acked ? { acknowledgeUnsandboxed: true } : {})`. Leave the rest of the body
     unchanged.
   - Handlers: clear `ackedFor` on a workstation change and on a runtime change (see AC 3 above).
   - Render: the warning block inside the `chosen.length > 0` section, after the `ModelSelect` (and the access editor) and
     before `hire-review`. It is shown only when `unsandboxed && station`.
   - A one-line comment: the refusal of the async hire comes back without a code, so there is no `serverWantsAck` here.
2. `apps/web/src/test/hire-runtimes.test.tsx`: the block `describe('HirePackDialog on every runtime')` (lines 321-352)
   currently tests the bug ("shows no sandbox warning (today)", "not.toHaveProperty('acknowledgeUnsandboxed')" with an
   unsandboxed runtime). **Rewrite it** for the new behaviour (tests below). Leave the `HireDialog`, pack-agent form and crew
   blocks unchanged. They are the regression check for the other dialogs.

No server, shared or query-hook changes. No E2E spec refers to this dialog (checked `e2e/`). `my-capabilities.test.tsx` uses
workstations with only a `mock` runtime and no sandbox field, so the new check returns false there and those tests do not
change.

### Tests (in `hire-runtimes.test.tsx`, `describe('HirePackDialog on every runtime')`)

The fixture already has `station([...unsandboxed])`, the persona `analyst`, `posts()`, and the `/api/packs/:id/hire` →
`/api/pack-hires/r1` mocks.

- (a) `it.each(RUNTIMES)` with only `rt` unsandboxed: tick "Hire Mary, Analyst", pick the first `${rt}/…` model. Then
  `persona-hire-sandbox-warning` is visible and contains "Runs without an OS sandbox on Desk", `confirm-hire` is disabled,
  and clicking it posts nothing. Tick the checkbox `/runs without an OS sandbox on Desk/`. Now `confirm-hire` is enabled,
  click it, and the body matches `{ workstationId: WS, runtime: rt, model, acknowledgeUnsandboxed: true }`.
- (b) Reset: two runtimes unsandboxed (for example `station(['codex','gemini'])`). Pick a codex model and tick the box. Pick a
  gemini model: the warning is still there, the checkbox is unticked, the button is disabled. Also pick codex again: still
  unticked (the explicit clear). Optionally the same with two workstations (add a second station with the same user, `ID(11)`).
- (c) `it.each(RUNTIMES)` with all sandboxed (`station([])`): pick a model, no element matching
  `[data-testid$="sandbox-warning"]`, the button is enabled, and the body has no `acknowledgeUnsandboxed` (this keeps the old
  assertion for the sandboxed case).
- (d) Default model (no model picked) with `station(['claude-code'])`: the warning shows (role default runtime `claude-code`).
  With `station(['codex'])` and no model picked: no warning.

Run `pnpm --filter web test` (vitest) for `hire-runtimes`, `my-capabilities`, `sandbox`, `pack-team` and `hire-*`.

## Acceptance criteria → design

| AC | How it is met |
|---|---|
| Unsandboxed computer/runtime shows the same warning as Hire | `SandboxWarning` + `agentWarning(station.name, sandboxReasonOf(...))`, the same as in all the hire dialogs; test (a), (d) |
| Cannot hire until confirmed; the button is disabled before | `ready` includes `!unsandboxed \|\| acked`; test (a) |
| Switching to another unsandboxed combination clears the confirmation | `ackKey` binding plus explicit `setAckedFor('')` on a workstation or runtime change; test (b) |
| Sandboxed: no warning, no confirmation | `unsandboxed` false → no block, no flag; test (c), and (d) with `codex` |
| Same shared check and component, no second copy | only `isRuntimeUnsandboxed`, `sandboxReasonOf`, `agentWarning`, `SandboxWarning` imported; no rule or text added |
| A test covers the gate | rewritten `HirePackDialog` block in `hire-runtimes.test.tsx` |

## Risks

- **The existing test asserts the bug.** The builder must change `hire-runtimes.test.tsx:321-352`. Do not keep the
  "no warning (today)" assertion. The planning note said "keep it", but it tests an unsandboxed runtime, not a sandboxed one.
- Default runtime assumption (`claude-code`): correct for every persona role and business seat today. If a persona role ever
  gets another default runtime, the server's 409 still stops the hire, and the error shows in the dialog.
- Stale workstation data: the server refusal comes back as a plain message (no `serverWantsAck`). See above. Follow-up idea
  (option B/C) only if it turns out to matter.
