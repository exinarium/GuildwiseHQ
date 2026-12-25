import type { Workability } from '@aom/shared';
import { getStage } from '@aom/shared';
import { loadRole, loadWorkflowById } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { type Row, rows } from '../db/sql.ts';
import { eligibility, ONLINE_WINDOW_MS } from '../dispatcher/candidates.ts';
import { orderBuildsAhead } from '../dispatcher/dependencies.ts';
import { EndpointLoad } from '../dispatcher/endpoint-load.ts';
import { passedReviewSql, stackTopSql } from '../dispatcher/stack.ts';
import { shiftRouteOf } from '../workstations/model-route.ts';
import { dependencyWaits } from './dependency-wait.ts';

/** A queued card nobody free took for this long is reported as "waiting: everyone is busy" (shorter is plain queueing). */
const BUSY_REPORT_AFTER_MS = 10 * 60_000;

const OK: Workability = { ok: true };

/** The runner's latest rejection of a queued card (`cards.last_rejection`), as the board's warning. */
function rejected(r: { reason: string; detail: string; kind?: string }): Workability {
  const detail = r.detail.replace(/\s+/g, ' ').trim().slice(0, 300);
  return r.kind === 'branch'
    ? {
        ok: false,
        level: 'waiting',
        reason: `Last attempt failed: ${detail}. Fix the working branch in project settings.`,
        settings: 'repositories',
      }
    : { ok: false, level: 'waiting', reason: `Last attempt failed: ${detail}` };
}

