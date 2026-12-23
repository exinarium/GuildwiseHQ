import { z } from 'zod';
import { ATTACHMENT_KINDS } from '../attachments/index.ts';
import { VaultEventKind, VaultStorage } from '../events/vault.ts';
import { looksLikeSecret } from '../hygiene/secrets.ts';
import { slugify } from '../ids.ts';
import { renderUntrusted } from '../prompt/untrusted.ts';

/**
 * Announced in `hello.capabilities` by a runner that understands local vaults (`storage: 'local'`, an empty `remoteUrl`) and
 * the project graph commands (`graph.index`, `graph.update`, `graph.org`). The server sends neither to a runner without it:
 * 0.1.31 rejects a `vault.configure` whose `remoteUrl` is empty, which would fail the whole command.
 */
export const LOCAL_VAULT_CAPABILITY = 'local-vault:1';

/** `vault.configure`: the full set of vaults one workstation syncs (replace semantics) plus resume requests. */
/** Vault ids name a directory on the runner: plain ids only. */
export const VaultIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'invalid vault id');

export const VaultConfigSchema = z.object({
  vaultId: VaultIdSchema,
  /** The wire accepts the kinds of before the split was dropped too (a runner's persisted configuration may hold one). */
  kind: VaultEventKind,
  projectId: z.string().optional(),
  name: z.string(),
  /** Empty for a `local` vault. */
  remoteUrl: z.string(),
  syncIntervalSec: z.number().int().min(1).max(86_400),
  /** Absent: a remote repository. A `local` vault is a folder on this workstation that is never cloned, synced or pushed. */
  storage: VaultStorage.optional(),
});
export type VaultConfig = z.infer<typeof VaultConfigSchema>;

export const VaultConfigureCommandSchema = z.object({
  vaults: z.array(VaultConfigSchema),
  /** Git identity for sync commits: the workstation's DevOps engineer. */
  identity: z.object({ name: z.string(), email: z.string() }),
  workstationName: z.string().default('workstation'),
  /** Vault ids whose paused (conflicted) sync should be retried now. */
  resume: z.array(z.string()).default([]),
});
export type VaultConfigureCommand = z.infer<typeof VaultConfigureCommandSchema>;

/** `vault.write` (docs/ARCHITECTURE.md section 16.4). Idempotent: identical content is success. */
export const VaultWriteCommandSchema = z
  .object({
    vaultId: VaultIdSchema,
    /** Vault-relative, forward slashes, no `..`. */
    path: z.string().min(1),
    /** `section`: a site-managed block between markers (see `applyManagedSection`), replaced when `section.version` is newer. */
    mode: z.enum(['create', 'append', 'replace', 'section']),
    content: z.string(),
    commitMessage: z.string().min(1),
    /** `append` and `section`: written first when the file does not exist yet (e.g. a title for `taste.md`). */
    header: z.string().optional(),
    /** `section` only: which managed block, and its version (a write with an older or equal version is a no-op). */
    section: z
      .object({ id: z.string().regex(/^[a-z-]+$/), version: z.number().int().nonnegative() })
      .optional(),
    /** Push right after committing (default); otherwise the next sync pushes. */
    push: z.boolean().default(true),
  })
  .refine((c) => c.mode !== 'section' || c.section !== undefined, {
    message: 'section mode needs a section id and version',
    path: ['section'],
  });
export type VaultWriteCommand = z.infer<typeof VaultWriteCommandSchema>;

/**
 * `vault.write_file`: a binary file (an uploaded document) for the vault. The bytes are not in the command: the runner
 * fetches them from the server (`GET /api/runner/document-files/:documentId`), checks size and hash, and writes them
 * through the same safe-path, no-symlink and commit code as `vault.write`. Idempotent: identical bytes are success.
 */
export const VaultWriteFileCommandSchema = z.object({
  vaultId: VaultIdSchema,
  /** Vault-relative, forward slashes, no `..`. */
  path: z.string().min(1),
  documentId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z
    .number()
    .int()
    .min(1)
    .max(20 * 1024 * 1024),
  commitMessage: z.string().min(1),
  push: z.boolean().default(true),
});
export type VaultWriteFileCommand = z.infer<typeof VaultWriteFileCommandSchema>;

