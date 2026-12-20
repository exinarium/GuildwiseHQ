# GWP-410: the always-on security bullet points to a help article that does not exist

## Question

The landing-page assistant's always-on text (`apps/server/src/assistant/pack/index.md`) tells visitors that sign-in
locks, Confirm it's you, two-factor recovery and workstation approvals are in the "Security and safety settings" help
topic. That title belongs to an assistant-only topic (`docs/assistant/topics/security.md`) with no in-app help article.
Reword the bullet (option A) or add a help article (option B), and leave no other dangling help reference in the
always-on text.

## Findings

1. `index.md` is generated, not hand-written. `buildIndexPack` in `apps/server/src/assistant/pack-builder.ts` builds it
   from `docs/assistant/product-facts.md` (everything from the first `## ` heading on) and a `<help_topics>` list with
   one line per topic: `- <title>: <summary clipped to 140 chars>`. The topic chunks in `pack/topics/*.md` come from
   the same articles. A test (`is up to date`) and `packDrift` fail when the committed pack is stale.
2. The bullet's source is `docs/assistant/product-facts.md`, line 79, the last bullet of
   `## Security and hosting (say only this)`. It was added in GWP-331, when the old `## Security (1.10.0)` section moved
   to the assistant-only topic.
3. The `<help_topics>` list has the same problem in a second place. `readArticles` reads both
   `apps/web/src/help/articles/*.md` and `docs/assistant/topics/*.md`. The fixed header of the list says "The in-app
   help articles.", so two assistant-only topics are presented as in-app articles:
   - `- Security and safety settings: Security since 1.10.0: ...` (from `docs/assistant/topics/security.md`)
   - `- Pricing: What Guildwise HQ costs: ...` (from `docs/assistant/topics/pricing.md`)

   Pricing is the same kind of issue in the same file, so the card says to fix it here.
4. Topic selection (`topics.ts`) scores only the chunk files in `pack/topics/` (title, summary, headings, text). It
   never reads the `<help_topics>` list. `index.md` goes into the system prompt only (`prompt.ts`,
   `publicSystemText`). So rewording the list header and the index lines does **not** change which topics are
   attached. Changing the assistant-only topic's **title or summary** would change scoring (title weight 5, summary
   weight 3), so leave the front matter alone.
5. Existing in-app articles cover every item the bullet names:

   | Item in the bullet | In-app article (title) | Section |
   |---|---|---|
   | Sign-in locks | Account security (`account-security.md`) | `#lockout` |
   | Confirm it's you | Account security | `#confirm` |
   | Two-factor recovery | Two-factor login (`two-factor.md`) | `#recovery-codes`, `#recover-by-email` |
   | Workstation approvals | Workstations and the installer (`workstations-and-installer.md`) | `#approvals`, `#approvals-page` |
   | (server security settings, real UI) | Account security | `#enforcement`, `#security-page`: Platform > Security > Security settings (`PlatformSecurity.tsx`, tab "Security settings") |

6. The other pages the always-on facts refer to all exist. `/privacy`, `/terms`, `/contact`, `/signup` and `/login`
   are landing-site pages (Guildwise Cloud web, `landing/SiteChrome.tsx`, `pages/Signup.tsx`). `/blog` and
   `/blog/rss.xml` are served by `apps/server/src/routes/blog-public.ts`. `docs/DEPLOY.md`, `CONTRIBUTING.md` and
   `LICENSE` are in the repository. No other quoted help-topic or help-article reference appears in
   `product-facts.md`.
7. At the base commit the pack is in sync: `node --experimental-strip-types --no-warnings
   apps/server/scripts/build-assistant-pack.ts --check` prints `assistant-pack: up to date`.

## Options

