---
title: Your CEO
summary: The built-in agent you talk to first: it runs your desk and the floor, works on your own computer when you ask, and learns from your corrections.
keywords: [involvement, hands-off, check-ins, hands-on, CEO, chief executive, front door, full power, model, correction, authority, policy, undo, memory, standing order, permission]
formerly: [ceo agent]
order: 26
---

Your **CEO** starts out with the name Ada; when you give it another name, Guildwise uses that name everywhere. The CEO is built into every organization: you do not hire or appoint it, and it is free of plan limits. It is your front door: you tell it what you want, it answers agent questions, keeps cards moving, delegates to the team and to DevOps, and writes your daily report. It runs on one of your own computers: the first one you pair takes it, and you can move it on the **Computers** tab of the CEO page (**Organization, CEO**, then **Move the CEO here**). You can **pause** it any time as an emergency stop. There is no training period: it decides what your policy allows from day one, and every decision can be reviewed and corrected.

## Full power in your own chat {#full-power}

When **you** talk to the CEO it is a real Claude Code session on your computer: your own settings, skills and tools, your home directory and no Guildwise private space. This is enabled only after you run `guildwise-runner ceo full-power on` on that machine (the Overview says "Full power is off on <computer>" until then). Events, other agents and your team can never start such a turn; the CEO's background work stays restricted. Where the runtime needs a permission it does not have, you or an Admin get a desk question, **Authorize this execution**: authorize once, for this turn, or deny; no answer in 10 minutes is a deny. A phone notification only points to that desk item.

## On other runtimes and models {#runtimes}

The CEO can run on every runtime: Claude Code on a Claude model or through a gateway (a local model too), Bedrock or Vertex AI, opencode, the Gemini CLI, Codex in the Guildwise app's private space, and direct API models. Everywhere it acts only through `aom ceo ...` (on a direct model, its `aom` tool), so Guildwise checks each action exactly as it does on Claude Code. Its restricted profile is the same everywhere: it reads its own folder and the vault, its shell runs only `aom`, and it has no web or external tools. **Full power needs Claude Code on a Claude model**: elsewhere a message of yours runs restricted and says so, and an order turn is refused, naming the full-power profile. The one place it cannot run is Codex in its own private space (macOS), which cannot limit the shell to aom. Moving the CEO to another runtime moves its wake, review, chat and handover models with it.

## Looking at what is running {#diagnostics}

In your own chat the CEO can read this computer's Guildwise app status and logs (`aom runner status`, `aom runner logs`) and, with `aom ceo diag`, the status and logs of your other computers and of the server. Tokens and passwords are hidden. So you can ask it "why is the Guildwise app not picking up work?" and it looks. It needs Guildwise app 0.1.65 or newer.

## Pick the model per message {#model}

The chip in the chat composer shows the model ("Default (Sonnet)"). Choose another for **this message** or for **this conversation**. Switching the model inside the same runtime keeps the session; another runtime starts a new session with a short handover. If your computer is offline, your message is **queued** and sent when it is back (a message older than 3 days asks first).

## Orders it carries out with full power {#orders}

On the **Ledger** you can give the CEO full power on one of your own standing orders. The order is pinned to its exact wording: any edit voids it unless you keep full power while editing. When an event clearly falls under the order, the CEO starts a separate full-power turn that carries out that order and nothing else. Every such turn is listed in the daily report with the commands it ran and an "I'd rather you didn't" button. An Admin's order only qualifies after the Admin escalates it to you and you mark it as yours.

## What it may decide {#authority}

The **Authority** tab sets, for each kind of action, whether the CEO decides, recommends or never does it. Matters like production deploys, manual QA and budgets stay yours unless you delegate one (you confirm each). Billing, members, security and secrets are never delegated. Below a minimum confidence it recommends instead. Each limit shows its allowed range ("Actions per subject per day" is 1 to 200); actions you ask for in your own chat message do not count against that one, and a refusal names the limit, its value and CEO settings > Authority. How involved you are, set in **Settings > Ada**, decides some of these rows for you.

Two rows cover documents. **File a document in a project's knowledge** (default decide) lets the CEO file a text or a file in a project's Documents, where it waits for approval. **Approve documents the team files** (default recommend) decides what she does with each document a shift or she filed: on recommend she puts her view and a one-line reason on the document and you approve or reject it; on decide she approves or rejects it herself, each one is in her daily report with **Undo**, and Undo takes the document out of the vault and back to awaiting approval. Documents you upload are never queued, recommended or approved by her.

