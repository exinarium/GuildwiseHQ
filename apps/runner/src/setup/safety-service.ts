import type { PolicyStore } from '../policy/store.ts';
import { LocalPasskeyStore } from '../window/local-passkeys.ts';
import { chooseFirst, type FirstChoiceDeps, firstChoiceOpen, presetOf } from './first-choice.ts';
import { hasOffers, type SafetyInputs } from './safety-apply.ts';
import { presetPreview, safetyRows } from './safety-rows.ts';

export interface SafetyServiceDeps {
  /** The runner's data root (where app-link.json and the ticket live). */
  root: string;
  store: PolicyStore;
  inputs: () => SafetyInputs;
  log?: (line: string) => void;
}

/** The two things the app API needs: the safety view (read only) and the first choice. */
export function safetyService(d: SafetyServiceDeps) {
  const first = (): FirstChoiceDeps => ({
    root: d.root,
    store: d.store,
    inputs: d.inputs,
    localPasskeys: () => new LocalPasskeyStore(d.store.dir).list().length,
    audit: (event, detail) => d.log?.(`audit ${event} ${JSON.stringify(detail)}`),
  });
  return {
    safety: () => {
      const policy = d.store.get();
      const inp = d.inputs();
      const deps = first();
      const choiceOpen = firstChoiceOpen(deps, policy);
      const paired = hasOffers(inp);
      return {
        choiceOpen,
        paired,
        preset: presetOf(policy),
        rows: safetyRows(policy, inp),
        // what a click on each preset would set (the same code that writes it); only while the choice is open
        ...(choiceOpen && paired ? { preview: presetPreview(policy, inp) } : {}),
        canChange: deps.localPasskeys() > 0 ? 'passkey' : 'terminal',
      };
    },
    safetyChoose: (body: unknown) => {
      try {
        const r = chooseFirst(first(), body);
        if (r.ok)
          return { status: 200, body: { preset: r.preset, rows: safetyRows(d.store.get(), d.inputs()) } };
        return { status: r.status, body: { reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) } };
      } catch (err) {
        return {
          status: 500,
          body: { reason: 'write_failed', detail: err instanceof Error ? err.message.slice(0, 200) : '' },
        };
      }
    },
  };
}