/** Names `a`, `a and b`, `a, b and c`. */
const nameList = (names: string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/**
 * The dispatcher's own eligibility clauses (`eligibility()` in dispatcher/candidates.ts), evaluated for every hired
 * agent of each card's scope instead of for one bound agent. Per (card, agent) one boolean per clause.
 */
const AGENT_REFS = {
  id: 'a.id',
  orgId: 'a.org_id',
  allowedProjects: 'a.allowed_project_ids',
  roleKey: 'a.role_key',
  senior: `(a.seniority = 'senior')`,
  workstationId: 'ws.id',
  capabilities: `COALESCE((SELECT ARRAY(SELECT jsonb_array_elements_text(r->'capabilities'))
                             FROM jsonb_array_elements(ws.runtimes) r WHERE r->>'id' = a.runtime LIMIT 1), ARRAY[]::text[])`,
  riskTiers: `ARRAY(SELECT jsonb_array_elements_text(COALESCE(a.permissions->'riskTiers', '["small","large"]'::jsonb)))`,
};
const E = eligibility(AGENT_REFS);

const AGENTS_SQL = `
SELECT c.id AS card_id, a.id AS agent_id, ws.id AS workstation_id, ws.name AS workstation_name, a.name, a.capacity,
       a.runtime, a.model, a.org_id AS agent_org_id, ws.model_override AS ws_model_override, ws.runtimes AS ws_runtimes,
       (a.seniority = 'senior') AS is_senior,
       (${E.senior}) AS senior_ok, (${E.reviewGuard}) AS review_guard_ok, (${E.tier}) AS tier_ok,
       (${E.home}) AS home_ok, (${E.worktree}) AS worktree_ok, (${E.repo}) AS repo_ok, (${E.env}) AS env_ok,
       (${E.vault}) AS vault_ok, (${E.caps}) AS caps_ok, (${E.office}) AS office_ok, (${E.envReady}) AS env_ready,
       (ws.status = 'active' AND wu.status = 'active' AND ws.connected AND ws.last_seen_at > $2
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(ws.runtimes) r
                      WHERE r->>'id' = (CASE WHEN ws.model_override IS NOT NULL THEN 'claude-code' ELSE a.runtime END)
                        AND COALESCE((r->>'available')::boolean, false))) AS online,
       ((SELECT count(*) FROM cards x WHERE x.claimed_by_agent_id = a.id AND x.claim_id IS NOT NULL) >= a.capacity) AS busy
  FROM cards c
  JOIN projects p ON p.id = c.project_id
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
  JOIN agents a ON a.status = 'active' AND NOT a.is_devops AND ${E.role}
  JOIN workstations ws ON ws.id = a.workstation_id AND ${E.scope}
  JOIN users wu ON wu.id = ws.user_id
 WHERE c.id = ANY($1)
 ORDER BY a.hired_at, a.id`;

/**
 * For each open, unclaimed card (`queued`, no claim): could ANY agent ever take its current stage? Evaluated at read
 * time with the dispatcher's own eligibility clauses, so hiring, firing, role changes and claims show on the next read
 * (the web refetches the board and card on those events). Other cards are `ok`.
 */
export async function cardWorkability(ctx: Ctx, cards: Row[]): Promise<Map<string, Workability>> {
  const out = new Map<string, Workability>();
  const open = cards.filter((c) => c.status === 'queued' && !c.claim_id);
  if (open.length === 0) return out;
  const now = ctx.clock.now();
  const agentRows = await rows(ctx.pool, AGENTS_SQL, [
    open.map((c) => c.id),
    new Date(now.getTime() - ONLINE_WINDOW_MS),
  ]);
  const byCard = new Map<string, Row[]>();
  for (const r of agentRows) byCard.set(r.card_id, [...(byCard.get(r.card_id) ?? []), r]);

  // The local model endpoint limits, read once per call (only when some card is judged that far).
  let endpointLoad: Promise<EndpointLoad> | undefined;
  const endpoints = () => {
    endpointLoad ??= EndpointLoad.load(ctx.pool, [
      ...new Set(agentRows.map((r) => r.workstation_id as string)),
    ]);
    return endpointLoad;
  };

  // Build ahead (stack.ts): the dependency a card at Build without a branch may be built on, once it passed review.
  const tops = new Map<string, { id: string; chain: string[]; passedReview: boolean; home: boolean }>();
  for (const t of await rows(
    ctx.pool,
    `SELECT c.id AS card_id, t.id, t.stack_chain, ${passedReviewSql('t')} AS passed, t.home_workstation_id IS NOT NULL AS home
       FROM cards c JOIN cards t ON t.id = ${stackTopSql('c')}
      WHERE c.id = ANY($1::uuid[]) AND c.stage = 'build' AND c.stack_base_card_id IS NULL
        AND c.worktree_path IS NULL AND c.worktree_card_id IS NULL`,
    [open.map((c) => c.id)],
  ))
    tops.set(t.card_id, { id: t.id, chain: t.stack_chain ?? [], passedReview: !!t.passed, home: !!t.home });

  // Cards that wait for a free test environment on their workstation (the limit is reached; test-environments.ts).
  const envWaits = new Map<string, Row>();
  for (const w of await rows(
    ctx.pool,
    `SELECT w.card_id, w.since, w.live, w.env_limit, ws.name AS ws_name, w.workstation_id
       FROM test_env_waits w JOIN workstations ws ON ws.id = w.workstation_id
      WHERE w.card_id = ANY($1::uuid[]) AND w.env_id IS NULL`,
    [open.map((c) => c.id)],
  ))
    envWaits.set(w.card_id, w);
  const holderNames = new Map<string, string[]>();
  for (const wsId of new Set([...envWaits.values()].map((w) => w.workstation_id as string)))
    holderNames.set(
      wsId,
      (
        await rows(
          ctx.pool,
          `SELECT c.ref, p.key FROM run_environments e LEFT JOIN cards c ON c.id = e.card_id
             JOIN projects p ON p.id = e.project_id
            WHERE e.workstation_id=$1 AND e.state NOT IN ('stopped','failed') ORDER BY e.created_at`,
          [wsId],
        )
      ).map((h) => (h.ref ? String(h.ref) : `a manual run of ${h.key}`)),
    );

  const roleNames = new Map<string, string>();
  const roleName = async (orgId: string, key: string): Promise<string> => {
    const k = `${orgId}/${key}`;
    if (!roleNames.has(k)) roleNames.set(k, (await loadRole(ctx.pool, orgId, key))?.definition.name ?? key);
    return roleNames.get(k) as string;
  };

  for (const c of open) {
    const envWait = envWaits.get(c.id);
    if (envWait) {
      const holders = holderNames.get(envWait.workstation_id) ?? [];
      out.set(c.id, {
        ok: false,
        level: 'waiting',
        reason: `Waits for a free test environment: ${envWait.ws_name} runs ${envWait.live} of ${envWait.env_limit}${holders.length ? ` (${nameList(holders)})` : ''}. It starts by itself when one stops.`,
        envWait: {
          since: new Date(envWait.since).toISOString(),
          workstation: envWait.ws_name,
          live: Number(envWait.live),
          limit: Number(envWait.env_limit),
          holders,
        },
      });
      continue;
    }
    const wf = await loadWorkflowById(ctx.pool, c.workflow_version_id);
    const stage = wf ? getStage(wf.definition, c.stage) : undefined;
    if (!stage || stage.kind !== 'agent' || !stage.claimRole) continue; // a manual or terminal stage: nobody claims it
    const project = (await rows(ctx.pool, 'SELECT status FROM projects WHERE id=$1', [c.project_id]))[0];
    if (project?.status !== 'active') continue;
    // An order holds it: nothing moves until the prerequisite lands or the order is removed, whoever is hired. This is
    // reported blocked (the order is the reason); it moves on its own once the prerequisite lands or the order is removed.
    // An 'only the order' prerequisite holds only at Finalize: the card is built, reviewed and tested ahead of it (on a
    // workflow that can build ahead; elsewhere it acts as 'needs the code').
    const buildsAhead = !!wf && orderBuildsAhead(wf.definition);
    // What it waits for and since when (queries/dependency-wait.ts: the dispatcher's own rules), also a stacked card that
    // waits for its base card's review or an update, and a card whose dependency was cancelled (Ada decides).
    const wait = (
      await dependencyWaits(
        ctx.pool,
        [{ ...c, claimRole: stage.claimRole, buildsAhead }],
        new Map([[c.id, tops.get(c.id) ?? null]]),
        now,
      )
    ).get(c.id);
    if (wait) {
      out.set(c.id, {
        ok: false,
        level: 'blocked',
        reason: wait.reason,
        waitsFor: wait.on.map((l) => l.ref),
        dependencyWait: wait,
      });
      continue;
    }
    const verdict = await judge(c, stage, byCard.get(c.id) ?? [], now);
    // Someone could take it, but the runner turned the last attempt away: say why (it is the more useful news).
    if (verdict.level !== 'blocked' && c.last_rejection) out.set(c.id, rejected(c.last_rejection));
    else if (!verdict.ok) out.set(c.id, verdict);
    else out.set(c.id, OK);
  }
  return out;

  async function judge(
    c: Row,
    st: NonNullable<ReturnType<typeof getStage>>,
    agents: Row[],
    nowDate: Date,
  ): Promise<Workability> {
    // A tests-only card's build stage is worked by the tester (dispatcher `stageRoleSql`).
    const roleKey =
      st.claimRole === 'builder' && c.investigation?.testsOnly === true ? 'tester' : (st.claimRole as string);
    const role = await roleName(c.org_id, roleKey);
    const roleLower = role.toLowerCase();
    const seniorWord = st.seniorOnly ? 'senior ' : '';
    const hire = {
      roleKey,
      ...(st.seniorOnly ? { seniority: 'senior' as const } : {}),
    };
    const blocked = (reason: string): Workability => ({
      ok: false,
      level: 'blocked',
      reason: `Not workable: ${reason}`,
      hire,
    });
    const waiting = (reason: string): Workability => ({
      ok: false,
      level: 'waiting',
      reason: `Waiting: ${reason}`,
    });
    const tier = (c.risk_tier ?? 'small') as 'small' | 'large';

    // 1. Is anybody hired for this stage at all?
    if (agents.length === 0)
      return blocked(
        `no ${roleLower} is hired for this project, and the ${c.stage} stage needs one. Hire a ${seniorWord}${roleLower}.`,
      );
    // 2. Seniority.
    const senior = agents.filter((a) => a.senior_ok);
    if (senior.length === 0)
      return blocked(
        `this stage needs a senior ${roleLower}, but only junior ones are hired (${nameList(agents.map((a) => a.name))}). Hire a senior ${roleLower}.`,
      );
    // 3. Risk tiers the agents accept.
    const tierOk = senior.filter((a) => a.tier_ok);
    if (tierOk.length === 0)
      return blocked(
        `no ${seniorWord}${roleLower} accepts ${c.risk_tier} changes (their risk tiers exclude it). Hire one or widen an agent's risk tiers.`,
      );
    // 4. The review guard (review stages only; a build stage never turns a builder away for having worked the card):
    // the builder never reviews their own work, and a second review is by someone else.
    const required = st.approvals?.[tier] ?? 1;
    const needed = Math.max(1, required - Number(c.review_approvals ?? 0));
    const free = tierOk.filter((a) => a.review_guard_ok);
    if (free.length < needed) {
      const guarded = tierOk.filter((a) => !a.review_guard_ok);
      const others = nameList(guarded.map((a) => a.name));
      const builtByThem = guarded.some((a) => a.agent_id === c.original_builder_agent_id);
      let why: string;
      if (required > 1 && Number(c.review_approvals ?? 0) > 0)
        why = `this ${tier} change needs a second ${seniorWord}${roleLower} other than ${others}. Hire another ${seniorWord}${roleLower}.`;
      else if (required > 1)
        why = `this ${tier} change needs ${required} different ${seniorWord}${roleLower}s${builtByThem ? ' (and not its builder)' : ''}, but only ${nameList(tierOk.map((a) => a.name))} can take it. Hire another ${seniorWord}${roleLower}.`;
      else if (builtByThem)
        why = `the only ${seniorWord}${roleLower} (${others}) built this card and cannot review their own work. Hire another ${seniorWord}${roleLower}.`;
      else
        why = `every eligible ${seniorWord}${roleLower} (${others}) built or already reviewed this card, and nobody reviews their own work. Hire another ${seniorWord}${roleLower}.`;
      return blocked(why);
    }
    // From here on someone is hired who could take it: the rest is where they are and whether they are up.
    // 5. Placement: the card's repo, vault, worktree home and capabilities on some eligible agent's workstation.
    const placed = free.filter(
      (a) =>
        a.home_ok &&
        a.worktree_ok &&
        a.repo_ok &&
        a.env_ok &&
        a.vault_ok &&
        a.caps_ok &&
        a.env_ready &&
        a.office_ok,
    );
    if (placed.length === 0) return waiting(await placementReason(c, free, roleLower));
    // 6. Online.
    const online = placed.filter((a) => a.online);
    if (online.length === 0) {
      const names = placed.map((a) => `${role} ${a.name}`);
      return waiting(
        placed.length <= 3
          ? `${nameList(names)} ${placed.length === 1 ? 'is' : 'are'} offline.`
          : `all ${placed.length} eligible ${roleLower}s are offline.`,
      );
    }
    // 6b. A local model endpoint at its limit: every free agent would run on an endpoint that already runs as many shifts as its
    // owner allows. Said at once (a held card is not a short queue), and the card stays queued.
    const notBusy = online.filter((a) => !a.busy);
    if (notBusy.length > 0) {
      const load = await endpoints();
      const held = notBusy.map((a) => {
        // the same route the start computes: the workstation switch, a reachable card choice, or the agent's own model
        const route = shiftRouteOf(
          {
            runtime: a.runtime,
            model: a.model,
            runtimes: a.ws_runtimes ?? [],
            org_id: a.agent_org_id ?? null,
            ws_model_override: a.ws_model_override,
          },
          c.model_override ?? null,
          now,
        );
        const ident = {
          ...route,
          accountKey: 'main',
          orgId: a.agent_org_id as string,
        };
        const e = load.held(a.workstation_id, ident) ? load.endpointOf(a.workstation_id, ident) : null;
        return e ? { a, e } : null;
      });
      const first = held[0];
      if (first && held.every((h) => h)) {
        const holders = load.holders(first.a.workstation_id, first.e.endpoint);
        const using = holders.length
          ? `, and ${nameList(holders.map((h) => (h.ref ? `${h.ref} (${h.agent})` : h.agent)))} ${holders.length === 1 ? 'is' : 'are'} using it`
          : '';
        return waiting(
          `the local model endpoint ${first.e.endpoint} on ${first.a.workstation_name} runs ${first.e.limit} shift${first.e.limit === 1 ? '' : 's'} at a time (its limit)${using}. Raise the limit under Workstations, Model providers, Local model endpoints.`,
        );
      }
    }
    // 7. Busy (reported only after a while: a short queue is normal).
    if (
      online.every((a) => a.busy) &&
      c.queued_at &&
      nowDate.getTime() - new Date(c.queued_at).getTime() > BUSY_REPORT_AFTER_MS
    )
      return waiting(
        `${nameList(online.map((a) => a.name))} ${online.length === 1 ? 'is' : 'are'} busy with other work.`,
      );
    return OK;
  }

  async function placementReason(c: Row, free: Row[], roleLower: string): Promise<string> {
    const allFail = (key: string) => free.every((a) => !a[key]);
    if (allFail('office_ok'))
      return `every eligible ${roleLower} works on a workstation that does office work only, and this stage needs code, files or a shell. Hire one on a workstation with the Linux feature.`;
    if (allFail('home_ok')) {
      const ws = (
        await rows(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [c.home_workstation_id])
      )[0];
      return `the card's worktree lives on workstation ${ws?.name ?? 'another machine'}, which has no eligible ${roleLower}.`;
    }
    if (allFail('worktree_ok'))
      return `the card shares the worktree of another card, whose workstation has no eligible ${roleLower}.`;
    if (allFail('repo_ok')) {
      const repo = (await rows(ctx.pool, 'SELECT name FROM project_repos WHERE id=$1', [c.repo_id]))[0];
      // a clone on an eligible workstation where git fails is named, instead of the generic "holds repo"
      const broken = await rows(
        ctx.pool,
        `SELECT w.name, b.error FROM workstation_broken_repos b JOIN workstations w ON w.id = b.workstation_id
          WHERE b.project_repo_id = $1 AND b.workstation_id = ANY($2::uuid[])
          ORDER BY b.reported_at DESC, w.name`,
        [c.repo_id, free.map((a) => a.workstation_id)],
      );
      if (broken[0]) {
        const more = new Set(broken.map((b) => b.name)).size - 1;
        return `the clone of ${repo?.name ?? 'the repository'} on ${broken[0].name} is broken: ${broken[0].error}${
          more > 0 ? ` (and on ${more} more workstation${more === 1 ? '' : 's'})` : ''
        }.`;
      }
      return `no workstation with an eligible ${roleLower} holds repo ${repo?.name ?? 'of this card'}.`;
    }
    if (allFail('env_ok')) {
      const env = (
        await rows(
          ctx.pool,
          `SELECT pe.state, pe.summary, w.name FROM project_environments pe JOIN workstations w ON w.id = pe.workstation_id
            WHERE pe.project_id=$1 AND pe.state <> 'ready'
              AND pe.workstation_id = ANY($2::uuid[]) ORDER BY pe.updated_at DESC`,
          [c.project_id, free.map((a) => a.workstation_id)],
        )
      )[0];
      return `the development environment on ${env?.name ?? 'the workstation'} is not ready (${
        env?.state === 'preparing'
          ? 'the DevOps engineer is setting it up'
          : (env?.summary ?? 'see Project settings, Repositories')
      }).`;
    }
    if (allFail('vault_ok')) return `no workstation with an eligible ${roleLower} holds the project's vault.`;
    if (allFail('env_ready')) {
      const e = (
        await rows(
          ctx.pool,
          `SELECT state, activity FROM run_environments WHERE card_id=$1 AND purpose='test' AND verdict_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
          [c.id],
        )
      )[0];
      return e
        ? `starting its test environment (${e.activity ?? e.state}).`
        : 'its test environment has not been started yet (the card waits for a workstation that can start it).';
    }
    if (allFail('caps_ok'))
      return `no eligible ${roleLower} has the capabilities this card needs (${(c.required_capabilities ?? []).join(', ')}).`;
    return `no workstation can host this card for an eligible ${roleLower}.`;
  }
}
