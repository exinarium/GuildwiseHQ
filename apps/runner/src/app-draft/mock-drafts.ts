import {
  APP_DRAFT_JSON_MARKER,
  type AppDraft,
  AppDraftFactsSchema,
  PLAN_QUESTION_PREFIX,
  sampleAppDraft,
} from '@aom/shared';

/**
 * Scripted answers of the mock runtime for an app draft (no model). Every answer goes through the same parsing and
 * checking as a real one. Hooks in the description: `[mock:bad-json]`, `[mock:bad-shape]`, `[mock:bad-form]`,
 * `[mock:bad-journey]`, `[mock:empty]`, `[mock:unknown-person]`, `[mock:secret]`, `[mock:vague]`, `[mock:bad-once]` (bad until the repair round); `[mock:slow]` makes the
 * mock wait (see `MockAdapter`).
 */
export const MOCK_APP_QUESTION = `${PLAN_QUESTION_PREFIX} what the app is for and who uses it.`;

const NOBODY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

export function mockAppDraftReply(message: string): string {
  const want = /# What the owner wants\n([\s\S]*?)\n(?:## |$)/.exec(message)?.[1]?.trim() ?? '';
  const factsRaw = /## Facts\n```json\n([\s\S]*?)\n```/.exec(message)?.[1];
  const facts = AppDraftFactsSchema.safeParse(factsRaw ? JSON.parse(factsRaw) : null);
  const say = (body: string) => `Here is my draft.\n${APP_DRAFT_JSON_MARKER}\n${body}`;
  if (want.includes('[mock:empty]')) return '';
  if (want.includes('[mock:bad-json]')) return say('this is not json');
  if (want.includes('[mock:bad-once]') && !message.includes('Your last answer was refused'))
    return say('this is not json');
  if (want.includes('[mock:bad-shape]')) return say('{"hello":"world"}');
  if (!facts.success) return say('{"hello":"no facts"}');
  if (want.includes('[mock:vague]') && !/Q: /.test(message))
    return say(JSON.stringify({ question: MOCK_APP_QUESTION }));
  const draft: AppDraft = sampleAppDraft(want.replace(/\[mock:[a-z-]+\]/g, '').trim(), facts.data);
  if (want.includes('[mock:bad-form]')) draft.form.fields.push({ ...draft.form.fields[0] } as never);
  if (want.includes('[mock:bad-journey]')) draft.journey.firstStepId = 'nowhere';
  if (want.includes('[mock:secret]'))
    draft.summary = 'The password: hunter2hunter2 and key sk-abcdefghijklmnopqrstuvwxyz123456';
  if (want.includes('[mock:unknown-person]')) {
    const g = draft.journey.steps.find((s) => s.kind === 'gate');
    if (g?.kind === 'gate') g.approver = { kind: 'member', userId: NOBODY };
  }
  // A Tweak or the previous draft: keep the name, so the version is "the same draft".
  return say(JSON.stringify(draft));
}
