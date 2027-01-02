---
title: Budgets and costs
summary: Where spend shows, monthly budgets, budget limit handling, override and currency.
keywords: [budget, cost, spend, monthly, override, currency, tokens]
order: 16
---

Every shift records what it uses: input tokens, output tokens, and which model ran. Guildwise HQ turns this into money at US dollar list prices and shows it in your organization's currency. These are estimates of what the work costs, not an invoice. A hosting service's own charges, if you use one, are separate.

## Where spend shows {#where-spend-shows}

You can see costs in several places:

- **Project settings**: the month's spend in the header and a **Monthly budget** panel with a progress bar.
- **Board header**: the month's spend (e.g., "$9.00 of $10.00 this month"). It shows even when the project has no budget, and a banner appears when it is near or over budget; each waiting card also says so in a [warning banner](/help/board-and-cards#reading-the-board).
- **Team page**: each agent's cost this month and in total.
- **A phase or a card**: what its shifts and BA work cost.
- **Interests**: the spend and budget of the interest.
- **The CEO's daily report**: a Spend section listing projects, cost and budget.
- **Costs page** (Owner and Admin): see [The Costs page](#costs-page).

## The Costs page {#costs-page}

Open it from **Settings** > **More pages** > **Costs** (under Organization; Owner and Admin), or search for it (Ctrl K). It covers the range you pick (**This month**, **Last 30 days**, **Last month**, or **From** and **To**), and the **Project** filter.

- **Total spend** and **Org overhead**: overhead is spend on chats and BA work outside a project.
- **By day**, **By project**, **By agent** and **By model**: each with spend, tokens and share.
- **Management (CEO)**: the CEO's own spend. It appears only when the CEO has spent something in the range. Its **Organization budget** link opens the CEO's reporting tab.
- **What the agents delivered**: cards finished this month, estimated hours of work, usage and return against the month before. The hours are estimates by card type, not measurements. Under **Adjust the estimates** you can change the hours per card type and the value of one hour. **Export value report (CSV)** downloads the month.
- **Code map: what it saved**: compares billed input tokens per finished card, for cards that ran with the code map and cards that ran without it. It is hidden until some cards have run. A saving percentage appears only when the comparison is strong enough (at least 10 cards in each group); otherwise the panel gives the reason, and it says **measuring** while the comparison runs.
- **Export CSV**: downloads the costs for the range.

## Monthly budgets {#monthly-budgets}

The **Costs** page shows each project's budget and how much of it is used; it does not set budgets. An Owner or Admin sets a project's budget in the project's settings under **Budget** (the **Monthly budget** panel: type an amount and click **Save budget**, or **Remove budget**), or an interest's budget on its **Settings** tab.

The month runs from the 1st to the end of the month in your organization's time zone (the Owner's time zone set under **Settings**). The budget resets at local midnight on the 1st.

- **At 80%**: you get a desk notice (Budget warning) and the CEO's daily report mentions it. Work carries on.
- **At 100%**: the project is **paused**. Running shifts finish; nothing new starts. Cards and BA tasks wait. A banner on the board and the project explains it, and a Budget paused item lands on your desk.

## Override {#override}

When a project hits 100% of its budget, a desk item offers:

- **Raise budget**: opens the Monthly budget panel; when the new amount is above the spend, the pause lifts and the item closes.
- **Override for this month**: dispatching resumes although the budget is used up, until the month ends (the **Monthly budget** panel has the same **Override for this month** button).

Setting a budget below what is already spent pauses the project at once.

Members who are not Owner or Admin see the progress but cannot change the budget. Guests of a shared project see only that it is paused, not the amounts.

## Currency {#currency}

To change how costs appear:

1. Go to **Costs** (**Settings** > **More pages**, under Organization; Owner and Admin).
2. Open the **Currency and prices** panel (the prices used for the estimates are listed under it).
3. Enter the **Currency** code (e.g., `EUR`) and the rate ("units per 1 USD"; e.g., `0.92` for euros), then click **Save currency**.

Budgets and every amount you see use the currency you set. Changing the rate changes how all history is shown, not what was recorded.

## Builder benchmark {#builder-benchmark}

The builder benchmark compares builder models on finished cards. Open it from **Costs** (Owner and Admin, same access as Costs). It is read only: it reads existing records and writes nothing. **Export CSV** downloads the same rows.

**Which cards.** Cards of a project that are done or cancelled, whose finish time (the move into done or cancelled) is in the range (default the last 90 days), and that had at least one builder shift (build stage, not rejected). Regression and feed cards are left out. You can filter by project and risk tier.

**Rows and columns.** A row is the builder model family on the card's builder shifts, using the model each shift was started with (`shifts.start_model`, so a raised model counts under the raised model; shifts that ran before it was recorded use the agent's model as before) (the same families as the Costs page, so Opus 4.1 and Opus 5 are one row). A card built by more than one family is in the **mixed** row only. A column is the card size: small, medium (designed and not large) or large, from the risk tier; a card with no risk tier yet is **unsized**. Every card is in exactly one cell, so the cards of all cells add up to the included cards.

**Effort.** Under each model, rows split the cards by the effort level their builder shifts were started with (low, medium, high, xhigh, max), as the server sent it to the Guildwise app (`shifts.effort`, recorded by `ShiftEffortRecorded`). The model row above them is the total over all efforts. Shifts that ran before the effort was recorded, and shifts started without an effort, are under **effort not recorded**; a card with any such shift is counted there and never under a level. A card whose builder shifts used two levels is **mixed**. Every card is in exactly one effort row, so the effort rows of a model and size add up to the model total. Each cell shows the number of cards and the number of builder shifts behind it; the CSV has an `effort` and a `shifts` column.

**Metrics.** Each value shows its sample count, for example `62% (n=13)`.

- Median time to done: first builder shift start to the move into done, accepted (done) cards only. It is wall clock time and includes waiting.
- Cost per accepted card (all roles): the sum of `shift_costs` over every shift of the cards in the cell (all roles, whole life, cancelled cards included) divided by the accepted cards.
- Rework rounds: the mean number of moves back to build from a review or test stage (`card_transitions`), not counting rebase conflicts.
- First-pass review approval: the share of cards whose first review handoff (`card_handoffs`, pre-review or review) was an approval.
- Test failures: the mean number of failed tester rounds (`test_runs`) over cards that had a test run. Shows **not recorded** when no card in the cell has one. CI check failures are not linked to cards and are not counted.

**Too few to compare.** A value with fewer than 5 cards behind it is hidden and shows `too few to compare (n=4)`.

**Re-run it.** The query is `BENCHMARK_CARDS_SQL` in `apps/server/src/costs/benchmark.ts`: one row per included card from `cards`, `shifts`, `shift_costs`, `card_transitions`, `card_handoffs` and `test_runs`; the effort of each shift is `shifts.effort`; the grouping and the medians are in `aggregateBenchmark` in the same file. Run it for a range and check a card against its raw rows.

**Limits.** Model families merge versions. The model is the agent's model when the shift was claimed; a card whose model was raised keeps the agent's model in the report while its effort is the raised one. Chat turns are not recorded with an effort and are never in the benchmark. Custom workflows with a differently named build stage are not counted. The size is the card's current risk tier and design flag.
