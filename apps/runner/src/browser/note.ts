import type { RuntimeGuarantees } from '@aom/shared';
import { BROWSER_MCP_TOOL, BROWSER_MCP_TOOL_NAME } from './mcp.ts';

/** Whether the runner's browser tool (`aom browser`) serves this shift, and what it reaches, or why not. */
export type BrowserToolState = { available: true; reach: string } | { available: false; reason: string };

/** Whether Chromium can run from the agent's own shell (`playwright test`), and the shared cache, or why not. */
export type ShellBrowserState =
  | { available: true; browsersPath: string }
  | { available: false; reason: string };

/**
 * Can the agent's own shell launch Chromium on this runtime? Claude Code (not listed in the guarantees) can; a harness runtime
 * by its `shellBrowser` guarantee, `'harness'` only when the runner's harness box is in use.
 */
export function shellBrowserReason(g: RuntimeGuarantees | undefined, harnessBox: boolean): string | null {
  if (!g) return null;
  if (g.shellBrowser === true) return null;
  if (g.shellBrowser === 'harness' && harnessBox) return null;
  return `the ${g.short} shell on this workstation cannot launch Chromium (its own sandbox blocks the sockets and network a browser needs)`;
}

/**
 * The browser section of a browser role's shift instructions. Always added for such a shift: it says whether the browser tool
 * is available (or why not) and whether the shell can run browser suites (or why not), so no shift finds out late.
 */
export function browserNote(o: {
  tool: BrowserToolState;
  shell: ShellBrowserState;
  typed?: boolean;
  /** APP-12: false leaves the `playwright install` rule out (it is BROWSER_RULE, in the instruction block). */
  rules?: boolean;
}): string {
  const rules = o.rules !== false;
  const lines = ['## Browser'];
  if (o.tool.available) {
    lines.push(
      'The runner gives you a browser on every runtime: run `aom browser <action>` in your shell. Actions: `open <url>`, `snapshot [--text]`, `click <selector>`, `fill <selector> <value>`, `type <selector> <text>`, `press <key>`, `wait <selector>` or `wait --text "<text>"`, `screenshot [--name <name>]`, `console`, `status`, `close`.',
      'Selectors are Playwright selectors, for example `role=button[name="Save"]` or `text=Sign in`; `snapshot` lists the roles and names on the page.',
      `It reaches: ${o.tool.reach}. A server you start yourself in your shell is not reachable by it. A screenshot is saved under \`$AOM_E2E_DIR/browser\` and attached to the card as evidence.`,
    );
    if (o.typed)
      lines.push(
        `The same browser is also a typed tool, \`${BROWSER_MCP_TOOL_NAME}\` (\`${BROWSER_MCP_TOOL}\`): one action per call, named by \`op\`; the same actions, reach and refusals as \`aom browser\`.`,
      );
  } else
    lines.push(
      `The runner's browser tool (\`aom browser\`) is not available in this shift: ${o.tool.reason}.`,
    );
  if (o.shell.available)
    lines.push(
      `Chromium for \`playwright test\` in your shell comes from the shared browser cache in \`$PLAYWRIGHT_BROWSERS_PATH\` (${o.shell.browsersPath}), installed by the Development environment check.${rules ? ' Do not run `playwright install` and do not change the variable.' : ''}`,
      'If the browser cannot start because system libraries are missing, the machine owner has the exact install command on the Development environment page: record the browser E2E as not run, say why, and do not ask DevOps.',
    );
  else
    lines.push(
      `Browser suites cannot run from your shell in this shift: ${o.shell.reason}. Record them as not run with that reason${rules ? ' and do not run `playwright install`' : ''}.`,
    );
  return lines.join('\n');
}

/**
 * APP-12: the browser rule of a browser role, the same for every shift (the instruction block); whether the tool and the
 * shell browser are there, and why not, is the note under `# This shift`.
 */
export const BROWSER_RULE =
  'Do not run `playwright install` and do not change `$PLAYWRIGHT_BROWSERS_PATH`: Chromium for your shell comes only from the shared browser cache (see "## Browser" under "# This shift").';

/** The progress line when the browser tool is not available (the card thread shows it at shift start). */
export const noBrowserProgress = (reason: string): string => `No runner browser for this shift: ${reason}.`;
