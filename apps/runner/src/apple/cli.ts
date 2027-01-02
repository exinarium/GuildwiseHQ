/** APP-21: `guildwise-runner apple setup|check|run|stop|start|remove` (macOS only). */

import { realpathSync } from 'node:fs';
import type { Command } from 'commander';
import { resolveDataDir } from '../paths.ts';
import { adminDirOf, instanceOfUser } from '../setup/admin-command.ts';
import {
  type AppleCtx,
  appleCheck,
  appleRemove,
  appleRun,
  appleSetup,
  appleStart,
  appleStop,
  defaultRand,
} from './commands.ts';
import { type AppleSystem, realAppleSystem } from './system.ts';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function appleCtx(dataDir?: string, sys: AppleSystem = realAppleSystem()): AppleCtx {
  const instance = sys.platform === 'darwin' ? instanceOfUser(sys.me().name) : null;
  return {
    sys,
    dataDir: resolveDataDir(dataDir),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    adminArgv: (args) => [
      `${adminDirOf(instance)}/guildwise-admin`,
      ...(instance ? ['--instance', instance] : []),
      ...args,
    ],
    sysPath: (abs) => abs,
    alive: pidAlive,
    pid: process.pid,
    rand: defaultRand,
  };
}

function runnerHomes(sys: AppleSystem): string[] {
  if (sys.platform !== 'darwin') return [];
  const home = sys.user(sys.me().name)?.home;
  if (!home) return [];
  try {
    return [realpathSync(home)];
  } catch {
    return [];
  }
}

const dataDirOpt = ['--data-dir <path>', 'data folder of the Guildwise app'] as const;

export function registerAppleCommands(
  program: Command,
  makeCtx: (dataDir?: string) => AppleCtx = appleCtx,
): void {
  const apple = program
    .command('apple')
    .description(
      'Apple builds on a Mac: build and test iPhone and Watch apps on simulators, as a hidden build user',
    );
  const done = (code: number) => {
    process.exitCode = code;
  };
  apple
    .command('setup')
    .description(
      'make the hidden build user, its broker and its one sudo line (asks for the administrator password once)',
    )
    .option('--wall-minutes <n>', 'the longest a run may take (5-60, default 30)')
    .option('--runs-per-day <n>', 'the most runs a day (1-500, default 40)')
    .option('--waiting <n>', 'the most runs waiting at once (0-20, default 5)')
    .option('--disk-floor-gb <n>', 'the least free disk space for a run (5-500 GB, default 30)')
    .option('--run-write-gb <n>', 'the most a run may write (1-200 GB, default 20)')
    .option(...dataDirOpt)
    .action(async (o) => {
      const ctx = makeCtx(o.dataDir);
      done(await appleSetup(ctx, { ...o, runnerHomes: runnerHomes(ctx.sys) }));
    });
  apple
    .command('check')
    .description('say whether everything Apple builds need is in place; changes nothing')
    .option('--json', 'one JSON line')
    .option(...dataDirOpt)
    .action(async (o) => done(await appleCheck(makeCtx(o.dataDir), Boolean(o.json))));
  apple
    .command('run <folder>')
    .description(
      'build or test one commit of the repository in <folder> (the working folder itself is never read)',
    )
    .requiredOption('--commit <commit>', 'the commit to build')
    .requiredOption('--kind <kind>', 'build, phone or watch')
    .option('--recipe <path>', 'the recipe inside the commit (default .guildwise/apple-recipe.json)')
    .option('--out <folder>', 'a new folder for the result')
    .option('--json', 'print result.json')
    .option(...dataDirOpt)
    .action(async (folder: string, o) => {
      const ctrl = new AbortController();
      const onInt = () => ctrl.abort();
      process.once('SIGINT', onInt);
      try {
        done(await appleRun(makeCtx(o.dataDir), folder, { ...o, signal: ctrl.signal }));
      } finally {
        process.off('SIGINT', onInt);
      }
    });
  apple
    .command('stop')
    .description('end every Apple build at once and stop new ones (works without a network)')
    .option(...dataDirOpt)
    .action(async (o) => done(await appleStop(makeCtx(o.dataDir))));
  apple
    .command('start')
    .description('allow Apple builds again after a stop')
    .option(...dataDirOpt)
    .action(async (o) => done(await appleStart(makeCtx(o.dataDir))));
  apple
    .command('remove')
    .description(
      'remove everything Apple builds setup made, and nothing else (asks for the administrator password once)',
    )
    .option(...dataDirOpt)
    .action(async (o) => done(await appleRemove(makeCtx(o.dataDir))));
}
