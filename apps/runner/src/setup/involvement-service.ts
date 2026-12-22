import { ChooseFirstInvolvementRequestSchema } from '@aom/shared';
import { z } from 'zod';
import { involvementStateOf, saveInvolvementAnswer } from './involvement-choice.ts';

export interface InvolvementServiceDeps {
  pairingDirs: () => string[];
  policyDir: () => string;
  /** Sends a waiting record now instead of on the next minute (best effort). */
  nudge?: () => void;
  log?: (line: string) => void;
}

const BodySchema = ChooseFirstInvolvementRequestSchema.extend({ orgId: z.uuid() });

/** What the app API needs for the involvement line: read the state, and write the first answer. */
export function involvementService(d: InvolvementServiceDeps) {
  return {
    involvement: () => involvementStateOf(d.pairingDirs(), d.policyDir()),
    involvementChoose: (body: unknown): { status: number; body: unknown } => {
      const parsed = BodySchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { reason: 'bad_request' } };
      if (parsed.data.kinds?.release_production === 'ada')
        return { status: 400, body: { reason: 'release_production_owner_only' } };
      try {
        // the pairing whose stored offer asks for this organization
        const rec = saveInvolvementAnswer(d.pairingDirs(), d.policyDir(), parsed.data);
        if (!rec) return { status: 409, body: { reason: 'closed' } };
        d.log?.(`audit involvement.choice ${JSON.stringify({ orgId: rec.orgId, level: rec.level })}`);
        d.nudge?.();
        return { status: 202, body: { state: 'saving', level: rec.level } };
      } catch (err) {
        return {
          status: 500,
          body: { reason: 'write_failed', detail: err instanceof Error ? err.message.slice(0, 200) : '' },
        };
      }
    },
  };
}
