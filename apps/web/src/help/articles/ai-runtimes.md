---
title: AI runtimes and accounts
summary: Sign in to Claude Code, Codex and the Gemini CLI, set API keys, and give a project its own account.
keywords: [ai runtime, accounts, codex, gemini, claude, api key, openai, anthropic, bedrock, vertex, gateway, local model, sign in, main account]
order: 28
---

**Settings, AI accounts** shows what a computer can run agents on: Claude Code, Codex, the Gemini CLI, opencode, and API providers (Anthropic, OpenAI, Gemini, any OpenAI-compatible endpoint, and Claude Code on Amazon Bedrock, Vertex AI or a gateway).

## Which runtimes {#runtimes}

Claude Code, Codex, the Gemini CLI, opencode, and direct APIs: Anthropic, OpenAI, Gemini, any OpenAI-compatible endpoint, and Claude Code on Amazon Bedrock, Vertex AI or a gateway.

## Accounts {#accounts}

Each runtime and provider has one **main account** and any number of **named accounts**, per computer. Use **Add a named account** and give it a short name such as `work`. The main account is what the CEO, DevOps and chats that are not about a card use. A chat or an @mention about a project's card uses the account that project chose for the agent's runtime (with the project's fallback to main), like the card's own work.

A tile shows whether the program is installed (with the command to install it), who is signed in, whether a key is set and whose key is in effect, and a **Guildwise app too old** note when the computer's Guildwise app needs an update. The Guildwise app looks for a program when it starts, so restart it after installing one.

## Connect AI from the app {#connect-from-app}

**Add an AI account** (on Settings, AI accounts) opens **Sign in to your AI**. Nothing needs a terminal:

- **Found on this computer**: when Claude Code or Codex is already signed in for you on the computer, the page offers **Use this**. The agents then get their own sign-in: the Guildwise app starts the provider's own sign-in for itself, and the provider's page asks you for one **Authorize** click (your browser is usually signed in already). Your own Claude Code or Codex files are never copied, moved or changed, and keep working as before.
- **Sign in**: the page opens the provider's sign-in page and shows **Waiting for ...** until the Guildwise app confirms the sign-in. Codex shows a code to enter there; Claude may ask you to paste the code its page shows.
- **Install**: when the program is missing on the computer, the Guildwise app installs it for itself first (Claude Code, or Codex at the version Guildwise was tested with), then the sign-in continues. If the install fails, the page says why and offers **Try again**.
- **An API key**: **Paste key** takes an Anthropic (Claude) or OpenAI (ChatGPT, Codex) key. It is sealed in your browser and kept only on the computer; the page then shows **Key ending** and the last four characters. Other providers' keys are set under **Model keys** on Settings, AI accounts.

A sign-in that was cancelled or expired shows why, with **Try again**. The old ways keep working: the terminal setup's sign-in, `claude auth login`, `codex login` and the **Sign in** buttons on the tiles.

## Sign in {#sign-in}

**Sign in** runs the program's own login on the computer. Open the link, enter the code (Codex) or paste the code (Claude, Gemini), and the account shows **Signed in**. Each named account keeps its login in a folder of its own, so two accounts never mix. **Remove** deletes the login Guildwise stored for a named account.

## Disconnect {#disconnect}

**Disconnect** on the main ChatGPT or Gemini account signs it out on that computer when the sign-in belongs to Guildwise alone: the Guildwise app runs as its own user, or the Guildwise app made the sign-in in its own folder. Before it does, it names the agents that use the account. When the Guildwise app runs as your own user, that sign-in is also your own command line sign-in: the page says so and shows the one command to sign out in a terminal. Shifts already running finish; the next ones wait until you sign in again.

## Keys {#keys}

**Set key** encrypts the key in your browser for that computer's Guildwise app, which keeps it. This needs HTTPS or localhost. A named account is your own key, so it is not capped. Organization keys and their monthly caps stay under **Settings, Model providers**: a project can also choose the organization's key as its account, and the cap still applies.

## Connecting a local gateway {#local-gateway}

To run Claude Code against a model on your own computer or network (llama-server, Ollama, LM Studio, LiteLLM), open **Settings, AI accounts**, the computer's **Model keys**, and add an **Anthropic-compatible gateway** (for the organization's gateway, use **Settings, Model providers**):

- **Gateway URL** without `/v1`, for example `http://localhost:8080`. Claude Code adds `/v1/messages` itself; a `/v1` at the end is removed when you save, and the form says so.
- **Gateway key** is optional: leave it empty for a server that needs none. Guildwise then starts Claude Code with a placeholder token so it does not ask you to log in; the placeholder is not a saved key.
- Add the address (`localhost:8080`) to the computer's private endpoints if the Guildwise app asks for it, and enter the model ids the server serves.

## Sharing {#sharing}

A named account belongs to one computer and spends its owner's own key or login. **Allow projects to use my accounts** (on Settings, AI accounts, off by default) lets projects you are not a member of pick your named accounts; with it off, only projects you are a member of may, and the others wait or use the main account. To let several computers use one key, set the organization key under **Settings, Model providers**: it goes to the computers you tick and its monthly cap applies.

## Make main {#make-main}

**Make main** swaps a named account with the main account. Nothing is lost, and doing it again undoes it. It works the same for every provider, Claude Code included. For Claude Code it swaps the sign-in of `~/.claude` with the one in the named account's own folder (plugin sign-ins and settings stay where they are); it needs the computer to be idle (no agent working), both accounts signed in, a main account that uses the machine login (not a token or key set in the Guildwise app's files), the primary pairing's permission to change the machine login from the web, and Guildwise app 0.1.60 or newer. A token account cannot become main.

## Per project {#projects}

In a project's settings, **Accounts for other providers** (and **Claude account**) choose which account the project's tickets use. If the account is out (usage limit, login or key), the tickets pause, or use the main account if you ticked the fallback box. A notice on your desk says which account needs attention.

## Agents at once {#agents-at-once}

After you sign in, Guildwise shows how many agents your AI plan runs at once (for example **Room for about 3 agents at once**). The number comes from a table per plan that the platform administrator keeps; only the plan name leaves your computer, never a sign-in, token or key. When your computer cannot read the plan, choose it on this screen (**Which Claude plan is this?**). An API key uses the **An API key** row. The same number is on the Team page and the project plan. See [what each plan allows](/ai/plans).

The number is an estimate from your plan, not a limit: Guildwise never stops an agent because of it. What does limit how many agents a computer runs at once is its **Shifts at once** setting on the [Computers](/settings/computers) page; the link under the number opens it.

To pick another plan, for example after an upgrade, choose **Change** next to the plan name. This works for a plan you chose and for a plan your computer read. When the account gets a new sign-in or token, a plan you chose is asked again: the plan your computer reads is used, or you choose it once more.

## When the plan runs out {#run-out}

**Wait until it resets.** Agents pause, you get one note. Nothing is charged. The board shows when work resumes, and it resumes by itself.
