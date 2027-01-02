import type { Pool } from '../db/pool.ts';
import { exec, type Queryable, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import type { PgEventStore } from '../eventstore/pg-event-store.ts';
import type { PreservedTable } from '../extension.ts';
import { PROJECTION_TABLES } from './index.ts';

/**
 * Operational tables that reference projection tables: saved before the truncate, restored after the replay.
 * Every saved table needs a primary key: the restore upserts on it, so the saved row wins in every column over a row a
 * projector wrote during the replay, and replay-only rows whose parent is gone (`restoreWhere` not true) are pruned.
 * Only the primary key is an arbiter: a replayed row with a new key that clashes on another unique index still fails.
 */
export const SAVED: Array<{ table: string; restoreWhere: string }> = [
  // owner-only addresses of running copies (migration 3053): operational; the state shown is derived from the environment
  {
    table: 'copy_addresses',
    restoreWhere:
      'org_id IN (SELECT id FROM organizations) AND project_id IN (SELECT id FROM projects) AND (card_id IS NULL OR card_id IN (SELECT id FROM cards))',
  },
  // cards that wait for a free test environment (migration 3076): operational, never replayed from events
  { table: 'test_env_waits', restoreWhere: 'card_id IN (SELECT id FROM cards)' },
  { table: 'copy_access_grants', restoreWhere: 'address_id IN (SELECT id FROM copy_addresses)' },
  { table: 'copy_sessions', restoreWhere: 'address_id IN (SELECT id FROM copy_addresses)' },
  { table: 'auth_sessions', restoreWhere: 'user_id IN (SELECT id FROM users)' },
  // organization API keys (migration 3058): operational, never replayed from events
  {
    table: 'org_api_keys',
    restoreWhere:
      'org_id IN (SELECT id FROM organizations) AND operator_user_id IN (SELECT id FROM users) AND created_by IN (SELECT id FROM users)',
  },
  { table: 'org_api_log', restoreWhere: 'key_id IN (SELECT id FROM org_api_keys)' },
  { table: 'api_idempotency', restoreWhere: 'key_id IN (SELECT id FROM org_api_keys)' },
  // outgoing webhooks of the public API (migration 3061): operational, never replayed from events
  { table: 'api_webhooks', restoreWhere: 'key_id IN (SELECT id FROM org_api_keys)' },
  { table: 'api_webhook_deliveries', restoreWhere: 'webhook_id IN (SELECT id FROM api_webhooks)' },
  { table: 'api_webhook_attempts', restoreWhere: 'delivery_id IN (SELECT id FROM api_webhook_deliveries)' },
  { table: 'pairing_codes', restoreWhere: 'user_id IN (SELECT id FROM users)' },
  {
    table: 'installer_sessions',
    restoreWhere:
      'user_id IN (SELECT id FROM users) AND (pairing_code_id IS NULL OR pairing_code_id IN (SELECT id FROM pairing_codes))' +
      // the desktop download's fallback code and organization (migration 3050)
      ' AND (fallback_code_id IS NULL OR fallback_code_id IN (SELECT id FROM pairing_codes))' +
      ' AND (org_id IS NULL OR org_id IN (SELECT id FROM organizations))',
  },
  {
    table: 'password_resets',
    restoreWhere:
      'user_id IN (SELECT id FROM users) AND (requested_by IS NULL OR requested_by IN (SELECT id FROM users))',
  },
  {
    table: 'forge_repo_lists',
    restoreWhere: 'user_id IN (SELECT id FROM users) AND workstation_id IN (SELECT id FROM workstations)',
  },
  {
    table: 'repo_pr_requests',
    restoreWhere:
      'repo_id IN (SELECT id FROM project_repos) AND workstation_id IN (SELECT id FROM workstations)',
  },
  // the latest read of a repository for a Ship release proposal (release prep 2/4): operational, refreshed on demand
  { table: 'repo_release_facts', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  // the last open pull request list request of a PR-only repository (migration 2900): operational, refreshed by polling
  { table: 'pr_review_polls', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  {
    table: 'pr_review_requests',
    restoreWhere:
      'project_repo_id IN (SELECT id FROM project_repos) AND (pr_review_id IS NULL OR pr_review_id IN (SELECT id FROM pr_reviews))',
  },
  // the journey visits waiting on a PR review request (migration 3065): operational, after the requests they point at
  {
    table: 'pr_review_step_waits',
    restoreWhere:
      'request_id IN (SELECT id FROM pr_review_requests) AND project_id IN (SELECT id FROM projects)',
  },
  // the merge branch heads seen by the PR review merge trigger and schedule (migration 3064): operational
  { table: 'pr_review_branch_heads', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  // the open pull requests of a PR-only repository as last listed (migration 2970): operational, refreshed by polling
  { table: 'pr_open_changes', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  // The hard size check (migration 2990): the commit status wanted and posted per open pull request, and the repositories
  // that ever had one: operational, refreshed by polling.
  { table: 'pr_size_statuses', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  { table: 'pr_size_status_repos', restoreWhere: 'project_repo_id IN (SELECT id FROM project_repos)' },
  // Two-factor secrets and recovery codes are operational (they never enter the event log).
  // Which relay integrations a runner serves (migration 2751): operational, references a projection table.
  { table: 'relay_presence', restoreWhere: 'integration_id IN (SELECT id FROM relay_integrations)' },
  // Journey hook call log (migration 2840): metadata only, never a payload.
  {
    table: 'journey_hook_calls',
    restoreWhere: 'trigger_id IS NULL OR trigger_id IN (SELECT id FROM journey_hook_triggers)',
  },
  // Health of storage connections (migration 2810): reported by the runner, not an event.
  {
    table: 'storage_connection_health',
    restoreWhere: 'connection_id IN (SELECT id FROM storage_connections)',
  },
  {
    table: 'storage_requests',
    restoreWhere:
      'connection_id IN (SELECT id FROM storage_connections) AND user_id IN (SELECT id FROM users)',
  },
  // Submissions of public forms (migration 2830): references only, operational, not an event.
  // Runner-offline cases of public forms (migration 2850): the encrypted email must stay deletable, so not an event.
  { table: 'form_offline_requests', restoreWhere: 'org_id IN (SELECT id FROM organizations)' },
  { table: 'form_starts', restoreWhere: 'org_id IN (SELECT id FROM organizations)' },
  // The encrypted contact of a run started by a form (migration 3088): deleted when the run ends, so not an event.
  { table: 'journey_run_contacts', restoreWhere: 'org_id IN (SELECT id FROM organizations)' },
  { table: 'journey_message_limit_hits', restoreWhere: 'org_id IN (SELECT id FROM organizations)' },
  { table: 'user_totp', restoreWhere: 'user_id IN (SELECT id FROM users)' },
  { table: 'user_recovery_codes', restoreWhere: 'user_id IN (SELECT id FROM users)' },
  { table: 'login_challenges', restoreWhere: 'user_id IN (SELECT id FROM users)' },
  { table: 'runner_commands', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  // The runner's public key for the sudo password (migration 1370): announced in `hello`, not an event.
  { table: 'workstation_keys', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  // Local approval holds a runner reported (migration 3028): operational, not events.
  {
    table: 'workstation_holds',
    restoreWhere:
      'workstation_id IN (SELECT id FROM workstations) AND user_id IN (SELECT id FROM users) AND (card_id IS NULL OR card_id IN (SELECT id FROM cards))',
  },
  // Safety setting changes asked from the web (migration 3053): relayed to the runner and ended by its answer; not events.
  { table: 'workstation_safety_requests', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  // The Integrations page (migration 1870): facts the runner reported and short-lived requests; not events.
  { table: 'workstation_integrations', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  {
    table: 'integration_requests',
    restoreWhere: 'workstation_id IN (SELECT id FROM workstations) AND user_id IN (SELECT id FROM users)',
  },
  { table: 'runner_token_rotations', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  {
    table: 'workstation_repos',
    restoreWhere:
      'workstation_id IN (SELECT id FROM workstations) AND project_repo_id IN (SELECT id FROM project_repos)',
  },
  {
    table: 'workstation_broken_repos',
    restoreWhere:
      'workstation_id IN (SELECT id FROM workstations) AND project_repo_id IN (SELECT id FROM project_repos)',
  },
  // Where a working branch stands against origin (migration 1860): reported by the runner, not an event.
  {
    table: 'repo_sync_status',
    restoreWhere:
      'workstation_id IN (SELECT id FROM workstations) AND project_repo_id IN (SELECT id FROM project_repos)',
  },
  // Run environments (migration 1900): process state reported by the runner, not an event; and what a runner announced.
  {
    table: 'run_environments',
    restoreWhere:
      'project_id IN (SELECT id FROM projects) AND workstation_id IN (SELECT id FROM workstations)',
  },
  { table: 'workstation_capabilities', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  // Every clone a runner reported (migration 1640): operational, replaced on each report.
  { table: 'workstation_repo_catalog', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
  // Written by the runner's rpc, not a projection (migration 1300), but it references `projects`: the CASCADE below empties it.
  { table: 'transcripts', restoreWhere: 'project_id IN (SELECT id FROM projects)' },
  {
    table: 'workstation_vaults',
    restoreWhere: 'workstation_id IN (SELECT id FROM workstations) AND vault_id IN (SELECT id FROM vaults)',
  },
  // Project plan drafts (migration 3049): the user's draft and edits until "Start the project"; kept over a rebuild.
  {
    table: 'project_plan_drafts',
    restoreWhere: 'org_id IN (SELECT id FROM organizations) AND user_id IN (SELECT id FROM users)',
  },
  // App drafts (migration 3085): the user's draft, answers and reserved ids until "Make it live"; kept over a rebuild.
  {
    table: 'app_drafts',
    restoreWhere: 'org_id IN (SELECT id FROM organizations) AND user_id IN (SELECT id FROM users)',
  },
  // Web-game uploads (migration 3087): the uploader's checked files until a project uses them; kept over a rebuild.
  {
    table: 'game_uploads',
    restoreWhere: 'org_id IN (SELECT id FROM organizations) AND user_id IN (SELECT id FROM users)',
  },
  { table: 'game_upload_parts', restoreWhere: 'upload_id IN (SELECT id FROM game_uploads)' },
  // Which project was started from which game of an upload (migration 3088).
  { table: 'game_upload_projects', restoreWhere: 'upload_id IN (SELECT id FROM game_uploads)' },
  // The file line of a project made from a game: its versions (migration 3089).
  { table: 'game_file_versions', restoreWhere: 'org_id IN (SELECT id FROM organizations)' },
  // What a runner found when it read a repository (migration 3052): operational, written by the runner's answer.
  {
    table: 'repo_inspections',
    restoreWhere:
      'org_id IN (SELECT id FROM organizations) AND user_id IN (SELECT id FROM users) AND workstation_id IN (SELECT id FROM workstations)',
  },
];

/**
 * Tables that `TRUNCATE ... CASCADE` of the projection tables would empty (direct or indirect foreign keys) and that
 * neither are projections nor are saved in `SAVED`. Must be empty: a table listed here would lose its rows on a rebuild.
 */
export async function unsavedCascadeTargets(db: Queryable, extra: PreservedTable[] = []): Promise<string[]> {
  const known = [...PROJECTION_TABLES, ...SAVED.map((s) => s.table), ...extra.map((s) => s.table)];
  const found = await rows<{ t: string }>(
    db,
    `WITH RECURSIVE dep(oid) AS (
       SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
       UNION
       SELECT k.conrelid FROM pg_constraint k JOIN dep ON k.confrelid = dep.oid WHERE k.contype = 'f'
     )
     SELECT oid::regclass::text AS t FROM dep WHERE NOT (oid::regclass::text = ANY($2)) ORDER BY 1`,
    [PROJECTION_TABLES, known],
  );
  return found.map((r) => r.t);
}

/** A sequence owned by a column of a saved table (serial, bigserial or identity), with where it stood before the rebuild. */
export interface OwnedSequence {
  table: string;
  column: string;
  sequence: string; // regclass text, quoted where needed
  increment: string; // bigint as text
  min: string;
  nextBefore: string; // the value the next nextval() would have returned before the TRUNCATE
}

/** The sequences owned by columns of `tables` (pg_depend: 'a' = serial / OWNED BY, 'i' = identity), from the catalogue. */
export async function ownedSequences(db: Queryable, tables: string[]): Promise<OwnedSequence[]> {
  const found = await rows<{
    table: string;
    column: string;
    sequence: string;
    increment: string;
    min: string;
  }>(
    db,
    `SELECT c.relname AS "table", a.attname AS "column", s.oid::regclass::text AS sequence,
            sq.seqincrement::text AS increment, sq.seqmin::text AS min
       FROM pg_class c
       JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid AND d.refobjsubid > 0
                       AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       JOIN pg_sequence sq ON sq.seqrelid = s.oid
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
      ORDER BY 1, 2`,
    [tables],
  );
  const out: OwnedSequence[] = [];
  for (const f of found) {
    const st = (
      await rows<{ last: string; called: boolean }>(
        db,
        `SELECT last_value::text AS last, is_called AS called FROM ${f.sequence}`,
      )
    )[0];
    if (!st) continue;
    const nextBefore = st.called ? (BigInt(st.last) + BigInt(f.increment)).toString() : st.last;
    out.push({ ...f, nextBefore });
  }
  return out;
}

/** How the restore puts a saved row back over a row the replay wrote: the primary key and the other columns. */
export interface RestoreKey {
  table: string;
  constraint: string; // the primary-key constraint
  keyColumns: string[]; // the primary-key columns, in key order
  columns: string[]; // non-key, non-generated, in attnum order
}

/** The restore keys of `tables`, from the catalogue. A table without a primary key is missing from the map. */
export async function restoreKeys(db: Queryable, tables: string[]): Promise<Map<string, RestoreKey>> {
  const found = await rows<RestoreKey>(
    db,
    `SELECT c.relname AS "table", k.conname AS "constraint",
            ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, o)
                    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.n
                   ORDER BY u.o) AS "keyColumns",
            ARRAY(SELECT a.attname::text FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
                     AND NOT (a.attnum = ANY (k.conkey))
                   ORDER BY a.attnum) AS columns
       FROM pg_class c JOIN pg_constraint k ON k.conrelid = c.oid AND k.contype = 'p'
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
    [tables],
  );
  return new Map(found.map((r) => [r.table, r]));
}

/** What the restore did to one saved table, where it did anything. */
export interface RestoreReport {
  table: string;
  overwritten: number; // rows the replay wrote with a saved key: the saved row won
  pruned: number; // rows only the replay wrote whose parent is gone (restoreWhere not true)
}

/**
 * Puts the saved rows of one table back after the replay. A row the replay wrote with the same primary key is
 * overwritten by the saved row in every column (an upsert, never a delete: saved tables have CASCADE / SET NULL
 * children). Then rows only the replay wrote whose parent is gone (`restoreWhere` not true) are pruned.
 */
async function restoreSavedTable(
  tx: Queryable,
  s: { table: string; restoreWhere: string },
  k: RestoreKey,
): Promise<RestoreReport> {
  const keyList = k.keyColumns.map((c) => `"${c}"`).join(', ');
  const hit = await rows<{ n: string }>(
    tx,
    `SELECT count(*)::text AS n FROM ${s.table}
      WHERE (${keyList}) IN (SELECT ${keyList} FROM _save_${s.table} WHERE ${s.restoreWhere})`,
  );
  const onConflict = k.columns.length
    ? `DO UPDATE SET ${k.columns.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
    : 'DO NOTHING';
  await exec(
    tx,
    `INSERT INTO ${s.table} SELECT * FROM _save_${s.table} WHERE ${s.restoreWhere}
     ON CONFLICT ON CONSTRAINT "${k.constraint}" ${onConflict}`,
  );
  const pruned = await exec(tx, `DELETE FROM ${s.table} WHERE (${s.restoreWhere}) IS NOT TRUE`);
  return { table: s.table, overwritten: Number(hit[0]?.n ?? 0), pruned };
}

/** After the restore: every owned sequence's next value is past the restored rows and never behind where it was. */
export async function resyncSequences(db: Queryable, owned: OwnedSequence[]): Promise<void> {
  for (const o of owned) {
    if (BigInt(o.increment) <= 0n) continue; // descending sequences: none exist; left untouched
    await exec(
      db,
      `SELECT setval($1::regclass, GREATEST($2::bigint, COALESCE((SELECT max("${o.column}") FROM "${o.table}"), 0)::bigint + 1, $3::bigint), false)`,
      [o.sequence, o.nextBefore, o.min],
    );
  }
}

/**
 * Truncates every projection table and replays all events in seq order (batches of 1000) inside one transaction
 * (docs/ARCHITECTURE.md section 3.3). Operational data (sessions, pairing codes, runner command queue, presence,
 * heartbeats, shift progress, password resets, and whatever extensions register: billing, support) is preserved; live leases are carried over (a claim unknown before the rebuild gets `now + 1h`).
 */
export async function rebuildProjections(
  pool: Pool,
  store: PgEventStore,
  now: Date = new Date(),
): Promise<{ events: number; restore: RestoreReport[] }> {
  return withTx(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(7311)'); // no appends while rebuilding
    // Refuse before anything is lost: CASCADE would silently empty an operational table nobody thought to save.
    const saved = [...SAVED, ...store.extraSaved];
    const unsaved = await unsavedCascadeTargets(tx, store.extraSaved);
    if (unsaved.length > 0)
      throw new Error(
        `projection rebuild would empty operational tables that are not saved: ${unsaved.join(', ')} (add them to SAVED in projections/rebuild.ts)`,
      );
    // The restore upserts on the primary key, so a saved table without one cannot be put back over replayed rows.
    const keys = await restoreKeys(
      tx,
      saved.map((s) => s.table),
    );
    const keyless = saved.filter((s) => !keys.has(s.table)).map((s) => s.table);
    if (keyless.length > 0)
      throw new Error(
        `projection rebuild cannot restore saved tables without a primary key: ${keyless.join(', ')}`,
      );
    for (const s of saved)
      await exec(tx, `CREATE TEMP TABLE _save_${s.table} ON COMMIT DROP AS SELECT * FROM ${s.table}`);
    await exec(
      tx,
      'CREATE TEMP TABLE _save_users ON COMMIT DROP AS SELECT id, last_login_at, last_org_id, tour_status, tour_step, setup_start_seen_at FROM users',
    );
    // Columns of workstations the runner reports (not events), among them the safety settings it last reported (migration 3053)
    // and the install kind it gave at hello (migration 3083).
    await exec(
      tx,
      'CREATE TEMP TABLE _save_ws ON COMMIT DROP AS SELECT id, connected, last_seen_at, runtimes, hostname, platform, runner_version, runner_build, runner_build_stamp, runner_update, runner_update_check, runner_install, runner_instance, runner_short_cli, org_folders, org_folder_errors, org_folder_candidates, org_folders_checked_at, mcp_servers, mcp_servers_checked_at, toolchains, toolchains_checked_at, jira_status, jira_checked_at, claude_account_ensure, status_tokens, safety_state FROM workstations',
    );
    // Live claims keep the lease the heartbeats extended: replay alone would reset it to `claimed_at + 1h`, which
    // for a long shift is already in the past and would make the reaper release a claim that is still working.
    await exec(
      tx,
      'CREATE TEMP TABLE _save_leases ON COMMIT DROP AS SELECT id, claim_id, lease_expires_at FROM cards WHERE claim_id IS NOT NULL',
    );
    await exec(
      tx,
      'CREATE TEMP TABLE _save_shifts ON COMMIT DROP AS SELECT id, progress_tail, accepted_at, mcp_calls FROM shifts',
    );

    // The CASCADE below restarts the id sequences of saved tables too, but their rows come back with their ids.
    const sequences = await ownedSequences(
      tx,
      saved.map((s) => s.table),
    );
    await exec(tx, `TRUNCATE ${PROJECTION_TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);

    let after = 0n;
    let count = 0;
    for (;;) {
      const batch = await store.readAll(after, 1000);
      if (batch.length === 0) break;
      for (const e of batch) {
        await store.project(tx, e);
        after = e.seq;
        count++;
      }
    }

    // The saved row wins over a row the replay wrote with the same key (VaultSyncConflict writes workstation_vaults).
    const restore: RestoreReport[] = [];
    for (const s of saved) {
      const r = await restoreSavedTable(tx, s, keys.get(s.table)!);
      if (r.overwritten > 0 || r.pruned > 0) restore.push(r);
    }
    await resyncSequences(tx, sequences);
    await exec(
      tx,
      'UPDATE users u SET last_login_at = s.last_login_at, last_org_id = s.last_org_id FROM _save_users s WHERE u.id = s.id',
    );
    // Users who had the tour marked done by migration 1321 (before it had events) keep that; an event replayed above wins.
    await exec(
      tx,
      `UPDATE users u SET tour_status = s.tour_status, tour_step = s.tour_step FROM _save_users s
        WHERE u.id = s.id AND u.tour_status IS NULL AND s.tour_status IS NOT NULL`,
    );
    // Users marked seen by migration 3080 (before it had events) keep that; an event replayed above wins.
    await exec(
      tx,
      `UPDATE users u SET setup_start_seen_at = s.setup_start_seen_at FROM _save_users s
        WHERE u.id = s.id AND u.setup_start_seen_at IS NULL AND s.setup_start_seen_at IS NOT NULL`,
    );
    await exec(
      tx,
      `UPDATE workstations w SET connected = s.connected, last_seen_at = s.last_seen_at, runtimes = s.runtimes,
            hostname = s.hostname, platform = s.platform, runner_version = s.runner_version, runner_build = s.runner_build, runner_build_stamp = s.runner_build_stamp, runner_update = s.runner_update, runner_update_check = s.runner_update_check,
            runner_install = s.runner_install, runner_instance = s.runner_instance, runner_short_cli = s.runner_short_cli,
            org_folders = s.org_folders, org_folder_errors = s.org_folder_errors,
            org_folder_candidates = s.org_folder_candidates, org_folders_checked_at = s.org_folders_checked_at,
            mcp_servers = s.mcp_servers, mcp_servers_checked_at = s.mcp_servers_checked_at,
            toolchains = s.toolchains, toolchains_checked_at = s.toolchains_checked_at,
            jira_status = s.jira_status, jira_checked_at = s.jira_checked_at, claude_account_ensure = s.claude_account_ensure,
            status_tokens = s.status_tokens, safety_state = s.safety_state
         FROM _save_ws s WHERE w.id = s.id`,
    );
    await exec(
      tx,
      `UPDATE shifts x SET progress_tail = s.progress_tail, accepted_at = s.accepted_at, mcp_calls = s.mcp_calls FROM _save_shifts s WHERE x.id = s.id`,
    );
    await exec(
      tx,
      `UPDATE cards c SET lease_expires_at = s.lease_expires_at
         FROM _save_leases s WHERE c.id = s.id AND c.claim_id = s.claim_id`,
    );
    // A claim the saved copy does not know (made between the copy and the replay cannot happen under the lock;
    // this covers events appended by an older version): a fresh lease rather than an already-expired one.
    await exec(
      tx,
      `UPDATE cards SET lease_expires_at = $1
        WHERE claim_id IS NOT NULL AND (lease_expires_at IS NULL OR lease_expires_at < $1)
          AND id NOT IN (SELECT id FROM _save_leases)`,
      [new Date(now.getTime() + 3600_000)],
    );
    return { events: count, restore };
  });
}
