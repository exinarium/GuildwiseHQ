/** The one Computers page (Settings > Computers); `/workstations` and its sub-paths are old addresses of it. */
export const COMPUTERS_PATH = '/settings/computers';

const SUB_PAGES = new Set(['approvals', 'devops-log', 'integrations']);

/**
 * Where an old `/workstations…` address lands now: the same sub-page of the same computer, or the Computers page with
 * the computer's card open. The query and the hash are kept (links in e-mails already sent, bookmarks).
 */
export function computersRedirect(
  pathname: string,
  search: string,
  hash: string,
): { pathname: string; search: string; hash: string } {
  const rest = pathname.replace(/^\/workstations\/?/, '').replace(/\/+$/, '');
  const [id, sub] = rest.split('/');
  if (id && sub && SUB_PAGES.has(sub)) return { pathname: `${COMPUTERS_PATH}/${id}/${sub}`, search, hash };
  const params = new URLSearchParams(search);
  if (id && !params.has('open')) params.set('open', id);
  const open = params.get('open');
  const query = params.toString();
  return {
    pathname: COMPUTERS_PATH,
    search: query ? `?${query}` : '',
    hash: hash || (open ? `#computer-${open}` : ''),
  };
}