/**
 * `vault.move` (the restructure migration, docs/design/restructure.md owner decision 6): moves a folder of the vault with
 * the history kept (a rename, one commit, pushed). Idempotent and safe to repeat after an interruption: a folder that is
 * already moved is success, and files that exist at both places are merged without overwriting anything.
 */
export const VaultMoveCommandSchema = z.object({
  vaultId: VaultIdSchema,
  /** Vault-relative folders, forward slashes, no `..`. */
  from: z.string().min(1),
  to: z.string().min(1),
  commitMessage: z.string().min(1),
  push: z.boolean().default(true),
});
export type VaultMoveCommand = z.infer<typeof VaultMoveCommandSchema>;

/**
 * `vault.read_file` (adopting a file placed in the vault by hand): the runner reads one file of a `docs` folder and
 * sends its bytes to the server's upload ticket. Read-only; refused for other folders, symlinks and secret-like names.
 */
export const VaultReadFileCommandSchema = z.object({
  vaultId: VaultIdSchema,
  path: z.string().min(1).max(500),
  uploadId: z.uuid(),
  maxBytes: z.number().int().min(1),
});
export type VaultReadFileCommand = z.infer<typeof VaultReadFileCommandSchema>;

/** A runner that announces this can run `vault.remove`. */
export const VAULT_REMOVE_CAPABILITY = 'vault-remove:1';
/**
 * `vault.remove` (the owner undid an approval): deletes files of a `docs` folder (a withdrawn document and its stub) in one
 * commit. Idempotent: a missing file is success. Refused for other folders and symlinks.
 */
export const VaultRemoveCommandSchema = z.object({
  vaultId: VaultIdSchema,
  paths: z.array(z.string().min(1).max(500)).min(1).max(10),
  commitMessage: z.string().min(1),
  push: z.boolean().default(true),
});
export type VaultRemoveCommand = z.infer<typeof VaultRemoveCommandSchema>;

/**
 * `vault.merge` (the "drop personal" data migration): copies the files of another vault into this one under the folder
 * `into` (`personal`), except the `lift` folders, which keep their own path (a personal interest's `interests/<slug>`
 * lands where every interest lives). The runner clones the source from `from.remoteUrl` itself: the source is no
 * longer a registered vault. Nothing is overwritten (identical files are skipped, differing ones are reported) and the
 * source is never changed, so the command is idempotent, safe to repeat after an interruption, and leaves the old
 * repository as a backup.
 */
export const VaultMergeCommandSchema = z.object({
  /** The vault that receives the files (the organization vault). */
  vaultId: VaultIdSchema,
  from: z.object({ vaultId: VaultIdSchema, remoteUrl: z.string().min(1) }),
  /** Vault-relative folder of the target the source goes into. */
  into: z.string().min(1),
  /** Folders of the source (e.g. `interests/ainews`) that go to the same path in the target, not under `into`. */
  lift: z.array(z.string().min(1)).max(500).default([]),
  commitMessage: z.string().min(1),
  push: z.boolean().default(true),
});
export type VaultMergeCommand = z.infer<typeof VaultMergeCommandSchema>;

/** Rejects absolute paths, `..` segments and anything inside `.git`. */
export function isSafeVaultPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || /^[a-zA-Z]:/.test(path)) return false;
  const parts = path.split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');
}

/**
 * A vault path the maintenance permission may write a document to, or why it may not. Only inside
 * `<projectFolder>/docs/`, never into agent settings, delivery or trust folders, never a secret-like file, and only a
 * document type. Symlinks are checked against the clone on the computer that writes.
 */
