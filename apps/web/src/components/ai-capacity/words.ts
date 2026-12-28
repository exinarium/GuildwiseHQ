/**
 * The words of the AI plan capacity. Drawn words carry their board; the others are built from drawn words and wait for
 * the owner's confirmation.
 */

/** fr-14. */
export const roomFor = (n: number) => `Room for about ${n} agents at once`;
/** fr-14. */
export const BASED_ON_PLAN =
  'Based on your plan’s limits. When the plan runs out for the day, agents wait and you get a note; nothing is charged.';
/** s-05 / np-02. */
export const agentsAtOnce = (n: number) => `${n} agents at once`;
/** s-05. */
export const RUN_OUT_TITLE = 'When the plan runs out';
/** s-05. */
export const RUN_OUT_WAIT = 'Wait until it resets';
/** s-05. */
export const RUN_OUT_WAIT_TEXT = 'Agents pause, you get one note. Nothing is charged.';
/** fr-12. */
export const PLAN_RULES_LEAD =
  'Each AI company has its own rules about using a personal plan for automated work.';

// Undrawn (pending owner confirmation).
export const pickTitle = (provider: string) => `Which ${provider} plan is this?`;
export const pickText = (who: string) =>
  `Guildwise could not read the plan of ${who}. Choose it so the number is right.`;
export const SAVE = 'Save';
export const CHOOSE_YOUR_PLAN = 'Choose your plan';
export const LOAD_FAILED = 'The AI plan could not be loaded.';
export const TRY_AGAIN = 'Try again';
export const PLANS_TITLE = 'What each plan allows';
export const PLAN_COL = 'Plan';
export const AGENTS_COL = 'Agents at once';
/** The rules line under each provider on "What each plan allows". */
export const PLAN_RULES_PLACEHOLDER = (provider: string) =>
  `Read the terms of ${provider} before agents use a personal plan. They decide what is allowed, and they can change.`;
export const OPERATOR_TITLE = 'AI plans';
export const OPERATOR_LEAD =
  'How many agents each plan runs at once. Users see these numbers on the AI screen, the Team page and the project plan.';
export const RESET = 'Reset to default';
export const WHOLE_NUMBER = 'Enter a whole number from 1 to 50.';
export const DEFAULT_COL = 'Default';
export const PROVIDER_COL = 'Provider';
/** Change: pick another plan for an account whose plan was chosen or read. */
export const CHANGE = 'Change';
export const changePlanLabel = (who: string) => `Change the plan of ${who}`;
export const CANCEL = 'Cancel';
export const changeText = (who: string) =>
  `Choose the plan of ${who}. The number follows the plan you choose.`;
/** The number is an estimate; the computer's "Shifts at once" setting is the limit. */
export const ESTIMATE_NOT_LIMIT = 'This number is an estimate from your plan, not a limit.';
export const SHIFT_LIMIT_LINK = 'Set how many agents this computer runs at once';
