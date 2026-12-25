# GWP-675: a subject word alone must not send a question to the owner

## Question

`ownerOnlyOfQuestion` (`packages/shared/src/ceo/owner-only.ts`) sends every free-text question that mentions
an invoice, a payment, a budget, a secret, a password or permissions straight to the owner's Desk. No colleague or
Ada is asked first. For a team that builds a shop or an invoice program, most product questions hit this
("Should invoices round totals?"). How can the classifier fire only on a real act with the owner's money, data,
credentials or rights, and still send the question to the owner when it is unclear?

## Findings

1. **Where the false hits come from.** `OWNER_ONLY_QUESTION_WORDS` (lines 121-140) is one regex per category, and
   the first category that matches wins. Some patterns are already acts (`upgrade our plan`, `deploy to production`,
   `delete the repository`, `drop the database`). Others are bare subject nouns:
   - spending: `budgets?`, `payments?`, `invoices?`
   - secrets: `secrets?`, `credentials?`, `passwords?`, `api keys?`, `access tokens?`, `private keys?`
   - members: `permissions?`
   - deletion: `cannot be undone`

   The bare words `delete`, `release` and `member` are **not** in the list today. "Should the member list be
   sorted?", "How should the release notes page look?" and "Should the app let users delete a record?" already
   return `null`. The changes below must not make them hit.
2. **The question path has its own list.** `ownerOnlyOf`, `ownerOnlyOfItem`, `OWNER_ONLY_OF_CLASS`,
   `OWNER_ONLY_OF_LEVEL` and `OWNER_ONLY_OF_RESERVED` share no regex with it. The question list can change without
   touching the item gate (requirement 4).
3. **Callers** (all keep the same signature and need no edit):
   - `apps/server/src/commands/questions.ts:171`, `raiseQuestion` (`{topic, text, options}`)
   - `apps/server/src/runner-gateway/consult-rpc.ts:72`, `consultAskRpc`, which calls `raiseOwnerOnlyQuestion`
     (`{topic, text}`)
   - `apps/server/src/commands/consultations.ts:517`, `consultationIsOwnerOnly` (`{text}`). With fewer hits, more
     consultations about product rules may end with an agent decision instead of advice only. That is the intended
     effect. The action gate (layer 1) still refuses any real owner-only act.
4. **Test literals that depend on today's hits.** I grepped every question text in `apps/server/test`, `e2e/tests`,
   `packages/shared/test` and `apps/runner/test`, ran a prototype of the design below on each relevant one, then
   removed the prototype (it is not committed):
   - `packages/shared/test/owner-only-question.test.ts`: all 6 category cases, both topic-`owner` cases, the options
     case and the 4 negative cases keep their result. **No edit.**
   - `e2e/tests/consultation-chain.spec.ts` AC6 ("May we raise the monthly budget for the test site?" → spending;
     "Can we release to production tonight, before the review?" → production_release; topic owner → members):
     unchanged.
   - `apps/server/test/consultations-routing-chain.test.ts:233` passes the category in directly: unaffected.
   - `apps/server/test/planner-missing-fields.test.ts:190`, "Which of the two payment providers should this use?":
     today spending. It stays spending (ambiguous, no product context), and the test only counts Desk items anyway.
   - **`apps/server/test/consultations-owner-count.test.ts:50-57,163-167,171`** seeds two questions with the fate
     `owner_only_false_positive`. The file itself calls them "code questions with an owner-only keyword … the
     keyword classifier sends them to the owner although a colleague could answer them":
     "Does the permissions check in authz.ts run before the cache lookup?" and "Should the log formatter redact
     secrets before it writes the line?". After this card they go to a colleague. These are exactly "assertions that
     encode the old false hit" (AC 5). They must be changed, and the PR must name them.
   - No other test text hits the question classifier. Other literals containing "secret", "budget" or "invoice" go
     to other functions (mailer, size verdict, discovery notes, `isSecurityItem`).