| | Option A: reword | Option B: add a help article |
|---|---|---|
| Fixes the bullet | Yes. It names three articles that exist. | Yes, if the new title is "Security and safety settings". |
| Fixes the `<help_topics>` list | Needs the list marking (below) | Still lists Pricing as an in-app article, so the marking is needed anyway |
| Content risk | None. Text only. | A new end-user article that mostly repeats `account-security.md` and `workstations-and-installer.md`. A self-hosted server's Help centre would show it. GWP-331 already rejected putting this curated summary in the in-app help. |
| Effect on topic selection | None | One more chunk (46). It competes with account-security, two-factor and workstations for security questions. |
| Size | About 3 lines of facts, about 6 lines of builder output wording, 1 test | New article, help listing, parser tests, the length-45 test, retrieval tests |

**Recommendation: option A.** The card prefers it. Every fact in the bullet already has a user-facing article. Option B
would duplicate help content and change retrieval.

## Design (option A)

### 1. `docs/assistant/product-facts.md` (source of the bullet)

Replace the last bullet of `## Security and hosting (say only this)`:

```diff
-- Platform administrators cannot read an organization's projects, cards, workstations, secrets or vaults. Sign-in locks, Confirm it's you, two-factor recovery and workstation approvals are in the "Security and safety settings" help topic.
+- Platform administrators cannot read an organization's projects, cards, workstations, secrets or vaults. Sign-in locks and Confirm it's you are in the "Account security" help article, two-factor recovery in the "Two-factor login" help article, and workstation approvals in the "Workstations and the installer" help article.
```

The meaning stays the same. It is the same trust fact and names the same four items, now pointing at articles that
exist. It makes no new claim about certification. The "What the assistant does not do" bullet stays as it is. Use the
exact titles from the articles' front matter, because the test below matches them.

### 2. `apps/server/src/assistant/pack-builder.ts`: mark assistant-only topics in the index

This changes only the output wording. Topic selection, chunk files, parsing and drift logic stay the same.

```ts
/** A help topic in the pack: an in-app help article, or a topic only the assistant has (docs/assistant/topics). */
export interface PackTopic extends Article {
  inApp: boolean;
}

export function readArticles(root: string = REPO_ROOT): PackTopic[] {
  const help = join(root, 'apps', 'web', 'src', 'help', 'articles');
  const dirs = [help, join(root, 'docs', 'assistant', 'topics')];
  return dirs
    .flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((f) => ({
          ...parseArticle(f.replace(/\.md$/, ''), readFileSync(join(dir, f), 'utf8')),
          inApp: dir === help,
        })),
    )
    .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
}
```

In `buildIndexPack`:

