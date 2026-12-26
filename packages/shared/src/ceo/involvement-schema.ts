import { z } from 'zod';
import { INVOLVEMENT_KIND_WORDS } from './involvement-words.ts';

/**
 * How involved the owner wants to be (GW2-07 section 1, 2 and 7.1). Kept apart from `policy.ts` so the policy schema can
 * hold the optional block without an import cycle; the overlay that applies it is in `involvement.ts`.
 */

export const INVOLVEMENT_LEVELS = ['hands_off', 'check_ins', 'hands_on'] as const;
export const InvolvementLevel = z.enum(INVOLVEMENT_LEVELS);
export type InvolvementLevel = z.infer<typeof InvolvementLevel>;

export const INVOLVEMENT_LABEL: Record<InvolvementLevel, string> = {
  hands_off: 'Hands-off',
  check_ins: 'Check-ins',
  hands_on: 'Hands-on',
};

/** The kinds of decision a switch governs (GW2-07 section 2; `sensitive_code` is open question 3, answered yes). */
export const INVOLVEMENT_KINDS = [
  'design_approval',
  'finish_without',
  'budget_extension',
  'environment_problem',
  'card_cancel',
  'hiring',
  'devops_outside',
  'recipe_approval',
  'release_test',
  'release_production',
  'sensitive_code',
] as const;
export const InvolvementKind = z.enum(INVOLVEMENT_KINDS);
export type InvolvementKind = z.infer<typeof InvolvementKind>;

/** The screen words of each kind (GW2-07 section 2), so the server's messages and the Settings screen agree. */
export const INVOLVEMENT_KIND_LABEL: Record<InvolvementKind, string> = Object.fromEntries(
  INVOLVEMENT_KINDS.map((k) => [k, INVOLVEMENT_KIND_WORDS[k].label]),
) as Record<InvolvementKind, string>;

export const SwitchValue = z.enum(['ada', 'owner']);
export type SwitchValue = z.infer<typeof SwitchValue>;

type Switches = Record<InvolvementKind, SwitchValue>;

const allOwner = (): Switches => Object.fromEntries(INVOLVEMENT_KINDS.map((k) => [k, 'owner'])) as Switches;

/** The switches each level sets (GW2-07 section 6). Release to production is the owner's at every level. */
export const INVOLVEMENT_PRESETS: Record<InvolvementLevel, Readonly<Switches>> = {
  hands_off: {
    design_approval: 'ada',
    finish_without: 'ada',
    budget_extension: 'ada',
    environment_problem: 'ada',
    card_cancel: 'ada',
    hiring: 'ada',
    devops_outside: 'ada',
    recipe_approval: 'ada',
    release_test: 'ada',
    release_production: 'owner',
    sensitive_code: 'ada',
  },
  check_ins: {
    design_approval: 'owner',
    finish_without: 'ada',
    budget_extension: 'ada',
    environment_problem: 'ada',
    card_cancel: 'ada',
    hiring: 'owner',
    devops_outside: 'ada',
    recipe_approval: 'ada',
    release_test: 'ada',
    release_production: 'owner',
    sensitive_code: 'owner',
  },
  hands_on: allOwner(),
};

/** "Go with your recommendations" (GW2-07 open question 5): on at Hands-off only. */
export const GO_WITH_RECOMMENDATIONS_PRESET: Record<InvolvementLevel, boolean> = {
  hands_off: true,
  check_ins: false,
  hands_on: false,
};

/** Fill the kinds a stored block misses from the preset of its level, so a block written before a kind existed still reads. */
const fillKinds = (v: unknown): unknown => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const o = v as { level?: unknown; kinds?: unknown };
  const lvl = InvolvementLevel.safeParse(o.level);
  if (!lvl.success) return v;
  const given = o.kinds && typeof o.kinds === 'object' ? (o.kinds as Record<string, unknown>) : {};
  return { ...o, kinds: { ...INVOLVEMENT_PRESETS[lvl.data], ...given } };
};

export const InvolvementSchema = z.preprocess(
  fillKinds,
  z
    .object({
      level: InvolvementLevel,
      kinds: z.record(InvolvementKind, SwitchValue),
      /** The kinds the owner set by hand, apart from the level (GW2-07 7.2 keeps stricter ones on a level change). */
      handSet: z.array(InvolvementKind).default([]),
      goWithRecommendations: z.boolean().default(false),
      /** False only in the policy a new organization is created with: nobody has answered "How involved do you want to be?" yet. */
      chosen: z.boolean().default(true),
      /** The owner set "Go with your recommendations" by hand, so a level change keeps it (GW2-07 7.2). */
      goWithRecommendationsSet: z.boolean().optional(),
    })
    .superRefine((v, ctx) => {
      if (v.kinds.release_production === 'ada')
        ctx.addIssue({
          code: 'custom',
          path: ['kinds', 'release_production'],
          message:
            'Release to production is handed to Ada only by delegating the release and production deploy keys of the CEO policy',
        });
    }),
) as z.ZodType<Involvement>;

export interface Involvement {
  level: InvolvementLevel;
  kinds: Switches;
  handSet: InvolvementKind[];
  goWithRecommendations: boolean;
  chosen: boolean;
  goWithRecommendationsSet?: boolean;
}

export const involvementPreset = (
  level: InvolvementLevel,
  goWithRecommendations: boolean = GO_WITH_RECOMMENDATIONS_PRESET[level],
): Involvement => ({
  level,
  kinds: { ...INVOLVEMENT_PRESETS[level] },
  handSet: [],
  goWithRecommendations,
  chosen: true,
});

/** A new organization starts at Check-ins (GW2-07 1.1). An absent block (an existing organization) reads as Hands-on. */
export const NEW_ORG_INVOLVEMENT: Involvement = involvementPreset('check_ins');
