# Apple Watch answers: the check on a real iPhone and Apple Watch

The owner runs this once on a real iPhone and a paired Apple Watch, after building the Shortcut from
[README.md](README.md). Tick each line.

## Install

- [ ] On the iPhone, **Settings > Phones and watches > Add Apple Watch answers**, name the watch, **Confirm it's you**
      with your passkey. The key is shown once.
- [ ] **Copy watch key**. After 60 seconds the key is gone from the page.
- [ ] Install the Shortcut from the iCloud link and paste the key at the **Watch key** import question.
- [ ] The sheet says "Waiting for your watch…".

## Run

- [ ] Run **Answer Guildwise** from the complication on the watch. The sheet turns to "{label} is connected · routine
      decisions only".
- [ ] Run it with "Hey Siri, answer Guildwise".
- [ ] With nothing waiting, the watch says "All clear: nothing waits for you."

## Answer

- [ ] Tap a choice on a routine item. The watch reads it back with "Undo for 30 s".
- [ ] Speak an answer to a question with options. The read-back quotes your words.
- [ ] Undo on the watch within 30 seconds: "Undone: nothing was sent." The item is still on the Desk.
- [ ] Answer again and undo from the notification on the iPhone ("Answered from your watch", **Undo · 30 s**).
- [ ] Let an answer through. The card thread says "Decided by … from your watch", and **What you decided** shows it.

## Passkey items

- [ ] An item that needs a passkey (a merge, a release, a secret, spending, deleting, rights, finish anyway) shows its
      text with **Not now** only.
- [ ] **Not now** keeps it on the Desk.

## Remove

- [ ] **Remove** the watch on the iPhone (no passkey). The row is gone.
- [ ] Run the Shortcut again: "This watch was removed. Add it again on your phone."
