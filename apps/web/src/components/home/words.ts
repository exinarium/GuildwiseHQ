/**
 * Home's words that the boards do not draw (w-01, w-02, w-03, p-01). Pending the owner's confirmation; the drawn words
 * live in the components as written in the spec.
 */
export const HOME_WORDS = {
  goodEvening: 'Good evening',
  aiPlanInUse: 'In use',
  nobodyWorking: 'Nobody is working right now',
  nobodyWorkingLive: 'Nobody is working right now.',
  allOnline: 'All online',
  computersOffline: (n: number) => `${n} computers are offline`,
  beingSetUp: 'Being set up',
  oneBeingSetUp: (name: string) => `${name} is being set up`,
  computersBeingSetUp: (n: number) => `${n} computers are being set up`,
  fewerThanLastWeek: (n: number) => `${n} fewer than last week`,
  sameAsLastWeek: 'Same as last week',
  noCardsYet: 'No cards yet',
  failed: (what: string) => `Could not load ${what}.`,
  tryAgain: 'Try again',
  verbs: {
    spec: 'writes the spec',
    design: 'designs',
    build: 'builds',
    review: 'reviews',
    test: 'tests',
    finalize: 'merges',
  } as Record<string, string>,
  worksOnIt: 'works on it',
  shiftKind: {
    card: 'Card work',
    chat: 'Chat',
    question: 'Answering a question',
    devops: 'Keeping it running',
    ba_task: 'Planning',
    ceo: 'Running the organization',
    release_prep: 'Preparing a release',
  } as Record<string, string>,
} as const;

/** Where every "New project" way in goes: the 2.0 page (a project from one sentence). */
export const NEW_PROJECT_PATH = '/new';