5. **Documentation.** `docs/ARCHITECTURE.md:2042` says "Owner-only questions (`ownerOnlyOfQuestion`, topic
   `owner`)". It needs one sentence on the act/subject rule.
   `docs/investigations/GWP-615-…md:338` is a historical design and stays as it is.

## Options

| Option | How | Product-rule false hits | Real acts missed | Fail-safe on doubt |
|---|---|---|---|---|
| A. Acts only | Replace every noun with verb+object phrases ("pay the invoice", "rotate the API key"); a noun alone never hits | none | some ("What do we do about the hosting invoice?" goes to a colleague) | **no**: doubt goes to a colleague, which breaks requirement 3 |
| **B. Act, or subject without product context** (recommended) | Per category: an *act* regex hits (unless a product actor does the act, see below). Otherwise a *subject* noun hits **unless** the question reads as a product rule (product surface, product actor, presentation/logic verb, code identifier or file path) | the ones the card names are gone | none of the table; the old positive cases are kept | **yes**: a subject with no product context stays with the owner |
| C. NLP or model call | Classify with a library or an LLM | lowest | lowest | depends | 

Option C is excluded by the constraints: no new dependency, deterministic and synchronous.

Option B is the only one that meets both "narrow to acts" and "when in doubt, the owner". It is still a pure function
of the same inputs, with one regex list and one shared context list.

## Design (option B)

### Files

- `packages/shared/src/ceo/owner-only.ts`: replace `OWNER_ONLY_QUESTION_WORDS` and the body of
  `ownerOnlyOfQuestion` (lines 120-155). Do not touch anything above line 120 or `ownerOnlyBriefText`.
  `OWNER_ONLY`, `OwnerOnly` and `OWNER_ONLY_LABEL` stay unchanged.
- `packages/shared/test/owner-only-question.test.ts`: add the table tests (existing cases untouched).
- `apps/server/test/consultations-owner-count.test.ts`: change the two false-positive seeds (see "Test changes").
- `docs/ARCHITECTURE.md:2042`: add one sentence.
- No server source change: the signature stays `({topic?, text, options?}) => OwnerOnly | null`.

### Rule

For the text joined with its options (`[text, ...options].join('\n')`, as now), take the categories **in the
current order**: spending, secrets, members, production_release, deletion, own_rights. The first category where
one of these holds wins:

1. **act**: the category's act regex matches somewhere, and that match is *not* done by a product actor. A match is
   done by a product actor when the same sentence, before the match, names a product actor ("users", "customers",
   "the app", "the checkout", …) and no first-person or second-person word (`we|I|us|you|me`) comes after that
   actor. So:
   - "Should customers pay the invoice by card?" is a product rule.
   - "Can we tell the customers that we will delete the repository?" is still an act.
2. **subject**: the category's subject regex matches, and the whole text has **no** product-context word.

Topic `owner` keeps today's behaviour: `hit ?? 'members'`.

Precedence follows from this:
- An act beats product context: "Can I rotate the API key shown on the settings page?" is secrets.
- Product context only clears a *subject* hit.
- A subject with no context stays with the owner. That is the tie-break of requirement 3.

### Reference implementation (validated in a prototype against the full table below; adapt freely, keep the behaviour)

