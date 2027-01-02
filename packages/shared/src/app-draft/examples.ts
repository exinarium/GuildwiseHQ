export const LEAVE_REQUEST_EXAMPLE =
  'Staff ask for leave in a form. Their manager approves. If it is longer than 5 days, HR must also approve. Then update the team calendar and tell the team.';

export const APP_DRAFT_EXAMPLES = [
  {
    id: 'quote',
    label: 'Quote a freelance job',
    text: 'A client asks for a quote in a form with the job, the deadline and the budget. I review it and approve or turn it down.',
  },
  {
    id: 'onboard',
    label: 'Onboard a client',
    text: 'A new client fills in an intake form with their company details. An admin checks it and approves. Two days later we send a short check-in form.',
  },
  {
    id: 'triage',
    label: 'Triage support tickets',
    text: 'Customers report a problem in a form with how urgent it is. Someone on the team approves the fix, then our support workflow handles it.',
  },
] as const;
