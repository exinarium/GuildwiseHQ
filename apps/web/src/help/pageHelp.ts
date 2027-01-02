import { matchPath } from 'react-router';
import { ext } from '../extension/index.ts';
import { PAGE_HELP } from './page-help-content.ts';
import type { PageHelp } from './types.ts';

/** Routes that only redirect or are public: they have no help panel. */
export const NO_PAGE_HELP = [
  '*',
  '/',
  '/home',
  '/admin',
  '/p/:projectKey/feed',
  // the design's addresses of the project page's tabs: redirects
  '/p/:projectKey/overview',
  '/p/:projectKey/setup',
  '/p/:projectKey/env',
  '/project/:projectKey',
  '/project/:projectKey/:tab',
  '/schedules',
  '/deploys',
  '/releases',
  '/login',
  // the hand-over page of a test copy's address: a redirect, nothing to explain
  '/copy-access',
  '/invite/:token',
  '/m/desk/:token',
  '/forgot-password',
  '/reset-password/:token',
  '/recover-2fa',
  '/confirm-reply-address',
  '/pair',
  // old addresses of the Computers page: redirects
  '/workstations',
  '/workstations/*',
];

/** Routes that show another route's page (the Help centre's articles and glossary): they use its help. */
export const PAGE_HELP_ALIAS: Record<string, string> = {
  '/desk/:id': '/desk',
  '/desk/history': '/desk',
  '/apps/describe/:id': '/apps/describe',
  '/journeys/:id': '/journeys',
  '/journeys/instances/:id': '/journeys',
  '/settings/computers/:id/integrations': '/integrations',
  '/start/ai': '/settings',
  '/settings/ai': '/settings',
  '/settings/code': '/settings',
  '/settings/more': '/settings',
  '/ceo-chat/:threadId': '/ceo-chat',
  '/help/glossary': '/help',
  '/help/:slug': '/help',
  '/help/blog': '/help',
  '/help/blog/:slug': '/help',
  '/platform/help/glossary': '/platform/help',
  '/platform/help/blog': '/platform/help',
  '/platform/help/blog/:slug': '/platform/help',
  '/platform/help/:slug': '/platform/help',
};

/** The help for the page at `pathname` (the most specific route pattern wins). */
export function pageHelpFor(pathname: string): { pattern: string; help: PageHelp } | null {
  const table: Record<string, PageHelp> = { ...PAGE_HELP, ...(ext.pageHelp ?? {}) };
  // static routes before parameterised ones (/cards/new before /cards/:ref), then the longer pattern
  const keys = [...Object.keys(table), ...Object.keys(PAGE_HELP_ALIAS)].sort(
    (a, b) => a.split(':').length - b.split(':').length || b.length - a.length,
  );
  for (const k of keys) {
    const target = PAGE_HELP_ALIAS[k] ?? k;
    if (PAGE_HELP_ALIAS[k]) {
      if (matchPath({ path: k, end: true }, pathname))
        return { pattern: target, help: table[target] as PageHelp };
      continue;
    }
    if (matchPath({ path: k, end: true }, pathname)) return { pattern: k, help: table[k] as PageHelp };
  }
  return null;
}