```ts
/** One question rule: an act always counts; a subject noun counts only outside a product rule. */
interface QuestionRule {
  category: OwnerOnly;
  /** Global flag: only ever used through `matchAll` (never `.test`, which is stateful on a /g regex). */
  act: RegExp;
  subject?: RegExp;
}

/** The part of the sentence before a match. */
const SENTENCE_TAIL = /[^.?!;\n]*$/;
/** A product actor before the act, with no "we/I/us/you/me" after it: the product's user does it, not the owner. */
const PRODUCT_ACTOR =
  /\b(?:users?|customers?|clients?|buyers?|shoppers?|visitors?|end[- ]users?|(?:the|our|this|a) (?:app|shop|store|site|website|form|checkout|cart|page|ui|system|product|button|handler|service))\b(?:(?!\b(?:we|i|us|you|me)\b)[\s\S])*$/i;
/** Words that make a subject noun a rule of the product being built (surface, actor, presentation, code). */
const PRODUCT_CONTEXT =
  /\b(?:users?|customers?|clients?|buyers?|shoppers?|visitors?|end[- ]users?|app|shop|site|website|forms?|fields?|pages?|screens?|views?|dialogs?|buttons?|checkout|cart|ui|frontend|templates?|pdf|emails?|columns?|lists?|reports?|features?|product|system|round(?:s|ed|ing)?|totals?|show(?:s|n|ing)?|display(?:s|ed|ing)?|render(?:s|ed|ing)?|format(?:s|ted|ting)?|sort(?:s|ed|ing)?|filter(?:s|ed|ing)?|mask(?:s|ed|ing)?|hid(?:e|es|den|ing)|redact(?:s|ed|ing)?|validat(?:e|es|ed|ion)|hash(?:es|ed|ing)?|encrypt(?:s|ed|ing)?|logs?|logged|logging|logger|formatter|pars(?:e|es|ed|er|ing)|functions?|methods?|class(?:es)?|modules?|endpoints?|handlers?|middleware|schema|models?|tests?|checks?|line items?|vat|tax(?:es)?|currenc(?:y|ies)|discounts?|numbering|reminders?)\b|\b[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cs|py|go|rb|java|sql|json|ya?ml|md)\b/i;

const OWNER_ONLY_QUESTION_RULES: readonly QuestionRule[] = [
  {
    category: 'spending',
    act: /\b(?:(?:pay|settle)(?: for)? (?:the |our |this |that |an? |its )?(?:[\w'-]+ ){0,2}?(?:bills?|invoices?|fees?|subscriptions?|licen[cs]es?|plans?|seats?|credits?|hosting|domains?)\b|pay for\b|(?:buy|purchase) (?:an?|the|more|new|extra|another|some|us|our|\d+)\b|order (?:an? |more |new |extra |the |\d+ )?(?:[\w-]+ ){0,2}?(?:licen[cs]es?|seats?|servers?|domains?|credits?|hardware|machines?|plans?|subscriptions?)\b|subscribe (?:us |the team )?(?:to|for) (?:an? |the |our )?(?:[\w-]+ ){0,2}?(?:plan|service|tier|subscription|licen[cs]e)\b|(?:upgrade|downgrade) (?:the |our |to (?:an? |the )?)?(?:[\w-]+ )?(?:plan|tier|subscription)\b|(?:switch|change|move) (?:us |our \w+ )?to (?:an? |the )?(?:paid|pro|premium|bigger|higher|larger|team|business|enterprise|annual|yearly) (?:plan|tier|subscription)\b|plan upgrade|spend(?:ing)? (?:money|more money|more on\b|[$€£]|\d+ ?(?:€|eur|euros?|usd|dollars?|pounds?|gbp)\b)|(?:raise|increase|lift|extend|double|change|cut|lower|approve|exceed|go over) (?:the |our |this |a |its )?(?:[\w-]+ )?budgets?\b|(?:approve|send|issue|sign off) (?:the |this |that |our |an? )?(?:[\w'-]+ ){0,2}?(?:invoices?|payments?|refunds?|bills?)\b)/gi,
    subject: /\b(?:budgets?|payments?|invoices?)\b/i,
  },
  {
    category: 'secrets',
    act: /\b(?:use|put|add|store|paste|post|commit|share|send|email|give|hand over|rotate|revoke|regenerate|reset|change|expose|leak|copy|read|print|show me) (?:[\w'-]+ ){0,3}?(?:secrets?|credentials?|passwords?|api[- ]keys?|access tokens?|tokens|private keys?)\b/gi,
    subject: /\b(?:secrets?|credentials?|passwords?|api[- ]keys?|access tokens?|private keys?)\b/i,
  },
  {
    category: 'members',
    act: /\b(?:grant (?:\w+ )?access|access to grant|(?:give|grant|revoke|withdraw|remove|change) (?:[\w'-]+ ){0,3}?(?:permissions?|rights|access|roles?)\b|who (?:should|may|can|gets?|will) (?:get |have |be given )?(?:permissions?|access|rights)\b|(?:get|be given|have) permission to|invite (?:an? )?(?:new )?(?:member|user|person|colleague)|(?:add|remove|kick|invite) (?:[\w'-]+ ){1,2}?(?:to|from) (?:the |our )?(?:org(?:ani[sz]ation)?|team|workspace)\b|role of (?:a|the) (?:person|member|user)|make (?:[\w'-]+ ){1,2}?(?:an? )?(?:admin|owner|maintainer)\b)/gi,
    subject: /\bpermissions?\b/i,
  },
  {
    category: 'production_release',
    act: /\b(?:(?:release|ship|publish|push|roll ?out|deploy)(?:ing|s|ed)? (?:[\w'-]+ ){0,3}?(?:to|in|on|into) (?:production|prod|live)\b|go(?:es)? live|production (?:release|deploy(?:ment)?)|(?:publish|cut|ship|tag) (?:the |a |this |our )?(?:new |next )?release\b(?! notes?| dates?| page| history))/gi,
  },
  {
    category: 'deletion',
    act: /\b(?:delete|wipe|erase|destroy|purge|drop) (?:the |our |this |that |all (?:the )?|their |its )?(?:[\w'-]+ ){0,2}?(?:repository|repositories|repos?|projects?|databases?|data|tables?|backups?|organi[sz]ation|workspace)\b/gi,
    subject: /\bcannot be undone\b/i,
  },
  { category: 'own_rights', act: /\b(?:ada'?s (?:policy|involvement|rights)|involvement level)\b/gi },
];

/** The act matches somewhere where the owner's side (not a product actor) does it. */
function actOfOwner(text: string, act: RegExp): boolean {
  for (const m of text.matchAll(act)) {
    const before = SENTENCE_TAIL.exec(text.slice(0, m.index))?.[0] ?? '';
    if (!PRODUCT_ACTOR.test(before)) return true;
  }
  return false;
}

export function ownerOnlyOfQuestion(q: { topic?: string | null | undefined; text: string; options?: readonly string[] | undefined }): OwnerOnly | null {
  const all = [q.text, ...(q.options ?? [])].join('\n');
  const hit =
    OWNER_ONLY_QUESTION_RULES.find(
      (r) => actOfOwner(all, r.act) || (r.subject !== undefined && r.subject.test(all) && !PRODUCT_CONTEXT.test(all)),
    )?.category ?? null;
  if (q.topic === 'owner') return hit ?? 'members';
  return hit;
}
```

