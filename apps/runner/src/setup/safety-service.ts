import { maintenanceOnFor } from '../policy/maintenance.ts';
import type { Policy } from '../policy/schema.ts';
import type { PolicyStore } from '../policy/store.ts';
import { LocalPasskeyStore } from '../window/local-passkeys.ts';
import {
  answerDevopsOffer,
  chooseFirst,
  type DevopsOfferResult,
  devopsOfferOpen,
  type FirstChoiceDeps,
  firstChoiceOpen,
  presetOf,
} from './first-choice.ts';
import { readAllOffers } from './offers.ts';
import { hasOffers, type SafetyInputs } from './safety-apply.ts';
import { presetPreview, type SafetyRow, safetyRows } from './safety-rows.ts';

/** One organization's maintenance permission as the app shows it: read only, switched only in Settings. */
export interface MaintenanceView {
  orgId: string;
  orgName: string;
  on: boolean;
  /** The name the organization gave its CEO (absent: none, shown as Ada). */
  ceoName?: string;
}

/** The maintenance permission per offered organization (at most 50), from the policy as it is now. */
export function maintenanceView(policy: Policy, inp: Pick<SafetyInputs, 'pairingDirs'>): MaintenanceView[] {
  return readAllOffers([...inp.pairingDirs])
    .orgs.slice(0, 50)
    .map((o) => ({
      orgId: o.orgId,
      orgName: o.orgName,
      on: maintenanceOnFor(policy, o.orgId),
      ...(o.ceoName ? { ceoName: o.ceoName } : {}),
    }));
}

export interface SafetyServiceDeps {
  /** The runner's data root (where app-link.json and the ticket live). */
  root: string;
  store: PolicyStore;
  inputs: () => SafetyInputs;
  log?: (line: string) => void;
  /** The uid the first-choice tickets must belong to: root, always, outside tests. */
  ticketOwner?: number;
}

/** What the involvement step needs of the row-2 offer (GW2-07 8.1): its state, the 12 rows, and the one answer. */
export interface DevopsOfferService {
  /** 'offer' while the one row-2 answer is open, 'strict' when this computer is Strict, null otherwise. */
  state(): 'offer' | 'strict' | null;
  rows(): SafetyRow[];
  answer(accept: boolean): DevopsOfferResult;
}

const firstDeps = (d: SafetyServiceDeps): FirstChoiceDeps => ({
  root: d.root,
  store: d.store,
  inputs: d.inputs,
  localPasskeys: () => new LocalPasskeyStore(d.store.dir).list().length,
  audit: (event, detail) => d.log?.(`audit ${event} ${JSON.stringify(detail)}`),
  ...(d.ticketOwner === undefined ? {} : { ticketOwner: d.ticketOwner }),
});

export function devopsOfferService(d: SafetyServiceDeps): DevopsOfferService {
  return {
    state: () => {
      const deps = firstDeps(d);
      const policy = d.store.get();
      if (firstChoiceOpen(deps, policy)) return null;
      if (devopsOfferOpen(deps, policy)) return 'offer';
      return presetOf(policy) === 'strict' ? 'strict' : null;
    },
    rows: () => safetyRows(d.store.get(), d.inputs()),
    answer: (accept) => answerDevopsOffer(firstDeps(d), accept),
  };
}

/** The two things the app API needs: the safety view (read only) and the first choice. */
export function safetyService(d: SafetyServiceDeps) {
  const first = (): FirstChoiceDeps => firstDeps(d);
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
        // read only, top level (never a 13th row: older apps read at most twelve and drop unknown fields)
        maintenance: maintenanceView(policy, inp),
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
