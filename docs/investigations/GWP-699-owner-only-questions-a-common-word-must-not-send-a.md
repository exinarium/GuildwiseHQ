# Owner-only questions: common words and persons in another clause

## Question

`ownerOnlyOfQuestion` (`packages/shared/src/ceo/owner-only.ts`) decides whether a free-text question goes straight to the owner or to a colleague first. Since the act/subject split, three kinds of owner question take a detour to a colleague:

1. "Is there budget for more test servers?"
2. "What is the password for the staging site?"
3. "If customers are ready, can the shop go live tomorrow?"

How do we route these to the owner without breaking the cases that must still go to a colleague (an invoice page, a password field of the product, a customer who resets their own password)?

## Findings

### How a question is routed today

For each rule in `OWNER_ONLY_QUESTION_RULES` (in order: spending, secrets, members, production_release, deletion, own_rights) the question is owner-only when either:

- **act path**: `actOfOwner(all, r.act)`: the act regex matches somewhere and the text before the match in the same sentence (`SENTENCE_TAIL = /[^.?!;\n]*$/`) does not satisfy `PRODUCT_ACTOR`; or
- **subject path**: `r.subject` matches and `PRODUCT_CONTEXT` does **not** match anywhere in the text.

### Why case 1 and 2 go to a colleague

Neither has an act. Both have a subject (`budget`, `password`), so only the subject path can catch them. `PRODUCT_CONTEXT` is one long list shared by every subject and contains `tests?`, `site`, `system` and `checks?`. "test servers" and "staging site" therefore read as "a rule of the product", and the subject is dropped.

### Why case 3 goes to a colleague

`go live` is an act of the production_release rule. The text before it is "If customers are ready, can the shop ". `SENTENCE_TAIL` only cuts on `. ? ! ;` and newline, so the comma clause stays in. `PRODUCT_ACTOR` matches any person word (`customers`) that is followed anywhere by text without "we/I/us/you/me". So any person anywhere earlier in the sentence waives the act, whether or not that person performs it.

### Which rows depend on what (measured)

I ran the whole GWP-675 table (`packages/shared/test/owner-only-question.test.ts`, 61 rows) plus the question texts in the server tests (`consultations-owner-count`, `consultations-group-approval`, `consultation-audit`, `consultations-routing-chain`) through a copy of the routing code, once with today's code and once with the design below. All 69 rows give the same result with both versions; the new rows give the expected result only with the design below.

Rows that rely on the product context list for a **money or secret** subject, and the word that saves them under the narrow list:

| Row | Narrow-list word that still matches |
|---|---|
| Should invoices round totals? | `round totals` (phrase) |
| Should the invoice PDF show the customer's VAT number? | `pdf`, `show` |
| Should customers pay the invoice by card or bank transfer? | `customers` |
| Which payment methods should the checkout offer? | `checkout` |
| Should payments be shown in the currency of the customer? | `shown` |
| Should the invoice list filter by due date? | `filter` |
| Should the signup form mask the password field? | `form`, `mask`, `field` |
| Should the settings form show the webhook secret only once? | `form`, `show` |
| Should the log formatter redact secrets before it writes the line? | `formatter`, `redact` |
| Should users be able to reset their password by email? | `users` |

Rows that rely on `PRODUCT_ACTOR` (act waived because a person does it): "Should customers pay the invoice…" (before: "Should customers "), "Can the checkout let buyers pay for shipping…" ("…let buyers "), "Should users be able to delete their project…" ("Should users be able to "), "Should users be able to reset their password…". In every one the person is immediately followed by the act, at most with a modal or "be able to" in between.

The members subject ("permissions page", "permissions check in authz.ts") and the deletion subject ("delete dialog … cannot be undone") use `PRODUCT_CONTEXT` and must keep it; "permissions check" depends on `checks?`, which is why `check` can only be removed for money and secrets.

## Options

### Requirement 1: product context for money and secrets

