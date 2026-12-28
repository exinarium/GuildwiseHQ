import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixHintOf, InstallerProgressRequestSchema, PREFLIGHT_FIXES, runnerCommandText } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The installer's computer checks (`run_checks`): one plain line per `doctor --lines` record, a fix offered only when this
 * run can do it (who runs it comes from the runner's shared fix registry), the check re-run after its fix, and one
 * report per result for the install page. The runner is a stub: `doctor --lines` prints `$STUB_HOME/lines` (and
 * `$STUB_HOME/lines-after` once a fix ran), `fix` and guildwise-admin only log.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const rec = (state: string, id: string, fix: string, runas: string, title: string, detail: string) =>
  [state, id, fix, runas, title, detail].join('\t');

const stubs = (opts: { yes?: boolean; adminReady?: boolean; states?: boolean } = {}) =>
  [
    'runner() {',
    '  echo "runner $*" >> "$STUB_LOG"',
    // a runner with `doctor --states`: its help names it, and the stub drops the option before reading the file
    ...(opts.states
      ? [
          '  [ "$1 $2" = "doctor --help" ] && { echo "--lines --states <n>"; return 0; }',
          '  [ "$1 $2 ${3:-} ${4:-}" = "doctor --lines --states 2" ] && set -- doctor --lines "${@:5}"',
        ]
      : []),
    '  case "$1 $2" in',
    '    "doctor --lines")',
    '      if [ -f "$STUB_HOME/fixed" ] && [ -f "$STUB_HOME/lines-after" ]; then f="$STUB_HOME/lines-after"; else f="$STUB_HOME/lines"; fi',
    '      [ -f "$f" ] || return 0',
    '      if [ "${3:-}" = --only ]; then awk -F "\\t" -v id="${4:-}" \'$2 == id\' "$f"; else cat "$f"; fi ;;',
    '    "fix "*) touch "$STUB_HOME/fixed" ;;',
    '  esac',
    '}',
    'run_admin() { echo "run_admin $*" >> "$STUB_LOG"; touch "$STUB_HOME/fixed"; }',
    // every report goes to a file, one JSON body per line
    'server_curl() { while [ "$#" -gt 0 ]; do [ "$1" = --data ] && printf "%s\\n" "$2" >> "$STUB_HOME/reports"; shift; done; }',
    // a keyboard that answers yes (or no) to every question, and logs it
    `interactive() { return 0; }`,
    `ask_yn() { echo "ask $1" >> "$STUB_LOG"; ${opts.yes === false ? 'return 1' : 'return 0'}; }`,
    `ADMIN_TOOLS_READY=${opts.adminReady ? 1 : 0}`,
    'ADMIN=/nonexistent/guildwise-admin; ADMIN_HINT="${ADMIN}"',
  ].join('\n');

const run = (
  lines: string[],
  opts: { yes?: boolean; adminReady?: boolean; after?: string[]; states?: boolean } = {},
) => {
  setup = shHome();
  if (lines.length) writeFileSync(join(setup.home, 'lines'), `${lines.join('\n')}\n`);
  if (opts.after) writeFileSync(join(setup.home, 'lines-after'), `${opts.after.join('\n')}\n`);
  const r = runSh(setup, `${stubs(opts)}\nset -u\nif run_checks; then echo RESULT=0; else echo RESULT=1; fi`);
  let reports: unknown[] = [];
  try {
    reports = readFileSync(join(setup.home, 'reports'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    // nothing reported
  }
  return { ...r, reports };
};

describe('run_checks in the terminal installer', () => {
  it('prints a passed check as one "… done" line, asks nothing and reports it', () => {
    const r = run([rec('ok', 'free-disk', '-', '-', 'Free disk', '212 GB free.')]);
    expect(r.stdout).toContain('Free disk … done\n');
    expect(r.stdout).toContain('RESULT=0');
    expect(r.log).not.toContain('ask ');
    expect(r.reports).toHaveLength(1);
    const body = InstallerProgressRequestSchema.parse(r.reports[0]);
    expect(body.check).toEqual({ id: 'free-disk', state: 'ok', title: 'Free disk' });
    expect(body.step).toBe('check:free-disk');
  });

  it('a failed check with a runner fix: offers it, runs it, re-runs the check and says fixed', () => {
    const r = run(
      [rec('failed', 'pdf-renderer', 'install-pdf-renderer', 'runner', 'PDF renderer', 'Not installed.')],
      { after: [rec('ok', 'pdf-renderer', '-', '-', 'PDF renderer', 'Installed.')] },
    );
    expect(r.stdout).toContain('PDF renderer … failed: Not installed.\n');
    expect(r.log).toContain('ask Fix it now?');
    expect(r.log).toContain('runner fix install-pdf-renderer');
    expect(r.log).toContain('runner doctor --lines --only pdf-renderer');
    expect(r.stdout).toContain('PDF renderer … fixed\n');
    expect(r.stdout).toContain('RESULT=0');
    const states = r.reports.map((b) => InstallerProgressRequestSchema.parse(b).check?.state);
    expect(states).toEqual(['failed', 'fixed']);
    const last = InstallerProgressRequestSchema.parse(r.reports[1]);
    expect(last.check).toEqual({
      id: 'pdf-renderer',
      state: 'fixed',
      title: 'PDF renderer',
      fixId: 'install-pdf-renderer',
    });
  });

  it('a fix that does not help prints the real state of the re-run, not fixed', () => {
    const r = run(
      [rec('failed', 'pdf-renderer', 'install-pdf-renderer', 'runner', 'PDF renderer', 'Not installed.')],
      {
        after: [
          rec('failed', 'pdf-renderer', 'install-pdf-renderer', 'runner', 'PDF renderer', 'No network.'),
        ],
      },
    );
    expect(r.stdout).toContain('PDF renderer … failed: No network.\n');
    expect(r.stdout).not.toContain('… fixed');
    expect(r.stdout).toContain('RESULT=1');
  });

  it('answering no runs no fix', () => {
    const r = run(
      [rec('failed', 'pdf-renderer', 'install-pdf-renderer', 'runner', 'PDF renderer', 'Not installed.')],
      { yes: false },
    );
    expect(r.log).toContain('ask Fix it now?');
    expect(r.log).not.toContain('runner fix');
    expect(r.stdout).toContain('RESULT=1');
  });

  it('a manual fix asks nothing, prints what to do, and needs_you is never shown as failed', () => {
    const r = run([
      rec(
        'needs_you',
        'approval-passkey',
        'create-approval-passkey',
        'manual',
        'Approval passkey',
        'No approval passkey yet. Create one to approve held items on this computer.',
      ),
    ]);
    expect(r.log).not.toContain('ask ');
    expect(r.log).not.toContain('runner fix');
    expect(r.stdout).toContain('Approval passkey … needs you: No approval passkey yet.');
    expect(r.stdout).not.toContain('failed');
    expect(r.stdout).toContain(
      '    To do: create your approval passkey on the approvals page of this computer.',
    );
    // needs you does not fail the install
    expect(r.stdout).toContain('RESULT=0');
    expect(InstallerProgressRequestSchema.parse(r.reports[0]).check?.state).toBe('needs_you');
  });

  it('an administrator fix with no guildwise-admin in this run asks nothing and says what to do', () => {
    const r = run([rec('failed', 'sandbox', 'userns-bwrap', 'admin', 'Sandbox', 'bubblewrap cannot start.')]);
    expect(r.log).not.toContain('ask ');
    expect(r.log).not.toContain('run_admin');
    expect(r.stdout).toContain('Sandbox … failed: bubblewrap cannot start.\n');
    expect(r.stdout).toMatch(/\n {4}To fix it, run this installer again/);
  });

  it('an administrator fix once guildwise-admin is installed: offers it and runs it through guildwise-admin', () => {
    const r = run(
      [rec('failed', 'sandbox', 'userns-bwrap', 'admin', 'Sandbox', 'bubblewrap cannot start.')],
      {
        adminReady: true,
        after: [rec('ok', 'sandbox', '-', '-', 'Sandbox', 'bubblewrap works.')],
      },
    );
    expect(r.log).toContain('ask Fix it now?');
    expect(r.log).toContain('run_admin fix userns-bwrap');
    expect(r.log).not.toContain('runner fix');
    expect(r.stdout).toContain('Sandbox … fixed\n');
  });

  it('nothing from doctor --lines with set -u (bash 3.2): no error, nothing printed', () => {
    const r = run([]);
    expect(r.stderr).not.toContain('unbound variable');
    expect(r.stdout).toContain('RESULT=0');
    expect(r.reports).toHaveLength(0);
  });
});

describe('run_checks with the optional and warning states', () => {
  it('asks a runner with --states for them; off and warning lines are never failed and ask nothing', () => {
    const r = run(
      [
        rec('optional', 'docker-daemon', '-', '-', 'Docker', 'Off: this runner does not use Docker.'),
        rec('optional', 'repos', '-', '-', 'Repositories', 'No projects yet.'),
        rec('optional', 'yt-dlp', 'install-yt-dlp', 'runner', 'yt-dlp', 'not installed'),
        rec('warning', 'sealing-key', '-', '-', 'Sealing key', 'no key file'),
      ],
      { states: true },
    );
    expect(r.log).toContain('runner doctor --lines --states 2');
    expect(r.stdout).toContain('Docker … off: Off: this runner does not use Docker.\n');
    expect(r.stdout).toContain('Repositories … off: No projects yet.\n');
    expect(r.stdout).toContain('Sealing key … warning: no key file\n');
    expect(r.stdout).not.toContain('failed');
    expect(r.stdout).not.toContain('needs you');
    expect(r.log).not.toContain('ask ');
    expect(r.stdout).toContain('RESULT=0');
    const states = r.reports.map((b) => InstallerProgressRequestSchema.parse(b).check?.state);
    expect(states).toEqual(['optional', 'optional', 'optional', 'warning']);
  });

  it('does not pass --states to an older runner', () => {
    const r = run([rec('ok', 'free-disk', '-', '-', 'Free disk', '212 GB free.')]);
    expect(r.log).toContain('runner doctor --lines');
    expect(r.log).not.toContain('--states');
  });
});

describe('fix_hint in the terminal installer', () => {
  const plain = (s: string) => s.replace(/^To do: /, '').replace(/\.$/, '');

  it('prints the same command or sentence as the shared fix table for every manual fix', () => {
    const short = (sub: string) => runnerCommandText({ shortCli: 'guildwise-runner' }, sub).text;
    const manual = Object.values(PREFLIGHT_FIXES)
      .filter((f) => f.runAs === 'manual')
      .map((f) => f.id);
    expect(manual.length).toBeGreaterThan(0);
    setup = shHome();
    const r = runSh(
      setup,
      // with the short command in place the installer's command is the one the shared table builds for it
      `unset APPROVALS_URL\nSHORT_COMMAND=guildwise-runner\nfor id in ${manual.join(' ')}; do fix_hint manual "$id"; echo; done`,
    );
    const out = r.stdout.split('\n');
    manual.forEach((id, i) => {
      const line = out[i] ?? '';
      expect(line, id).toMatch(/^To do: /);
      expect(line, id).not.toContain('see this check on the install page');
      expect(plain(line), id).toBe(plain(fixHintOf(id, short) ?? ''));
    });
  });

  it('without the short command the hint shows the full command of this computer, never a bare one', () => {
    setup = shHome();
    const r = runSh(setup, 'unset APPROVALS_URL\nSHORT_COMMAND=\nfix_hint manual free-disk-space');
    expect(r.stdout).toMatch(
      /^To do: free some disk space, then run \/\S+\/\.local\/bin\/guildwise-runner doctor$/,
    );
  });

  it('prints the guildwise-admin command for an administrator fix', () => {
    setup = shHome();
    const r = runSh(setup, 'ADMIN=/bin/true; ADMIN_HINT=guildwise-admin\nfix_hint admin set-up-docker');
    expect(r.stdout).toBe('To fix it, run: sudo guildwise-admin fix set-up-docker');
  });
});
