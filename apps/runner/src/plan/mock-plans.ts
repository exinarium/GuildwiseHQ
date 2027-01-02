import { type AdaPlanAnswer, PLAN_JSON_MARKER } from '@aom/shared';

/**
 * Scripted answers of the mock runtime for a planning run (no model, no tokens). Every answer goes through the same
 * parsing and checking as a real one. Test hooks: `[mock:bad-plan]` answers JSON that is not a plan; `[mock:slow]`
 * makes the mock wait (see `MockAdapter`).
 */

type Proposal = Extract<AdaPlanAnswer, { kind: 'plan' }>;

const BOOKING: Proposal = {
  kind: 'plan',
  name: 'Salon bookings',
  key: 'BOOK',
  builtWith: {
    pick: {
      id: 'nextjs',
      reason: 'Pages, sign-in, payments and a database in one app: what a booking site needs.',
    },
    alternatives: [
      { id: 'django', reason: 'Choose it if you prefer Python and want the admin pages ready made.' },
      { id: 'rails', reason: 'Choose it if you know Ruby and want many parts ready made.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'product', reason: 'People will pay for it, so it needs a spec, a review and a tester.' },
  firstCards: [
    { title: 'Booking page', description: 'Customers pick a service, a stylist and a free time.' },
    { title: 'Opening hours and services', description: 'The salon sets its hours, services and prices.' },
    { title: 'Confirmation email', description: 'Send the customer an email with the booking.' },
    { title: 'Cancel or move a booking', description: 'A link in the email to cancel or move it.' },
  ],
};

const PHONE: Proposal = {
  kind: 'plan',
  name: 'Habit tracker app',
  key: 'HABIT',
  builtWith: {
    pick: { id: 'expo', reason: 'One app for iPhone and Android, written once.' },
    alternatives: [
      { id: 'vite-react', reason: 'Choose it if a web app in the phone browser is enough.' },
      { id: 'nextjs', reason: 'Choose it if you also want a website with accounts.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'product', reason: 'An app people use every day needs a tester on real screens.' },
  firstCards: [
    { title: 'First screen', description: 'The list of habits with a tick for today.' },
    { title: 'Add a habit', description: 'Name it and choose how often.' },
    { title: 'Reminders', description: 'A notification at the time the user picks.' },
  ],
};

const RESEARCH: Proposal = {
  kind: 'plan',
  name: 'Weekly research digest',
  key: 'DIGEST',
  builtWith: {
    pick: {
      id: 'no-code-research',
      reason: 'Research cards answer each question with sources; no code needed.',
    },
    alternatives: [
      { id: 'no-code-feed', reason: 'Choose it if you only want what is new, on a schedule.' },
      { id: 'astro', reason: 'Choose it if you want to publish the digest as a website.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'solo', reason: 'One writer and a reviewer are enough for a digest.' },
  firstCards: [
    { title: 'Choose the sources', description: 'The journals, sites and feeds to read each week.' },
    { title: 'First digest', description: 'Summarise this week’s papers in plain words.' },
  ],
};

const WEB_APP: Proposal = {
  kind: 'plan',
  name: 'Team web app',
  key: 'APP',
  builtWith: {
    pick: { id: 'nextjs', reason: 'Pages, sign-in and a database in one app.' },
    alternatives: [
      { id: 'vite-react', reason: 'Choose it if the app talks to an API you already have.' },
      { id: 'sveltekit', reason: 'Choose it if you want a smaller, faster app.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'product', reason: 'The default for an app people will use.' },
  firstCards: [
    { title: 'Sign in', description: 'Users sign in with their email.' },
    { title: 'First page', description: 'The main page after signing in.' },
  ],
};

function withPick(base: Proposal, over: Partial<Proposal>): Proposal {
  return { ...base, ...over };
}

const POINTS: Record<string, Proposal> = {
  website: withPick(BOOKING, {
    name: 'Company website',
    key: 'SITE',
    builtWith: {
      pick: { id: 'astro', reason: 'A fast site that is mostly pages and a contact form.' },
      alternatives: [
        { id: 'nextjs', reason: 'Choose it if the site needs sign-in or payments.' },
        { id: 'sveltekit', reason: 'Choose it for a small site with some logic.' },
      ],
    },
    crew: { preset: 'solo', reason: 'A small site needs one builder and a reviewer.' },
    firstCards: [{ title: 'Home page', description: 'What you do, and how to reach you.' }],
  }),
  online_shop: withPick(BOOKING, {
    name: 'Online shop',
    key: 'SHOP',
    firstCards: [{ title: 'Product list', description: 'Show the products with photos and prices.' }],
  }),
  phone_app: PHONE,
  web_app: WEB_APP,
  api: withPick(WEB_APP, {
    name: 'Backend API',
    key: 'API',
    builtWith: {
      pick: { id: 'fastapi', reason: 'A small, fast API in Python with its documentation built in.' },
      alternatives: [
        { id: 'go', reason: 'Choose it for a very fast service with few parts.' },
        { id: 'dotnet-webapi', reason: 'Choose it if your company uses .NET.' },
      ],
    },
    firstCards: [{ title: 'First endpoint', description: 'A health check and one real endpoint.' }],
  }),
  automation: withPick(WEB_APP, {
    name: 'Automation',
    key: 'AUTO',
    builtWith: {
      pick: { id: 'fastapi', reason: 'Python scripts with a small API to start them.' },
      alternatives: [
        { id: 'go', reason: 'Choose it for one small program that runs on a schedule.' },
        { id: 'no-code-office', reason: 'Choose it if the work is emails and documents.' },
      ],
    },
    crew: { preset: 'solo', reason: 'One builder and a reviewer are enough for scripts.' },
    firstCards: [{ title: 'First script', description: 'Do the first step of the work by itself.' }],
  }),
  research: RESEARCH,
  office_work: withPick(RESEARCH, {
    name: 'Office work',
    key: 'OFFICE',
    builtWith: {
      pick: { id: 'no-code-office', reason: 'Enquiries, documents and reminders, each approved by you.' },
      alternatives: [
        { id: 'no-code-research', reason: 'Choose it if the work is mostly finding answers.' },
        { id: 'no-code-feed', reason: 'Choose it for a regular summary of what is new.' },
      ],
    },
    firstCards: [{ title: 'First enquiry', description: 'Answer the next customer enquiry.' }],
  }),
};

export const MOCK_PLAN_QUESTION = 'I need to know who will use it and what they should be able to do.';

function pickByWords(text: string): Proposal | null {
  const t = text.toLowerCase();
  if (/\b(book|booking|bookings|salon|appointment|appointments|reservation)\b/.test(t)) return BOOKING;
  if (/\b(phone|iphone|ios|android|mobile)\b/.test(t)) return PHONE;
  if (/\b(digest|research|papers|newsletter|summary|summaries)\b/.test(t)) return RESEARCH;
  return null;
}

function isVague(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length < 4 || /^(something|an? app|a thing|stuff)\b/i.test(text.trim());
}

/** Reads the parts of a planning message the mock needs (see `renderPlanPrompt`). */
function readMessage(message: string): { want: string; answers: string[]; point: string | null } {
  const want = /# What the owner wants\n([\s\S]*?)(?:\n\n#|$)/.exec(message)?.[1]?.trim() ?? '';
  const answers = [...message.matchAll(/^A: (.*)$/gm)].map((m) => m[1] ?? '');
  const pointLine = /^Starting point: (.*)\.$/m.exec(want)?.[1] ?? null;
  const point = pointLine
    ? (Object.entries({
        'A website': 'website',
        'An online shop': 'online_shop',
        'A phone app': 'phone_app',
        'A web app': 'web_app',
        'An API or backend': 'api',
        'An automation': 'automation',
        'Research, no code': 'research',
        'Office work, no code': 'office_work',
      }).find(([w]) => w === pointLine)?.[1] ?? null)
    : null;
  return { want, answers, point };
}

/** The scripted answer for a game brought as a web page. */
export const MOCK_UPLOAD_PLAN = {
  kind: 'upload_plan',
  name: 'My Game',
  key: 'GAME',
  crew: { preset: 'product', reason: 'A small team turns the game into an app and keeps it working.' },
  firstCards: [
    {
      title: 'Put the game in an app shell',
      description: 'Make the game run as an app on iPhone, iPad and Android.',
    },
  ],
} as const;

/** The scripted answer to a planning message. */
export function mockPlanReply(message: string): string {
  const say = (a: unknown) => `Here is the plan.\n${PLAN_JSON_MARKER}\n${JSON.stringify(a)}`;
  if (message.includes('# The game files (counted by code)')) return say(MOCK_UPLOAD_PLAN);
  if (message.includes('[mock:bad-plan]'))
    return say({ kind: 'plan', name: 'Half a plan', builtWith: { pick: { id: 'nextjs' } } });
  const { want, answers, point } = readMessage(message);
  if (point) return say(POINTS[point] ?? WEB_APP);
  const byWant = pickByWords(want);
  if (byWant && !isVague(want)) return say(byWant);
  if (answers.length === 0 && isVague(want.replace(/\[mock:[a-z-]+\]/g, ''))) {
    if (!byWant) return say({ kind: 'question', question: MOCK_PLAN_QUESTION });
  }
  if (byWant) return say(byWant);
  return say(pickByWords(answers.join(' ')) ?? WEB_APP);
}
