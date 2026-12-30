/**
 * Scripted drafts for the four examples. They stand in for Ada's answer on a scripted (mock) runtime and in tests. They
 * go through the same checker as a real answer.
 */
import { FORM_SCHEMA_VERSION, type FormDefinition, type FormField } from '../forms/schema.ts';
import type { JourneyDefinition } from '../journeys/schema.ts';
import { APP_DRAFT_EXAMPLES, LEAVE_REQUEST_EXAMPLE } from './examples.ts';
import type { AppDraftFacts } from './run.ts';
import type { AppDraft } from './schema.ts';

const NO_DEST = { connectionId: null, folder: 'Forms/{form}', name: '{date}-{submission}' };

function form(title: string, fields: FormField[]): FormDefinition {
  return {
    schemaVersion: FORM_SCHEMA_VERSION,
    settings: {
      title,
      description: '',
      logo: null,
      answersDestination: NO_DEST,
      confirmationText: 'Thank you. We have received your answers.',
    },
    fields,
  };
}
const text = (id: string, label: string, required = true): FormField => ({
  type: 'short_text',
  id,
  label,
  required,
});
const longText = (id: string, label: string, required = true): FormField => ({
  type: 'long_text',
  id,
  label,
  required,
});

const REMIND = { action: 'remind', maxReminders: 3, afterLast: 'escalate' } as const;
const formWait = (id: string, label: string, formId: string) =>
  ({
    kind: 'wait',
    id,
    label,
    waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
    duration: { amount: 5, unit: 'days' },
    onTimeout: REMIND,
  }) as const;
const gate = (id: string, label: string, question: string) =>
  ({ kind: 'gate', id, label, question }) as const;
let hid = 0;
const hand = (from: string, on: string, to: string) =>
  ({ id: `h${++hid}`, from, on, to }) as JourneyDefinition['handoffs'][number];

/** The draft for a description: the leave example and the three chips are known; any other text gets the quote shape. */
export function sampleAppDraft(description: string, facts: AppDraftFacts): AppDraft {
  hid = 0;
  const f = facts.formId;
  const base = { cannotDo: [] as AppDraft['cannotDo'], questions: [] as AppDraft['questions'] };
  if (description.includes(LEAVE_REQUEST_EXAMPLE.slice(0, 40)) || /leave/i.test(description)) {
    return {
      ...base,
      name: 'Leave requests',
      summary: 'Staff ask for leave; the manager and HR approve.',
      form: form('Leave request', [
        {
          type: 'dropdown',
          id: 'leave_type',
          label: 'Type of leave',
          required: true,
          options: ['Annual', 'Sick', 'Family', 'Unpaid'],
        },
        { type: 'date', id: 'start_date', label: 'First day', required: true },
        { type: 'number', id: 'days', label: 'Number of days', required: true, min: 1 },
        longText('reason', 'Reason', false),
      ]),
      journey: {
        name: 'Leave requests',
        description: '',
        recordType: 'matter',
        firstStepId: 's1',
        steps: [
          formWait('s1', 'Leave request form', f),
          gate('s2', 'Manager approves', 'Does the manager approve this leave?'),
          gate('s3', 'HR approves', 'Does HR approve this leave?'),
        ],
        handoffs: [
          hand('s1', 'done', 's2'),
          hand('s2', 'approved', 's3'),
          hand('s2', 'rejected', 'end'),
          hand('s3', 'approved', 'end'),
          hand('s3', 'rejected', 'end'),
        ],
      },
      cannotDo: [
        { limit: 'form_answer_condition', wish: 'HR approves only when the leave is over 5 days' },
        { limit: 'manager_of_person', wish: 'The manager of the person approves' },
        { limit: 'calendar', wish: 'Update the team calendar' },
        { limit: 'messaging', wish: 'Tell the team' },
      ],
    };
  }
  const ex = APP_DRAFT_EXAMPLES.find((e) => description.includes(e.text.slice(0, 30)));
  if (ex?.id === 'onboard')
    return {
      ...base,
      cannotDo: [
        {
          limit: 'other',
          wish: 'A separate check-in form',
          nearest: 'One app has one form: the check-in step asks for the same form again.',
        },
      ],
      name: 'Client onboarding',
      summary: 'A client fills in an intake form, an admin approves, a check-in form follows.',
      form: form('Client intake', [
        text('company', 'Company name'),
        text('contact', 'Contact person'),
        longText('about', 'About the company', false),
      ]),
      journey: {
        name: 'Client onboarding',
        description: '',
        recordType: 'client',
        firstStepId: 's1',
        steps: [
          formWait('s1', 'Intake form', f),
          {
            kind: 'gate',
            id: 's2',
            label: 'Admin checks',
            question: 'Is the intake complete?',
            approver: { kind: 'org_role', role: 'admin' },
          },
          { kind: 'wait', id: 's3', label: 'Two days later', duration: { amount: 2, unit: 'days' } },
          formWait('s4', 'Check-in form', f),
        ],
        handoffs: [
          hand('s1', 'done', 's2'),
          hand('s2', 'approved', 's3'),
          hand('s2', 'rejected', 'end'),
          hand('s3', 'done', 's4'),
          hand('s4', 'done', 'end'),
        ],
      },
    };
  if (ex?.id === 'triage')
    return {
      ...base,
      name: 'Support triage',
      summary: 'Customers report a problem; a teammate approves the fix; a workflow handles it.',
      form: form('Report a problem', [
        text('subject', 'What is wrong?'),
        {
          type: 'radio',
          id: 'urgency',
          label: 'How urgent is it?',
          required: true,
          options: ['Low', 'Normal', 'Urgent'],
        },
      ]),
      journey: {
        name: 'Support triage',
        description: '',
        recordType: 'client',
        firstStepId: 's1',
        steps: [
          formWait('s1', 'Problem report', f),
          gate('s2', 'Team approves the fix', 'Should we fix this?'),
          { kind: 'workflow', id: 's3', label: 'Handle the problem', workflowKey: null, fieldsIn: [] },
        ],
        handoffs: [
          hand('s1', 'done', 's2'),
          hand('s2', 'approved', 's3'),
          hand('s2', 'rejected', 'end'),
          hand('s3', 'done', 'end'),
        ],
      },
    };
  return {
    ...base,
    name: 'Quote requests',
    summary: 'A client asks for a quote; you approve or turn it down.',
    form: form('Quote request', [
      text('job', 'The job'),
      { type: 'date', id: 'deadline', label: 'Deadline', required: true },
      { type: 'number', id: 'budget', label: 'Budget', required: false, min: 0 },
    ]),
    journey: {
      name: 'Quote requests',
      description: '',
      recordType: 'deal',
      firstStepId: 's1',
      steps: [
        formWait('s1', 'Quote request form', f),
        {
          kind: 'gate',
          id: 's2',
          label: 'I review the quote',
          question: 'Do you take this job?',
          approver: { kind: 'project_owner' },
        },
      ],
      handoffs: [hand('s1', 'done', 's2'), hand('s2', 'approved', 'end'), hand('s2', 'rejected', 'end')],
    },
  };
}
