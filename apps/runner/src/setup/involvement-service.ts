import { ChooseFirstInvolvementRequestSchema, devopsOfferApplies } from '@aom/shared';
import { z } from 'zod';
import { laterDevopsOffer } from './first-choice.ts';
import { involvementStateOf, saveInvolvementAnswer } from './involvement-choice.ts';
import { readAllOffers } from './offers.ts';
import type { DevopsOfferService } from './safety-service.ts';

export interface InvolvementServiceDeps {
  pairingDirs: () => string[];
  policyDir: () => string;
  /** Sends a waiting record now instead of on the next minute (best effort). */
  nudge?: () => void;
  log?: (line: string) => void;
  /** The row-2 offer on this computer (GW2-07 8.1); absent: the involvement step never offers it. */
  devopsOffer?: DevopsOfferService;
}

// `devopsRequests` is the runner's own field (never in the shared request schema: the server must never see it)
const BodySchema = ChooseFirstInvolvementRequestSchema.extend({
  orgId: z.uuid(),
  devopsRequests: z.enum(['auto', 'ask']).optional(),
});

// the row-2 answer on a later computer: only this computer's own field, nothing about the organization
const DevopsOfferBodySchema = z.object({ devopsRequests: z.enum(['auto', 'ask']) }).strict();

/**
 * What the app API needs for the involvement line: read the state, write the first answer, and answer the row-2 offer
 * on a later computer (one that joins organizations that already chose).
 */
export function involvementService(d: InvolvementServiceDeps) {
  return {
    involvement: () => {
      const st = involvementStateOf(d.pairingDirs(), d.policyDir());
      // a later computer: only 'offer', never 'strict' (the 'set' line stays on screen for good)
      const later =
        st.state === 'set' &&
        laterDevopsOffer(readAllOffers(d.pairingDirs()).orgs) !== null &&
        d.devopsOffer?.state() === 'offer'
          ? 'offer'
          : null;
      const offer = st.state === 'ask' ? (d.devopsOffer?.state() ?? null) : later;
      if (!offer || !d.devopsOffer) return st;
      return {
        ...st,
        devopsOffer: offer,
        ...(offer === 'offer' ? { rows: d.devopsOffer.rows().slice(0, 12) } : {}),
      };
    },
    involvementChoose: (body: unknown): { status: number; body: unknown } => {
      const parsed = BodySchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { reason: 'bad_request' } };
      if (parsed.data.kinds?.release_production === 'ada')
        return { status: 400, body: { reason: 'release_production_owner_only' } };
      const { devopsRequests, ...answer } = parsed.data;
      if (devopsRequests === 'auto' && !devopsOfferApplies(answer.level, answer.kinds))
        return { status: 400, body: { reason: 'devops_offer_not_for_level' } };
      try {
        // the pairing whose stored offer asks for this organization
        const rec = saveInvolvementAnswer(d.pairingDirs(), d.policyDir(), answer);
        if (!rec) return { status: 409, body: { reason: 'closed' } };
        d.log?.(`audit involvement.choice ${JSON.stringify({ orgId: rec.orgId, level: rec.level })}`);
        d.nudge?.();
        // the one row-2 answer; an absent field closes the window as a decline (today's behaviour)
        let offer: 'auto' | 'ask' | 'closed' | undefined;
        if (d.devopsOffer?.state() === 'offer') {
          const r = d.devopsOffer.answer(devopsRequests === 'auto');
          offer = r.ok ? r.devopsRequests : 'closed';
          d.log?.(`audit involvement.devops_offer ${JSON.stringify({ orgId: rec.orgId, result: offer })}`);
        } else if (devopsRequests === 'auto') offer = 'closed';
        return {
          status: 202,
          body: { state: 'saving', level: rec.level, ...(offer ? { devopsOffer: offer } : {}) },
        };
      } catch (err) {
        return {
          status: 500,
          body: { reason: 'write_failed', detail: err instanceof Error ? err.message.slice(0, 200) : '' },
        };
      }
    },
    devopsOfferChoose: (body: unknown): { status: number; body: unknown } => {
      const parsed = DevopsOfferBodySchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { reason: 'bad_request' } };
      const { devopsRequests } = parsed.data;
      // the first computer answers through involvement/choose, never here
      const st = involvementStateOf(d.pairingDirs(), d.policyDir());
      if (st.state !== 'set') return { status: 409, body: { reason: 'closed' } };
      const later = laterDevopsOffer(readAllOffers(d.pairingDirs()).orgs);
      if (!later && devopsRequests === 'auto')
        return { status: 400, body: { reason: 'devops_offer_not_for_level' } };
      if (d.devopsOffer?.state() !== 'offer') return { status: 200, body: { devopsOffer: 'closed' } };
      const r = d.devopsOffer.answer(devopsRequests === 'auto');
      if (!r.ok && r.reason === 'write_failed')
        return { status: 500, body: { reason: 'write_failed', detail: r.detail ?? '' } };
      const result = r.ok ? r.devopsRequests : 'closed';
      d.log?.(
        `audit involvement.devops_offer ${JSON.stringify({ orgId: later?.orgId ?? st.orgId, result, later: true })}`,
      );
      return { status: 200, body: { devopsOffer: result } };
    },
  };
}