```ts
/** After the title of a topic that has no in-app help article. */
export const ASSISTANT_ONLY_MARK = '(assistant only)';
...
.map((a) => `- ${a.title}${a.inApp ? '' : ` ${ASSISTANT_ONLY_MARK}`}${a.summary ? `: ${clip(a.summary, SUMMARY_IN_INDEX)}` : ''}`)
...
`<help_topics>\nThe help topics. A line without a mark is an in-app help article; a line marked ${ASSISTANT_ONLY_MARK} is a topic only you have, with no in-app article, so never send a visitor to it as a help page. The ones that match the visitor's question are attached to their message as <relevant_help>; do not quote them as a manual.\n\n${topics}\n</help_topics>\n`
```

Exact wording is the builder's call, but it must say that marked lines are not in-app articles. `buildTopicChunk` and
`buildTopicFiles` stay as they are. `pack/topics/*.md` must not change; if any of them shows drift, something is wrong.

Leave alone: the front matter of `docs/assistant/topics/security.md` and `pricing.md` (title and summary feed topic
scoring), `topics.ts`, `prompt.ts`, `service.ts` and the build script.

### 3. Regenerate the pack

`pnpm --filter @aom/server assistant:pack` fails in the agent sandbox, because tsx cannot open its IPC pipe
(`listen EPERM ... tsx-*.pipe`). The same script runs under plain Node:

```
node --experimental-strip-types --no-warnings apps/server/scripts/build-assistant-pack.ts
node --experimental-strip-types --no-warnings apps/server/scripts/build-assistant-pack.ts --check   # -> "assistant-pack: up to date"
```

The only generated change you should see is in `apps/server/src/assistant/pack/index.md`: the security bullet, the
`<help_topics>` header, and the two marked lines (Pricing, Security and safety settings). Commit the sources and
`index.md` together.

### 4. Test: `apps/server/test/assistant-pack.test.ts`

Add a case in `describe('the assistant knowledge, split by topic')` and import `readArticles` and `ASSISTANT_ONLY_MARK`:

```ts
it('sends visitors only to help articles that exist: the facts name in-app articles, assistant-only topics are marked', () => {
  const index = buildIndexPack();
  const facts = index.slice(0, index.indexOf('<help_topics>'));
  const topics = readArticles();
  const inApp = new Set(topics.filter((t) => t.inApp).map((t) => t.title));
  const quoted = [...facts.matchAll(/"([^"]+)" help (?:article|topic)/g)].map((m) => m[1]);
  expect(quoted.length).toBeGreaterThan(0);
  for (const title of quoted) expect(inApp).toContain(title);
  for (const t of topics.filter((x) => !x.inApp)) {
    expect(facts).not.toContain(t.title); // e.g. "Security and safety settings"
    expect(index).toContain(`- ${t.title} ${ASSISTANT_ONLY_MARK}`);
  }
  for (const t of topics.filter((x) => x.inApp)) expect(index).not.toContain(`- ${t.title} ${ASSISTANT_ONLY_MARK}`);
});
```

Be careful with `expect(facts).not.toContain('Pricing')`. Check that the facts never use the bare word "Pricing" as a
title; they currently say "Cost". If a later facts edit makes that check too broad, narrow it to the quoted form
`"${t.title}"`.

The existing tests should still pass unchanged. The always-on size test (`< 6500` tokens) gains about 40 tokens. The
`toHaveLength(45)` test is unaffected because no topic is added. `index toContain t.title` still holds because the
titles are unchanged.

Running the tests: `vitest run test/assistant-pack.test.ts` in `apps/server` uses the server's global setup, which needs
the test Postgres on `127.0.0.1:5433`. In this sandbox the setup failed with `ECONNREFUSED`. Run it where the test
database is available (ask DevOps to start it if needed). The web help tests (`apps/web/src/test/help.test.tsx` and
`help-release-prep.test.tsx`) are not affected because no article changes, but run them as the card asks.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| index.md no longer refers to "Security and safety settings" as a help article | §1 removes it from the facts. §2 marks the help_topics line as assistant-only. §4 asserts both. |
| Option A: the bullet names existing articles, meaning unchanged | §1: three existing titles, same four items, no new claims |
| Option B | Not chosen (see Options) |
| Every referenced help article or page resolves | Finding 6 (pages); §4 asserts the quoted help titles are in-app articles; §2 stops the help_topics list from claiming the assistant-only topics are in-app articles (Pricing fixed too) |
| Pack regenerated and in sync | §3 (`--check` prints up to date). The test `is up to date` and `packDrift` pass. |
| Pack test and web help tests pass; no other topic or article changed | §4; `pack/topics/*` unchanged; no file under `apps/web/src/help/articles/` touched |
| Hand-off states the option | Option A: the card prefers it, every item already has an in-app article, and option B would duplicate help content and change topic retrieval |

## Risks

- **Reviewer reads §2 as "changing the pack builder".** It changes only the generated wording; that is needed because
  the header's claim ("The in-app help articles") is itself the dangling reference for the two assistant-only topics.
  Topic selection reads only the chunk files, which do not change.
- **The cache prefix changes once.** This happens on every pack rebuild and is expected.
- **Residual, out of scope.** `SYSTEM_RULES` in `prompt.ts` still says "the help topics list what the in-app help
  covers". The new index header qualifies this right where the list is, and the card forbids runtime changes, so leave
  it. It could be reworded in a later card.
- **No E2E spec change.**