## How involved you are {#involvement}

In **Settings > Ada** you choose how much comes to you. **Hands-off**: Ada and the team decide everything except what only you can do. You get a daily report and can undo. **Check-ins**: like hands-off, but Ada asks you first about the kinds of decision you pick. **Hands-on**: Guildwise asks you as it does today. Ada handles only what you have already let her handle.

Under **What comes to you** each of eleven kinds of decision is set to **Ada decides** or **Ask me**. Choosing a level sets them all. A switch you change yourself shows **Changed by you**. When you change the level later, a switch you set to Ask me yourself stays, and things you handed to Ada yourself are listed so you can keep them. **Release to production** is never set by a level: only handing it to Ada yourself changes it. **Changes to sensitive code** covers merging cards that touch sign-in, permissions, secrets, data or billing. **Go with your recommendations**: Ada acts on what she would have suggested, except what can't be undone and what you keep. **Always yours** lists what no level or switch can hand to Ada: secrets, sign-ins and provider keys; billing and budgets; who is in your organization and what they may do; this choice itself; deleting projects or data; releases to your live site, unless you hand them to Ada. Each change saves at once, with Undo for 30 seconds. Giving Ada more freedom asks you to confirm first. Only the owner can change it; admins can read it.

## Questions from agents and escalation {#escalation}

When an agent asks a blocking question, the system routes it. With an active CEO that can be reached, the question goes to the CEO and the BA is skipped. If the CEO cannot be reached (its computer is offline, or you paused it), the question goes to your desk. Without an active CEO, it goes to the BA, then to your desk. A question raised on a card may first go to the card's previous holder or a senior of the same role.

A question that no one answers is passed on by the system: after 20 minutes without an answer, or after three question shifts that ended without one. It goes to the CEO when the CEO is active and does not have it yet; otherwise to your desk. A question on a paused project goes to your desk at once.

On the desk, a question or escalation that the CEO has a view on shows a note that the CEO recommends an option (the CEO's name, then "recommends"), with the reason and the confidence. **Accept recommendation** answers with exactly what is recommended. It is not offered for vault conflicts.

## Decisions you review {#decisions}

Every decision the CEO takes on its own that you would otherwise have been asked about (answers to questions routed to it, matters you delegated, such as which **working branch** a repository uses) is listed on the desk under **CEO decisions**. **Acknowledge** it, or **Correct** it by writing the right decision: the CEO stores your correction as a memory and discusses it with the BA: the BA analyses what went wrong and what it caused and proposes fix cards, the CEO replies and records the lesson in its own words, and the BA creates the fix cards in the right projects. The Desk item shows the whole discussion. Your correction always stands, even if the CEO disagrees. **Acknowledge all** marks them all read. The working-branch delegation is on by default and can be switched off on the **Authority** tab.

## Activity log, Undo and Correct {#activity}

Everything it decided, recommended or refused is in the **Activity log**, with its reason, its confidence and the evidence. Most decisions have an **Undo**, also on the desk item and in the daily report. The Owner can export the log.

**Correct** is for "you did X, I'd rather Y": from the chat, the Activity log, the desk or the daily report. Your correction is remembered at once, ranks first in every brief, and (where the action can be reversed) offers to **undo** it or **redo** it as you wanted.

## Decided for you {#decided-for-you}

When **Go with your recommendations** is on, the CEO takes the decisions it has a recommendation for instead of waiting for you, and the daily report lists each one under **Decided for you**: what it decided and why. **Show the change** opens what the decision changed (for code, the diff at the decided commit). **Correct this** lets you say what you would have done: the CEO remembers it as an owner rule and follows it next time. Where the decision can be undone you can also **Undo it** or **Do this instead**; a decision that can't be undone is marked so, and the CEO only learns from your correction. Decisions reserved for you, and decisions that can't be undone, are never taken for you.

## Memory {#memory}

It remembers rules you give it. Tick **Remember this for the CEO** when you answer, or add a rule on the **Memory** tab. Proposed rules wait for your **Keep** or **Drop**. Only the Owner can read the memory.

## Talking to it {#talking}

Press **Ask** in the top bar for your standing chat, or give it a task on the **Tasks** tab. Its spend shows as **Management** on the Costs page. The DevOps engineer no longer has a chat of its own: ask the CEO, who delegates to DevOps and tells you what happened. If you do the same kind of job with the CEO again and again, the daily report suggests turning it into a feature, a skill or an automation (**Things you keep asking me**).
