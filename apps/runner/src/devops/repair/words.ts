import type { Refusal } from './types.ts';

/** Plain texts of the repair refusals: what the guard is and who can do it instead. */
const TEXTS: Record<string, string> = {
  unknown_action: 'There is no repair action with that name. Run `aom repair list` for the catalogue.',
  bad_params: 'The parameters of this repair action are not valid.',
  not_devops:
    'Repair actions are run only for a DevOps shift; a read-only scan may only list and plan (--dry-run).',
  no_card:
    'This DevOps request names no card with a worktree, branch and repository; there is nothing to repair.',
  shift_holds_worktree:
    'A shift is working in this worktree now. Repair actions wait until it ends; ask again after the shift.',
  other_project:
    "The target is not this card's own worktree, branch or repository; repairs never touch another project.",
  secret_path:
    'The target is a credential or secret path; repairs never touch those. The owner handles them.',
  sign_in:
    "The target is in the runner's private data, sign-in or installation folders; only the owner changes those.",
  protected_branch:
    'The target is a protected branch; repairs move only the card branch. The owner handles protected branches.',
  unsafe_ref: 'The branch or ref name is not a safe git ref name.',
  backup_failed: 'The backup could not be written or checked, so the repair did not run. Nothing changed.',
  not_card_commit: 'That commit does not belong to this card.',
  no_record: 'The runner has no recorded tip for this card branch; name the commit with --to.',
  diverged: 'The detached HEAD and the card branch have diverged; nothing was changed.',
  dirty:
    'The worktree has uncommitted changes; run `aom repair clean-stray-files` first or ask the card owner.',
  in_progress: 'A rebase, merge, cherry-pick or bisect is in progress in this worktree.',
  not_stray: 'A named path was left by an agent session; nothing was removed.',
  too_large: 'There are too many stray files to back up (5,000 files or 200 MB at most).',
  nested_repo: 'A stray path is a nested repository; repairs never remove those.',
  changed_since: 'The repository changed after that repair; undoing it would throw away later work.',
  expired: 'That backup is unknown or expired.',
  repair_running:
    'That repair is still running; follow it with `aom repair status --id <id> --wait 10` and undo it after it ends.',
  already_undone: 'That repair was already undone.',
  not_undoable: 'That record changed nothing, so there is nothing to undo.',
  fence:
    'DevOps changed a card worktree by hand in this shift; the runner reverted it and refuses the repair.',
  not_found: 'There is nothing of that kind to repair.',
  cannot_undo: 'That repair cannot be undone.',
  unknown_check:
    'There is no restartable check of that name for this card (confirmed checks, unit suites and the assistant pack check only).',
  shift_running: 'That shift is still running; only a stopped shift is cleared.',
  not_card_shift: 'Only a card shift of this card is cleared; DevOps, CEO and other shifts are not.',
  lockfile_changed:
    'The lockfile has uncommitted changes; reinstall-packages installs only the committed lockfile.',
  install_running: 'Another install is running in this worktree; ask again when it ends.',
  other_disk:
    'The backup folder is on another disk; the installed packages cannot be kept for an undo, so nothing was moved.',
  tracked_modules: 'A node_modules folder is tracked by git; reinstall-packages never moves tracked files.',
  not_node: 'reinstall-packages handles Node workspaces only (pnpm, npm, yarn, bun).',
  online_install:
    "reinstall-packages installs offline from the package store only; a registry install is not a repair action. The card's next shift asks for the locked install with `aom devops install <tool>`. Nothing was moved.",
  unsupported: 'This workstation cannot run that repair.',
  not_for_ada:
    'Ada may run only branch-restore, worktree-reattach, remove-stale-lock and undo of her own repairs; DevOps or the owner does the rest.',
  permission_off:
    'The maintenance permission is off on this computer, so Ada cannot run this repair. The owner can switch it on in Settings.',
  not_own_repair: 'Ada may undo only a repair she ran herself.',
};

export function refusal(rule: string, detail?: string): Refusal {
  const base = TEXTS[rule] ?? rule;
  return { rule, text: detail ? `${base} (${detail})` : base };
}

export const undoHint = (id: string): string => `Undo: aom repair undo --id ${id}`;
