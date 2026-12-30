import {
  APP_DRAFT_EXAMPLES,
  APP_DRAFT_JSON_MARKER,
  APP_DRAFT_LIMITS,
  APP_DRAFT_MESSAGE_TAG,
  type AppDraftPayload,
  AppDraftSchema,
  PLAN_QUESTION_PREFIX,
  sampleAppDraft,
} from '@aom/shared';
import { z } from 'zod';

/** The JSON Schema of the answer, generated from the one draft schema so the prompt can never drift from the checker. */
export function appDraftJsonSchema(): string {
  return JSON.stringify(z.toJSONSchema(AppDraftSchema, { io: 'input', unrepresentable: 'any' }));
}

/** One complete, valid draft shown to Ada as the shape to follow (the client onboarding example). */
export function appDraftExample(): string {
  const onboard = APP_DRAFT_EXAMPLES.find((e) => e.id === 'onboard');
  const draft = sampleAppDraft(onboard?.text ?? '', {
    workstationId: '00000000-0000-4000-8000-000000000001',
    computerName: 'example',
    formId: '00000000-0000-4000-8000-000000000002',
    project: { id: '00000000-0000-4000-8000-000000000003', name: 'example' },
    members: [],
    workflows: [],
  });
  return JSON.stringify(draft);
}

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
    '- A wait of kind `form` always has a `duration` (for example 7 days) and an `onTimeout` (for example a reminder).',
    '- One app has one form. A second, different form is not possible: put it in `cannotDo` with limit `other` and use the one form again.',
    '- A wait for a date (`waitFor` kind `date`) reads a date field of the record, never a date in the form answers. A wish like "a day before the date in the form" goes in `cannotDo` with limit `other`; do not draw it as a wait.',
    '- Choose the record type (`client`, `matter` or `deal`) yourself from the description. Never ask the owner about it.',
    '- Never write a password or key. A `webhook_call` has no `headers`, `credentialHeaders` or `signWith`: the owner adds them in the journey designer.',
    `- If the description is too vague to draft, answer {"question":"${PLAN_QUESTION_PREFIX} ..."} instead.`,
    '',
    '- Every step id is short and lowercase (`s1`, `s2`). `firstStepId` is the first step. Every step has a handoff out of it',
    '  for each outcome it can end with (`done` for wait, workflow and web hook steps; `approved` and `rejected` for gates).',
    '  A handoff `to` is a step id or `end`. Do not leave a step without a way out and do not draw a loop.',
    '- Every form field has a unique lowercase `id` with letters, digits and underscores, a `label` and `required`.',
    '- Return plain JSON: double quotes, no comments, no trailing commas, no code fence around the object.',
    '',
    '## Answer',
    `End your answer with the line ${APP_DRAFT_JSON_MARKER} and then one JSON object, nothing after it.`,
    'The object must be valid against this JSON Schema (`form` is the form definition, `journey` the journey definition):',
    '```json',
    appDraftJsonSchema(),
    '```',
    '',
    'One complete valid answer, to show the shape (the form id is the one from the facts):',
    '```json',
    appDraftExample(),
    '```',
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