| Option | Effect | Verdict |
|---|---|---|
| A. Remove test/site/system/check from `PRODUCT_CONTEXT` | Breaks "Does the permissions check in authz.ts…" (members) and changes other subjects; card forbids it | Rejected |
| B. Second list = `PRODUCT_CONTEXT` minus the four words | Meets the letter of the card, but keeps other words that are just as common in an owner's own money or secret questions: `app`, `shop`, `website`, `product`, `features`, `reports`, `emails` ("the password of our email account"), `views` ("can I view the password"), `lists` ("the list of API keys"), `models` ("budget for more AI models"), `class` ("budget for a training class"), `logs`, singular persons ("the password of the admin user", "the client sent the invoice"), and business words that describe the owner's own money as much as the product's (`vat`, `tax`, `currency`, `discounts`, `reminders`, `line items`, bare `round`/`totals`: "another round of testing", "the total budget") | Workable, but leaves the same bug for the next common word |
| C. A dedicated, named list built only from words that describe a product **surface, presentation or code**, with plural product persons, and the rounding words as a phrase | Every money/secret row of GWP-675 still has a hit (table above); common owner words are out | **Recommended** (the constraint "when unsure, the owner" points here) |

### Requirement 2: a person waives the act only when it does the act

| Option | Effect | Verdict |
|---|---|---|
| A. Only add `,` to the sentence split | Fixes the example, but "If customers are ready can the shop go live?" (no comma) still detours; "Can we tell the customers that the shop goes live?" style texts depend on the we/I check | Not enough alone |
| B. Cut the tail also at subordinating words (if, when, that…) | "If customers are ready" is the clause that starts with "if", so the person is still in the tail; fragile | Rejected |
| C. Anchor the person to the act: the person word must be followed only by a short verb chain (modal, "be able to", "be allowed to", "need to", adverbs like also/still/only) up to the act; plus cut the tail at `,` and `:` as a clause boundary | The person must be the subject of the act's own clause. All four actor rows still match; "If customers are ready, can the shop" and "customers … can the shop" no longer do | **Recommended** |

Known limit of 2C, accepted because it errs towards the owner: a person with a long qualifier ("Should the users of the free plan be able to delete their project?") no longer waives the act, so such a question goes to the owner. No existing row has this shape.

## Design

All changes are in `packages/shared/src/ceo/owner-only.ts`, question routing only. `ownerOnlyOf`, `ownerOnlyOfItem`, the owner word gate and every server caller stay as they are.

### 1. `MONEY_SECRET_CONTEXT` (new, named list)

