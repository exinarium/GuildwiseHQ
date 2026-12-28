import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { resolveDataDir } from '../paths.ts';
import { POLICY_FILE } from '../policy/schema.ts';
import { policyDir } from '../policy/store.ts';
import { chromiumLibraryCheck } from '../toolchain/ensure.ts';
import { realExecutor } from '../toolchain/exec.ts';
import { installExtra, keepingToolPin } from '../toolchain/extras.ts';
import {
  installPlaywrightChromium,
  type RunnerChromiumStatus,
  runnerChromiumStatus,
} from '../toolchain/playwright.ts';
import type { Platform } from '../toolchain/types.ts';
import { parseSetupOptions, type RawSetupFlags, SetupError } from './options.ts';
import { terminalPrompter } from './prompt.ts';
import { runSetup } from './setup.ts';

const collect = (v: string, prev: string[] = []) => [...prev, v];

/**
 * Item 11: the runner's own Playwright Chromium into the shared cache (the same checksum-verified path as the
 * environment check), then the missing-libraries check once. Never installs a system package.
 */
export async function installE2eBrowserNow(
  log: (l: string) => void,
  install: typeof installPlaywrightChromium = installPlaywrightChromium,
  libraryCheck: typeof chromiumLibraryCheck = chromiumLibraryCheck,
  status: () => RunnerChromiumStatus = () => runnerChromiumStatus(),
): Promise<{ ok: boolean; detail: string; libs: { detail: string; fix?: string } | null }> {
  const r = await install({ log });
  if (!r.ok) return { ...r, libs: null };
  const s = status();
  if (!s.supported) return { ...r, libs: null };
  const libs = await libraryCheck({
    version: s.version,
    exec: realExecutor,
    platform: process.platform as Platform,
    log,
  });
  return {
    ok: true,
    detail: `Playwright ${s.version} Chromium (rev ${s.revision}) in ${s.browsersPath}`,
    libs: libs ? { detail: libs.detail ?? '', ...(libs.fix ? { fix: libs.fix } : {}) } : null,
  };
}

/** Registers `guildwise-runner setup` (R20) on the runner CLI. */
export function registerSetupCommand(program: Command): void {
  program
    .command('setup')
    .description(
      'set the local permissions of this computer (DevOps organizations, Docker, deploy approvals); writes only policy.json and prints the root steps for guildwise-admin',
    )
    .option('--yes', 'no questions: every step not given by a flag takes the safest value')
    .option(
      '--guided',
      'the setup in your terminal: as --yes, but asks the one safety choice (Balanced or Strict) when there is a keyboard',
    )
    .option('--runner-user <mode>', 'dedicated|current (Linux and macOS)')
    .option('--wsl-distro <mode>', 'dedicated|default (Windows setup script only)')
    .option('--legacy <mode>', 'quarantine|remove (setup script only)')
    .option(
      '--accept-root-equivalent',
      'let the Guildwise app start as a root-equivalent user, with a warning (needed by --docker host)',
    )
    .option(
      '--devops-orgs <names>',
      'none, or organization names (exact) or ids separated by commas (each must be offered by the server)',
    )
    .option(
      '--devops-requests <mode>',
      'ask|auto: DevOps tasks from the website wait for your yes (default ask)',
    )
    .option(
      '--tool-install <on|off>',
      "on|off: DevOps may download the tools projects need (checksum-checked, into the Guildwise app's own folder) without asking (default on)",
    )
    .option(
      '--hygiene <run|ask>',
      'run|ask: tidy the code folders every day as a fixed routine without asking (default run)',
    )
    .option('--ceiling-docker <on|off>', 'on|off: a click on the website may give DevOps Docker (default on)')
    .option(
      '--container-egress <on|off>',
      'on|off: a click on the website may give test containers the internet (default off)',
    )
    .option(
      '--allow-scripts <repos>',
      'repository URLs or names, separated by commas, whose installs may run their scripts (each must be offered)',
    )
    .option(
      '--with-ytdlp',
      "install yt-dlp (video transcripts) into the Guildwise app's own folder (the default)",
    )
    .option('--no-ytdlp', 'do not install yt-dlp')
    .option(
      '--with-playwright-browser',
      "download the browser end-to-end tests use (Playwright Chromium, checksum-checked) into the Guildwise app's shared browser cache now",
    )
    .option(
      '--no-playwright-browser',
      'do not download it now (the default; the environment check installs it later)',
    )
    .option('--wsl-distro-name <name>', 'Windows: the WSL Linux of the Guildwise app (setup script only)')
    .option(
      '--docker <mode>',
      "rootless|host|shared|none (default: the Guildwise app's own rootless Docker; host needs --accept-root-equivalent, shared needs --accept-shared-daemon)",
    )
    .option('--docker-found <what>', 'rootful|desktop|own|shared|none (setup script only: what it detected)')
    .option('--docker-socket <path>', "macOS: your Docker Desktop socket; shared: the other daemon's socket")
    .option(
      '--accept-shared-daemon',
      'let the Guildwise app use a rootless Docker daemon of another user (it can control every container on it)',
    )
    .option(
      '--accept-docker-change',
      'a re-run only: accept changing the Docker mode this computer already has to rootless or none',
    )
    .option('--deploy <mode>', 'ask|off')
    .option(
      '--deploy-pin-commit',
      'bind approved redeploys of every deploy target to the commit (one target: `deploy pin-commit on --target <id>`)',
    )
    .option(
      '--allow-unsigned-from <origin>',
      'accept unsigned updates of the Guildwise app from this exact origin (test machines only; repeatable)',
      collect,
    )
    .option(
      '--data-dir <path>',
      'data folder of the Guildwise app (default: $AOM_RUNNER_HOME or ~/.aom-runner)',
    )
    .option(
      '--instance <name>',
      'a named instance of the Guildwise app (its own user guildwise-runner-<name>, for example uat or prod); default: the single instance',
    )
    .action(async (raw: RawSetupFlags) => {
      try {
        const opts = parseSetupOptions(raw);
        const r = await runSetup(
          {
            home: homedir(),
            uid: typeof process.getuid === 'function' ? process.getuid() : -1,
            username: userInfo().username,
            platform: process.platform,
            dataRoot: resolveDataDir(opts.dataDir),
            // the store's own folder (AOM_RUNNER_POLICY_DIR honoured), as keepingToolPin below and every policy verb use
            policyFile: join(policyDir(), POLICY_FILE),
            prompter: process.stdin.isTTY && !opts.yes ? terminalPrompter : null,
            out: (line) => console.log(line),
            exec: realExecutor,
            installExtra: (name) =>
              keepingToolPin(
                policyDir(),
                () => installExtra(name, { log: (l) => console.log(`    ${l}`) }),
                undefined,
                (l) => console.log(`    ${l}`),
              ),
            e2eBrowserStatus: () => {
              const s = runnerChromiumStatus();
              return { supported: s.supported, installed: s.supported && s.installed };
            },
            // the cache is under the pinned Guildwise tool folder: keep its pin across this terminal install
            installE2eBrowser: () =>
              keepingToolPin(
                policyDir(),
                () => installE2eBrowserNow((l) => console.log(`    ${l}`)),
                undefined,
                (l) => console.log(`    ${l}`),
              ),
          },
          opts,
        );
        process.exitCode = r.exitCode;
      } catch (e) {
        if (!(e instanceof SetupError)) throw e;
        console.error(`setup: ${e.message}`);
        process.exitCode = e.exitCode;
      }
    });
}
