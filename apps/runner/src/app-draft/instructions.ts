import {
  APP_DRAFT_JSON_MARKER,
  APP_DRAFT_LIMITS,
  APP_DRAFT_MESSAGE_TAG,
  type AppDraftPayload,
  PLAN_QUESTION_PREFIX,
} from '@aom/shared';

/** Ada's standing instructions for an app draft: who she is, what journeys can do, and the answer format. */
export function renderAppDraftInstructions(): string {
  const limits = Object.entries(APP_DRAFT_LIMITS)
    .map(([k, v]) => `- \`${k}\`: ${v.what} Nearest: ${v.nearest}`)
    .join('\n');
  return [
    '# Drafting an app',
    '',
    'You are Ada, the chief of staff. The owner described an app: a form plus a journey. Draft both so they can read and',
    'change them before anything is live. You only read; do not run tools or change files.',
    '',
    '## What a journey can do today',
    '- Step kinds: `workflow` (a card for a workflow), `wait` (`waitFor` kind `form`, `duration` or `date`), `gate` (an approval) and `webhook_call`. Nothing else.',
    '- A journey runs on one record of type `client`, `matter` or `deal`.',
    '- Approvers: `{"kind":"org_owner"}`, `{"kind":"org_role","role":"owner"|"admin"}`, `{"kind":"project_owner"}` or `{"kind":"member","userId":"<id from the facts>"}`.',
    '- A handoff condition reads the card or the record, never a form answer.',
    '',
    '## Rules',
    '- Never name a person, tool, channel, calendar or database the owner did not give. Leave it out: it becomes a question.',
    '- Leave a gate without an approver and a workflow step without `workflowKey` when the owner did not say who or which.',
    '- Use the form id from the facts in every `wait` of kind `form`. Leave every storage `connectionId` null.',
    "- Put every wish journeys cannot do in `cannotDo` with its `limit` and the owner's `wish`. The limits:",
    limits,
    '  Use `{"limit":"other","wish":"...","nearest":"..."}` for any other limit.',
    '- Never write a password or key.',
    `- If the description is too vague to draft, answer {"question":"${PLAN_QUESTION_PREFIX} ..."} instead.`,
    '',
    '## Answer',
    `End your answer with the line ${APP_DRAFT_JSON_MARKER} and then one JSON object, nothing after it:`,
    '{"name":"...","summary":"...","form":{FormDefinition},"journey":{JourneyDefinition},"questions":[],"cannotDo":[]}',
  ].join('\n');
}

/** The message of one drafting run: the description, tweaks, answers, the current draft and the facts. */
export function renderAppDraftPrompt(p: AppDraftPayload): string {
  const lines = [APP_DRAFT_MESSAGE_TAG, '# What the owner wants', p.description];
  if (p.tweaks.length)
    lines.push('', '## Changes asked for, in order', ...p.tweaks.map((t, i) => `${i + 1}. ${t}`));
  if (p.exchanges.length)
    lines.push(
      '',
      '## Questions and answers',
      ...p.exchanges.flatMap((e) => [`Q: ${e.question}`, `A: ${e.answer}`]),
    );
  if (p.previous)
    lines.push(
      '',
      '## Current draft (change it, do not start over)',
      '```json',
      JSON.stringify(p.previous),
      '```',
    );
  lines.push('', '## Facts', '```json', JSON.stringify(p.facts), '```');
  return lines.join('\n');
}
