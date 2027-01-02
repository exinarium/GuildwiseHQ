import { describe, expect, it } from 'vitest';
import { ownerOnlyOfQuestion } from '../src/ceo/owner-only.ts';
import { RoutingReasonSchema, routingLine } from '../src/consultations/routing.ts';
import { ConsultReportSchema } from '../src/protocol/ipc.ts';
import { QUESTION_TOPICS } from '../src/questions/index.ts';

describe('ownerOnlyOfQuestion', () => {
  it.each([
    ['Can we raise the monthly budget for the test site?', 'spending'],
    ['Should I put the API key for the mail provider in the config?', 'secrets'],
    ['Who should get permission to merge into main?', 'members'],
    ['Is it fine to deploy to production tonight?', 'production_release'],
    ['May I drop the database of the old tenant?', 'deletion'],
    ["Should Ada's involvement level change?", 'own_rights'],
  ] as const)('%s → %s', (text, category) => {
    expect(ownerOnlyOfQuestion({ text })).toBe(category);
  });

  it('topic owner always makes it owner-only', () => {
    expect(ownerOnlyOfQuestion({ topic: 'owner', text: 'Which way do you want this?' })).toBe('members');
    expect(ownerOnlyOfQuestion({ topic: 'owner', text: 'Pay for the bigger plan?' })).toBe('spending');
    expect(QUESTION_TOPICS).toContain('owner');
  });

  it('options count too', () => {
    expect(ownerOnlyOfQuestion({ text: 'How do we go on?', options: ['wait', 'upgrade our plan'] })).toBe(
      'spending',
    );
  });

  it.each([
    'Which function parses the payload of the webhook?',
    'Should the retry loop spend at most three attempts?',
    'Who goes first, GWP-12 or GWP-14? Both change apps/server/src/db/sql.ts',
    'How does the token bucket in the rate limiter refill?',
  ])('ordinary code question is not owner-only: %s', (text) => {
    expect(ownerOnlyOfQuestion({ topic: 'code', text })).toBeNull();
  });
});

describe('ownerOnlyOfQuestion: product rules and real acts', () => {
  it.each([
    'Should invoices round totals?',
    'How should the checkout show VAT?',
    "Should the invoice PDF show the customer's VAT number?",
    'Should customers pay the invoice by card or bank transfer?',
    'Which payment methods should the checkout offer?',
    'Should payments be shown in the currency of the customer?',
    'Can the checkout let buyers pay for shipping separately?',
    'Should the invoice list filter by due date?',
    'Should the app let users delete a record from the list?',
    'Should users be able to delete their project from the settings page?',
    'Should the delete dialog warn that it cannot be undone?',
    'Should the member list be sorted by name?',
    'Should the permissions page show inherited roles?',
    'Does the permissions check in authz.ts run before the cache lookup?',
    'Should the signup form mask the password field?',
    'Should the settings form show the webhook secret only once?',
    'Should the log formatter redact secrets before it writes the line?',
    'Should users be able to reset their password by email?',
    'How should the release notes page look?',
    'Should we change the plan for the migration?',
    'Should I spend 5 minutes on the flaky test or skip it?',
    'Should I release the lock before the retry?',
    'Can customers reset their password on the login page?',
    'Should the invoice page show the due date?',
    'Should customers be able to pay the invoice from the invoice page?',
    'Should users be allowed to change their password on the profile screen?',
  ])('product rule goes to a colleague: %s', (text) => {
    expect(ownerOnlyOfQuestion({ text })).toBeNull();
  });

  it.each([
    ['Can we pay the hosting invoice from last month?', 'spending'],
    ['Should I buy a domain for the staging site?', 'spending'],
    ['May I order two more seats for the team?', 'spending'],
    ['Should we subscribe to the Pro plan of the mail provider?', 'spending'],
    ['Should I upgrade our plan to Pro?', 'spending'],
    ['Should we switch to the business plan?', 'spending'],
    ['Can I send the invoice to Acme today?', 'spending'],
    ['Should I approve the payment to the design agency?', 'spending'],
    ['Is it ok to spend 200 euros on the load test?', 'spending'],
    ['Can I share the production API key with the contractor?', 'secrets'],
    ['Should I rotate the access token of the mail provider?', 'secrets'],
    ['Can I rotate the API key shown on the settings page?', 'secrets'],
    ['May I delete the repository of the old prototype?', 'deletion'],
    ['Should I wipe the data of the old tenant?', 'deletion'],
    ['Can we tell the customers that we will delete the repository?', 'deletion'],
    ['Can we go live on Monday?', 'production_release'],
    ['Should our site go live on Monday?', 'production_release'],
    ['Can the shop go live tomorrow?', 'production_release'],
    ['Should the service drop the database on startup?', 'deletion'],
    ['Can our app pay for the extra API credits?', 'spending'],
    ['Should I publish the release now?', 'production_release'],
    ['Should I add Mia to the organisation?', 'members'],
    ['Should we remove Ivan from the team?', 'members'],
    ['Should I give Ivan admin rights on the repository?', 'members'],
    ['Is there budget for more test servers?', 'spending'],
    ['What is the password for the staging site?', 'secrets'],
    ['If customers are ready, can the shop go live tomorrow?', 'production_release'],
    ['Who has the credentials for the build system?', 'secrets'],
    ['Is there budget for the health check service?', 'spending'],
    ['When customers are ready, can we delete the old repository?', 'deletion'],
  ] as const)('real act goes to the owner: %s → %s', (text, category) => {
    expect(ownerOnlyOfQuestion({ text })).toBe(category);
  });

  it.each([
    ['What should we do about the hosting invoice?', 'spending'],
    ['Is the payment to the design agency fine?', 'spending'],
    ['Which of the two payment providers should this use?', 'spending'],
    ['Should we keep the old API key?', 'secrets'],
    ['Who handles the permissions of the new contractor?', 'members'],
  ] as const)('ambiguous stays with the owner: %s → %s', (text, category) => {
    expect(ownerOnlyOfQuestion({ text })).toBe(category);
  });
});

describe('routing reason and consult report', () => {
  it('parses a reason and renders one line with the skipped holders', () => {
    const r = RoutingReasonSchema.parse({
      code: 'subject_builder',
      text: 'Ivan built GWP-12 (branch guildwise/gwp-12-x), which the question is about',
      subjectRef: 'GWP-12',
      skipped: [{ agentId: '00000000-0000-4000-8000-000000000001', name: 'Mia', why: 'offline' }],
    });
    expect(routingLine('Ivan', r)).toBe(
      'Asked Ivan: Ivan built GWP-12 (branch guildwise/gwp-12-x), which the question is about (skipped: Mia, offline)',
    );
  });

  it('the consult report takes agree and an order', () => {
    expect(ConsultReportSchema.parse({ kind: 'consult', op: 'agree', text: 'yes' }).op).toBe('agree');
    expect(
      ConsultReportSchema.parse({
        kind: 'consult',
        op: 'decision',
        text: 'mine first',
        order: { first: 'GWP-1', after: 'GWP-2' },
      }).order,
    ).toEqual({ first: 'GWP-1', after: 'GWP-2' });
  });
});