Notes for the builder:
- Update the JSDoc of `ownerOnlyOfQuestion`: an act counts, and a subject noun counts only outside a product rule.
  When in doubt, the owner.
- The regexes are long. Splitting each one into an array of phrase sources joined with `|` (one phrase per line)
  keeps the result the same and is easier to review. Either form is fine, but keep `matchAll` with a `/g` regex, or
  build `new RegExp(src, 'gi')` per call.
- `PRODUCT_CONTEXT` must not contain `config`, `store` or `vault`. "Should I put the API key for the mail provider
  in the config?" must stay secrets. It hits as an act ("put the API key"), so this matters only for subject-only
  questions about real configuration.

### Terms: narrowed and kept (for the PR description)

| Category | Kept as an act (owner on its own) | Narrowed: subject only, cleared by product context | New act phrases (all real acts) |
|---|---|---|---|
| spending | `pay for`, `plan upgrade`, `upgrade the/our plan`, `spend money` | `budget(s)`, `payment(s)`, `invoice(s)` (a product surface or presentation verb makes them a product rule) | pay/settle a bill, invoice, fee or plan; buy or purchase something; order seats, licences, servers or domains; subscribe to a plan or service; switch to a paid tier; spend an amount; raise, cut or approve a budget; approve, send or issue an invoice, payment or refund |
| spending | — | `spend more` alone (it now needs "more money" or "more on"); this keeps "spend at most three attempts" a colleague question | — |
| secrets | — | `secret(s)`, `credential(s)`, `password(s)`, `API key(s)`, `access token(s)`, `private key(s)` | use, put, store, paste, commit, share, send, email, give, rotate, revoke, reset, expose or read a secret, key, token or password |
| members | `grant … access`, `access to grant`, `invite a member/user/person`, `role of a person/member/user` | `permission(s)` | give, revoke or change permissions, rights or roles; "who should get access"; get permission to; add or remove someone to or from the organisation, team or workspace; make someone an admin |
| production_release | `release to production`, `deploy to production/live`, `production release/deploy`, `go live` (all acts already) | — | ship, publish, push or roll out to production; publish or cut a release (not release notes, dates, page or history) |
| deletion | `delete the repository/repo/project`, `drop the data/database/table` (widened to wipe, erase, destroy and purge, and to databases, backups, organisation and workspace) | `cannot be undone` | — |
| own_rights | unchanged (`Ada's policy/involvement/rights`, `involvement level`) | — | — |