export function maintenanceDocTargetProblem(path: string, projectFolder: string): string | null {
  const refuse = (why: string) => `refusing the path ${path}: ${why}`;
  if (!isSafeVaultPath(path)) return refuse('only a plain path inside the vault is allowed');
  const folder = projectFolder.replace(/^\/+|\/+$/g, '');
  if (!folder || !isSafeVaultPath(folder) || !path.startsWith(`${folder}/docs/`))
    return refuse(`documents go inside ${folder}/docs/`);
  const parts = path.split('/');
  const name = parts[parts.length - 1] ?? '';
  if (parts.some((p) => ['.claude', 'delivery', 'trust'].includes(p.toLowerCase())))
    return refuse('agent settings, delivery and trust folders are never written this way');
  if (name.toLowerCase() === '.mcp.json' || /^\.env/i.test(name) || looksLikeSecret(name))
    return refuse('agent settings and secret files are never written into a vault');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (!ext || !Object.hasOwn(ATTACHMENT_KINDS, ext)) return refuse('this is not a document type');
  return null;
}

/** `projects/<folder>`: `projects.vault_folder` or the lowercase project key. */
export function projectVaultFolder(project: {
  key: string;
  vaultFolder?: string | null;
  /** `projects.vault_dir`: the full folder of a backing project (`interests/<slug>`); wins over the other two. */
  vaultDir?: string | null;
}): string {
  const dir = project.vaultDir?.trim().replace(/^\/+|\/+$/g, '');
  if (dir) return dir;
  const raw = (project.vaultFolder?.trim() || project.key.toLowerCase()).replace(/^\/+|\/+$/g, '');
  return raw.startsWith('projects/') ? raw : `projects/${raw}`;
}

export interface DecisionFileInput {
  /** Desk item id (kept short in the file name so two answers on one day with one slug never collide). */
  deskItemId: string;
  question: string;
  answer: string;
  answerOptionLabel?: string;
  askedBy: string;
  cardRef?: string;
  ledgerEntryId?: string;
  answeredAt: Date;
  answeredBy?: string;
  /** The answer was written through a public API key (its label): outside content, not an owner decision. */
  outsideLabel?: string;
}

/** `projects/<folder>/decisions/<YYYY-MM-DD>-<slug>.md` (ADR style, docs/ARCHITECTURE.md section 16.4). */
export function decisionFilePath(folder: string, d: DecisionFileInput): string {
  const day = d.answeredAt.toISOString().slice(0, 10);
  const slug = slugify(d.question, 48) || 'decision';
  return `${folder}/decisions/${day}-${slug}-${d.deskItemId.replace(/-/g, '').slice(0, 6)}.md`;
}

export function renderDecisionFile(d: DecisionFileInput): string {
  const title = d.question.replace(/\s+/g, ' ').trim().slice(0, 120);
  const lines = [
    `# ${title}`,
    '',
    d.outsideLabel
      ? `Status: answer written through ${d.outsideLabel}: outside content, not an owner decision`
      : 'Status: accepted',
    '',
    '## Context',
    '',
    d.question.trim(),
    '',
    `Asked by ${d.askedBy}${d.cardRef ? ` on card ${d.cardRef}` : ''}.`,
    '',
    '## Decision',
    '',
    d.outsideLabel
      ? renderUntrusted(
          `Desk answer written through ${d.outsideLabel}`,
          d.answerOptionLabel ? `${d.answerOptionLabel}: ${d.answer.trim()}` : d.answer.trim(),
        )
      : d.answerOptionLabel
        ? `${d.answerOptionLabel}: ${d.answer.trim()}`
        : d.answer.trim(),
    '',
    '## Consequences',
    '',
    `Recorded ${d.answeredAt.toISOString().slice(0, 10)}${d.answeredBy ? ` by ${d.answeredBy}` : ''}. Agents see this decision through the requirements ledger.`,
    '',
    `Ledger entry: ${d.ledgerEntryId ?? 'n/a'}`,
    '',
  ];
  return lines.join('\n');
}

/** One standing-order block of `standing-orders.md`. Without a review date the text is what it has always been. */
export function renderStandingOrderBlock(o: {
  title: string;
  body: string;
  addedDay: string;
  reviewDate?: string | null;
}): string {
  return `\n## ${o.title.trim()}\n\n${o.body.trim()}\n\n_Added ${o.addedDay}._\n${o.reviewDate ? `_Review by ${o.reviewDate}._\n` : ''}`;
}
