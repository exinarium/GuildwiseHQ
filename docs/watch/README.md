# The Guildwise Shortcut for Apple Watch

Apple Watch answers run through a Shortcut on the iPhone and the Apple Watch. The Shortcut asks the server what waits,
shows it on the watch, and sends back **Yes**, **No**, **Not now** or a spoken answer. It talks only to
`/api/watch/v1/*` with a watch key (`Authorization: Bearer gww_…`). The server decides everything: what a watch may
answer, which choices it shows, and whether an answer is still valid. The Shortcut is never trusted with that.

No signed `.shortcut` file ships with Guildwise: a Shortcut can only be signed on an Apple device, not on the Linux
machines that build Guildwise. Build it once with the steps below, then publish it (see [Publishing](#publishing)).

## Before you start

- An iPhone with the Shortcuts app and a paired Apple Watch (watchOS 10 or later).
- Your Guildwise address, for example `https://guildwise.example.com`.
- A watch key: **Settings > Phones and watches > Apple Watch answers > Add Apple Watch answers** on your iPhone. The key
  starts with `gww_` and is shown once.

## Build the Shortcut

Open **Shortcuts** on the iPhone, tap **+**, and name the Shortcut **Answer Guildwise**. Then add these actions in this
order. Everything is a built-in action; no third-party app is needed.

### 1. The two import questions

Add two **Text** actions at the top:

1. **Text**: your Guildwise address (for example `https://guildwise.example.com`, no slash at the end). Rename the
   variable to `Address`.
2. **Text**: leave empty for now. Rename the variable to `Watch key`.

Open the Shortcut's settings (the **i** button), **Setup**, and add an import question for each:

- "Your Guildwise address" for the first Text action, with your address as the default answer.
- "Watch key" for the second Text action, with no default.

Answers to import questions stay on the device of the person who installs the Shortcut; they are never shared with it.
Turn on **Show on Apple Watch** in the same settings.

### 2. Ask for the next item

1. **Repeat** 20 times (the rest of the steps go inside the loop; one run answers at most 20 items).
2. **Get Contents of URL**:
   - URL: `Address` + `/api/watch/v1/next`
   - Method: **GET**
   - Headers: `Authorization` = `Bearer ` + `Watch key`
3. **Get Dictionary Value**: `allClear` from **Contents of URL**.
4. **If** `allClear` is `true`:
   - **Show Result**: **Get Dictionary Value** `text` from **Contents of URL** ("All clear: nothing waits for you.").
   - **Stop This Shortcut**.
5. **If** the dictionary has a key `error` (the key was refused: removed, ended, unknown, or too many tries):
   - **Show Result**: **Get Dictionary Value** `text`.
   - **Stop This Shortcut**.
6. **Get Dictionary Value** `prompt` from **Contents of URL**. Rename it to `Prompt`.

### 3. Show it and choose

1. **Choose from Menu** with the prompt `Prompt.title` + newline + `Prompt.body`. The menu items:
   - one item per entry of `Prompt.choices` (their `label`), in the order the server gives them. The recommended
     choice has `recommended: true`;
   - **Speak an answer**, only when `Prompt.spoken` is `true`;
   - **Not now** (always).

   A Shortcut menu cannot be built from a list at run time, so use four fixed items **Choice 1** to **Choice 4** and
   name each from the list with **Get Item from List**; hide the ones the list does not have with an **If** around
   each. When `Prompt.choices` is empty (an item that needs your passkey, or one decided only on the phone), only
   **Not now** is offered.
2. Under **Choice N**: **Dictionary** `{ "promptId": Prompt.promptId, "choiceId": <id of choice N> }`.
3. Under **Speak an answer**: **Dictate Text**, then **Dictionary** `{ "promptId": Prompt.promptId, "words": <Dictated
   Text> }`.
4. Under **Not now**: **Dictionary** `{ "promptId": Prompt.promptId, "notNow": true }`.

### 4. Send the answer

1. **Get Contents of URL**:
   - URL: `Address` + `/api/watch/v1/answer`
   - Method: **POST**, Request Body: **JSON** (the Dictionary from step 3)
   - Headers: `Authorization` = `Bearer ` + `Watch key`
2. **Get Dictionary Value** `kind`. Then:
   - `done`: **Show Result** `readBack` ("Approved TOY-3. Undo for 30 s."), then **Choose from Menu** **Undo**, **Next**,
     **Done**. **Undo** posts `{ "undoToken": <undoToken> }` to `Address/api/watch/v1/undo` with the same header and
     shows its `text`. **Done** stops the Shortcut. **Next** continues the loop.
   - `ask_back`: the server did not understand a spoken answer and asks once which one you meant. Show the new
     `prompt` with **Choose from Menu** as in step 3 and send it again (only once).
   - `not_now` or `refused`: **Show Result** `text`, then continue the loop.
3. **End Repeat**.

The undo token goes in the request body, never in the URL.

## Set it up on the watch

- **Complication**: on the watch, long-press the watch face, **Edit**, pick a complication slot and choose
  **Shortcuts > Answer Guildwise**.
- **Siri**: "Hey Siri, answer Guildwise" runs the Shortcut by its name.
- Keep a passcode and wrist detection on. The watch must be personal: anyone wearing it can answer routine decisions.

## What the watch may decide

- **Routine Desk items** only, with the same choices as the buttons on the notification (and Approve / Send back on a
  design approval).
- **Never** anything that needs a passkey today: code merges, releases, secrets, spending, deletion, rights (new access
  for an agent) and finishing anyway. These show their text with **Not now** only, and the server refuses a Yes or No
  for them even if the Shortcut were changed to send one.
- With the wrist policy **Nothing: just tell me**, the watch shows what waits but every answer except Not now is
  refused.
- Every answer is held 30 seconds (Undo on the watch, or on the phone's notification) and then goes through the same
  path and checks as an answer on the Desk. The card thread says it came from your watch.

## Limits

- 20 answers an hour and 60 a day per watch. Going over is refused and turns the watch key off (the alarm): you get a
  notification on your phone and add the watch again.
- Five refused answers in a row (for example forged answers on passkey items) also turn the key off.
- A key lives 30 days, or 14 days without use, whichever comes first. Renew it on the phone with your passkey.

## Publishing {#publishing}

This is an owner step, done on an iPhone once the Shortcut works:

1. In Shortcuts, long-press **Answer Guildwise**, **Share**, **Copy iCloud Link**. Clear the `Watch key` Text action
   first: import questions make sure nobody else's key travels with it, but check that the action is empty.
2. Publish the link under the company Apple account if there is one; otherwise under the owner's own account.
3. Put the iCloud link where the settings sheet's **Install the Guildwise Shortcut** points to (the help page
   **Phones and watches**, section **Apple Watch answers**).

The real-device check is in [CHECKLIST.md](CHECKLIST.md).