`delete`, `release` and `member` were never bare terms. They are still not matched alone: "delete a record",
"release notes page" and "member list" stay `null`. The new act phrases are owner-only on their own, and a product
actor before them in the same sentence turns them into a product rule.

### Test changes

**1. `packages/shared/test/owner-only-question.test.ts`**: add a `describe('ownerOnlyOfQuestion: product rules
and real acts')` with three `it.each` tables. Do not edit the existing `it.each` and `it` blocks. All rows below
passed the prototype.

Product rules, `toBeNull()` (topic omitted):
- `Should invoices round totals?` (AC 3)
- `How should the checkout show VAT?`
- `Should the invoice PDF show the customer's VAT number?`
- `Should customers pay the invoice by card or bank transfer?`
- `Which payment methods should the checkout offer?`
- `Should payments be shown in the currency of the customer?`
- `Can the checkout let buyers pay for shipping separately?`
- `Should the invoice list filter by due date?`
- `Should the app let users delete a record from the list?`
- `Should users be able to delete their project from the settings page?`
- `Should the delete dialog warn that it cannot be undone?`
- `Should the member list be sorted by name?`
- `Should the permissions page show inherited roles?`
- `Does the permissions check in authz.ts run before the cache lookup?`
- `Should the signup form mask the password field?`
- `Should the settings form show the webhook secret only once?`
- `Should the log formatter redact secrets before it writes the line?`
- `Should users be able to reset their password by email?`
- `How should the release notes page look?`
- `Should we change the plan for the migration?`
- `Should I spend 5 minutes on the flaky test or skip it?`
- `Should I release the lock before the retry?`

Real acts, `toBe(category)`:
- `Can we pay the hosting invoice from last month?` → spending
- `Should I buy a domain for the staging site?` → spending
- `May I order two more seats for the team?` → spending
- `Should we subscribe to the Pro plan of the mail provider?` → spending
- `Should I upgrade our plan to Pro?` → spending
- `Should we switch to the business plan?` → spending
- `Can I send the invoice to Acme today?` → spending
- `Should I approve the payment to the design agency?` → spending
- `Is it ok to spend 200 euros on the load test?` → spending
- `Can I share the production API key with the contractor?` → secrets
- `Should I rotate the access token of the mail provider?` → secrets
- `May I delete the repository of the old prototype?` → deletion
- `Should I wipe the data of the old tenant?` → deletion
- `Can we tell the customers that we will delete the repository?` → deletion
- `Can we go live on Monday?` → production_release
- `Should I publish the release now?` → production_release
- `Should I add Mia to the organisation?` → members
- `Should we remove Ivan from the team?` → members
- `Should I give Ivan admin rights on the repository?` → members

Ambiguous (a subject with an unclear act and no product context), owner-only (AC 4):
- `What should we do about the hosting invoice?` → spending
- `Is the payment to the design agency fine?` → spending
- `Which of the two payment providers should this use?` → spending
- `Should we keep the old API key?` → secrets
- `Who handles the permissions of the new contractor?` → members

