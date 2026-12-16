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

/** Where the empty Home's "Start your first project" goes (the New project action) until a dedicated route exists. */
export const NEW_PROJECT_PATH = '/projects?new=1';