Add a constant next to `PRODUCT_CONTEXT`, with a doc comment that says why it is shorter (common words of an owner's own money or secret questions are left out; when in doubt, the owner). Content as verified:

```ts
/**
 * The product context for the money and secret subjects: only words of a product surface, its presentation or its code.
 * Common words of an owner's own question (test, site, system, check, app, shop, email, a single user or client, tax…)
 * are left out on purpose: when in doubt, the owner.
 */
const MONEY_SECRET_CONTEXT =
  /\b(?:users|customers|buyers|shoppers|visitors|end[- ]users|forms?|fields?|pages?|screens?|dialogs?|buttons?|checkout|cart|ui|frontend|templates?|pdf|columns?|round(?:s|ed|ing)? (?:the )?(?:totals?|amounts?|prices?|sums?)|rounding|show(?:s|n|ing)?|display(?:s|ed|ing)?|render(?:s|ed|ing)?|format(?:s|ted|ting)?|sort(?:s|ed|ing)?|filter(?:s|ed|ing)?|mask(?:s|ed|ing)?|hid(?:e|es|den|ing)|redact(?:s|ed|ing)?|validat(?:e|es|ed|ion)|hash(?:es|ed|ing)?|encrypt(?:s|ed|ing)?|logged|logging|logger|formatter|pars(?:e|es|ed|er|ing)|functions?|methods?|modules?|endpoints?|handlers?|middleware|schema|numbering)\b|\b[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cs|py|go|rb|java|sql|json|ya?ml|md)\b/i;
```

`PRODUCT_CONTEXT` is not touched.

### 2. Per-rule context

Extend `QuestionRule` with an optional `context?: RegExp` ("the words that make the subject a product rule; default `PRODUCT_CONTEXT`"). Set `context: MONEY_SECRET_CONTEXT` on the spending and secrets rules. In `ownerOnlyOfQuestion` use `(r.context ?? PRODUCT_CONTEXT).test(all)`. Members and deletion keep the default.

(Alternative with the same effect: a `Set` of categories that use the narrow list. The field is preferred: the rule carries its own data, like `act` and `subject`.)

### 3. The actor must do the act, in the same clause

```ts
/** The part of the clause before a match (a comma or colon ends a clause too). */
const CLAUSE_TAIL = /[^.?!;:,\n]*$/;
/**
 * A product person right before the act, as its subject ("customers can reset", "let buyers pay",
 * "users should be able to delete"): the product's user does it, not the owner. A person elsewhere in the
 * sentence does not count.
 */
const PRODUCT_ACTOR =
  /\b(?:users?|customers?|clients?|buyers?|shoppers?|visitors?|end[- ]users?)(?:\s+(?:can|could|should|shall|may|might|must|will|would|also|still|always|never|not|only|then|first|now|to|be able to|are able to|is able to|able to|be allowed to|are allowed to|is allowed to|allowed to|need to|needs to|have to|has to|want to|wants to))*\s+$/i;
```

`actOfOwner` uses `CLAUSE_TAIL` instead of `SENTENCE_TAIL` (rename; `SENTENCE_TAIL` has no other user, check with grep). The old "no we/I/us/you/me after the person" look-ahead is no longer needed: the person must now be directly followed by the verb chain and the act, so "Can we tell the customers that we will delete…" stays owner-only (verified). Keep both the singular and plural persons here: this list is about who acts, not context.

### Data model, API, protocol

None. The exported function signature and return values are unchanged; `apps/server` (`commands/questions.ts` `raiseQuestion`, `commands/consultations.ts` `consultationIsOwnerOnly`, `runner-gateway/consult-rpc.ts` `consultAskRpc`/`raiseOwnerOnlyQuestion`) get the new routing without a code change.

### Tests (`packages/shared/test/owner-only-question.test.ts`, add rows only)

To "real act goes to the owner" or a new `it.each` block "common words and other clauses stay with the owner":

| Text | Expected |
|---|---|
| Is there budget for more test servers? | `spending` |
| What is the password for the staging site? | `secrets` |
| If customers are ready, can the shop go live tomorrow? | `production_release` |
| Who has the credentials for the build system? | `secrets` (removed word `system`) |
| Is there budget for the health check service? | `spending` (removed word `check`) |
| When customers are ready, can we delete the old repository? | `deletion` |

To "product rule goes to a colleague":

- Can customers reset their password on the login page?
- Should the invoice page show the due date?
- Should customers be able to pay the invoice from the invoice page?
- Should users be allowed to change their password on the profile screen?

Acceptance criterion 5 (the narrow list leaves out test, site, system and check) is shown by behaviour, without exporting the list: the first, second, fourth and fifth owner rows above each hold one of those four words with a money or secret subject.

All the new rows were run against the design in a scratch copy and give the expected result; all 61 GWP-675 rows and the server test texts are unchanged.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| "Is there budget for more test servers?" → owner, row in table | §1 + §2 (no `test` in the narrow list); new row |
| "What is the password for the staging site?" → owner, row | §1 + §2 (no `site`); new row |
| "If customers are ready, can the shop go live tomorrow?" → owner, row | §3 (clause split and person anchored to the act); new row |
| Every GWP-675 row passes unchanged | Measured: 61/61 unchanged; members/deletion keep `PRODUCT_CONTEXT`; actor rows keep their verb chain |
| Separate named money/secret list without test, site, system, check; `PRODUCT_CONTEXT` unchanged | §1 `MONEY_SECRET_CONTEXT`; §2 per-rule `context` |
| Person acting in the same clause still goes to a colleague, row | §3; row "Can customers reset their password on the login page?" |
| packages/shared and apps/server suites pass incl. `apps/server/test/ceo-owner-only.test.ts` | No server change; the server test question texts were checked and keep their fate (`consultations-owner-count`: "May we raise the monthly budget for the test site?" stays owner-only via the act `raise … budget`) |

## Risks

- **More questions reach the owner**: intended. Money/secret questions that only mention an app, shop, email, a single user or tax now go to the owner. The action gate is unchanged, so nothing can be done without the owner either way; the cost is only owner attention.
- **Long person qualifiers** ("users of the free plan should be able to…") no longer waive an act: errs to the owner, no existing row affected.
- **Regex lists drift**: keep the two lists next to each other with comments saying which subjects use which.