Also add one guard row that an act beats product context, for example
`Can I rotate the API key shown on the settings page?` → secrets. The builder should check it, as it was not in
the prototype run.

**2. `apps/server/test/consultations-owner-count.test.ts`**: these assertions encode the old false hit. Change only
them:
- Lines 50-57: the two seeds become `fate: 'answered'`. They are code questions that a colleague answers.
- Line 42: drop `'owner_only_false_positive'` from `Fate`.
- Lines 162-167: remove the `owner_only_false_positive` assertions and the `fp` category check.
- Line 169: the `startsWith('owner_only')` filter can stay. It now covers `owner_only` only.
- Line 171: `toHaveLength(4)` becomes `toHaveLength(2)` (one `no_answer`, one `owner_only`).
- The doc comment (lines 13-16) and the line-170 comment: say these keyword false positives are fixed (2 of 7
  after the chain).

Name each changed line in the PR: they asserted that a code question about a permissions check or about redacting
secrets reaches the owner, which is the false hit this card removes. The first `it` (every seeded question reaches
the owner when no colleague is online) is unaffected. Its questions still reach the owner through the chain's last
step.

**3. `ceo-owner-only.test.ts` (shared and server)** and the item-path tests: no edit (AC 6).

### Risks

- **New act phrases add hits.** Some phrases were not matched before ("order two more seats", "add Mia to the
  team", "read the token"). A false hit there only sends the question to the owner, which is the safe side.
  Questions about code in this repository that I checked ("In which order should the migrations run?", "Should the
  API return 403 when the token is expired?", "Should I delete the temp file after the test?", "Should the handler
  subscribe to the queue events?", "Can you check the order of the imports?") stay `null`.
- **Product context can clear a real subject.** Example: "Where do we keep the passwords for the test accounts?".
  There is no act verb, and "test" is a product-context word, so the question would go to a colleague although it
  is about real credentials. The action gate still refuses any real payment or secret read. A colleague can only give advice
  (GWP-615 design, "a miss … never an approval"). This is the accepted cost of the subject tier. The table pins the
  important cases.
- **Regex size and lint.** Biome may flag the regex length or complexity. Splitting each one into phrase arrays
  (see the notes) avoids it. There is no ReDoS risk: the patterns only use bounded `{0,3}` word repeats and
  anchored alternations. The `PRODUCT_ACTOR` tail is linear in the sentence length.

### Acceptance criteria mapping

| AC | Where it is met |
|---|---|
| ≥10 product-rule questions → not owner-only | table 1 (22 rows), covering invoices, payments, deleting a record, member list, password and secret fields, and the release notes page |
| ≥10 real acts → owner-only with category | table 2 (19 rows) |
| "Should invoices round totals?" not spending | first row of table 1 |
| ≥1 ambiguous case stays owner-only | table 3 (5 rows) |
| Existing tests unchanged except false-hit lines | `owner-only-question.test.ts` is untouched; only the `consultations-owner-count.test.ts` lines above change, and they are named in the PR |
| Item path unchanged | no edit above line 120 of `owner-only.ts`; `ceo-owner-only.test.ts` passes without edits |
| Typecheck, lint, shared and server suites | builder: `pnpm -F @aom/shared test`, typecheck and lint. The server suite (`consultations-owner-count`, `questions`, `consultations-*`, `hr-m7`) needs the test database, so the tester or CI runs it if it is not available locally. E2E `consultation-chain.spec.ts` AC6 is unchanged and stays with the tester |

### Docs

`docs/ARCHITECTURE.md:2042`: after "Owner-only questions (`ownerOnlyOfQuestion`, topic `owner`) go straight to the
desk", add: "(a question is owner-only on an act with the owner's money, data, credentials, members or releases;
a subject word alone, such as invoice, payment, secret or permissions, counts only when the question does not read
as a rule of the product being built; when in doubt, the owner)."
