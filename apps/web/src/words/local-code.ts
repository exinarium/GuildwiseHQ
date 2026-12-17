/**
 * Every word of "keep the code on this computer", in one place. `drawn` words are as the boards fr-15, np-02 and s-06
 * draw them (GW2-02-SCREENS.md, GW2-prototype.html; note the typographic apostrophes). `pending owner` words are
 * not drawn: they follow the drawn patterns and wait for the owner's confirmation.
 */

/** drawn: np-02 "Code lives in", option 3. */
export const keepHere = (computer: string) => ({
  title: `Keep it on ${computer} for now`,
  text: 'No GitHub needed. Move it there later with its history.',
});
/** drawn: np-02 summary line when chosen. */
export const keepSummary = (computer: string) => `On ${computer} for now`;
/** drawn: np-02 callout (GitHub is not connected). */
export const NOT_CONNECTED_CALLOUT =
  'GitHub is not connected yet. Connect it, or keep the code on this computer for now.';
export const CONNECT_IT = 'Connect it';
/** drawn: fr-15 last option (the screen is built by the card that builds fr-15). */
export const NO_ACCOUNT_YET = {
  title: 'I don’t have an account anywhere yet',
  text: (computer: string) =>
    `Keep the code on ${computer} for now. Connect GitHub later and it moves across with its history.`,
};
/** drawn: s-06 empty state and s-01 health line. */
export const CODE_ON_COMPUTER = 'Code is kept on this computer';
export const CODE_ON_COMPUTER_TEXT = 'Connect GitHub and your projects move there with their history.';
export const CONNECT_GITHUB = 'Connect GitHub';
export const HEALTH_LINE = 'Code kept on this computer. GitHub not connected.';
/** drawn: the pull request pattern shows this where a host is needed. */
export const NO_PULL_REQUESTS = 'Pull requests are not available until you connect a git host';

/** pending owner: the waiting and failed states, following fr-16 "Waiting for GitHub…" and the desk alert pattern. */
export const MOVING = 'Moving to GitHub…';
export const MOVING_TEXT = 'The team pauses until every branch is on GitHub.';
export const WAITING_FOR_SIGN_IN = 'Connect GitHub to move the code';
export const MOVE_FAILED = (project: string) => `Could not move ${project} to GitHub`;
export const MOVE_FAILED_TEXT = (computer: string) => `Your code is still on ${computer}; nothing was lost.`;
export const TRY_AGAIN = 'Try again';
