---
title: Phones and watches
summary: Adding a phone by scanning a code, what each device may decide, what your wrist may decide, quiet hours and Send a test.
keywords: [phone, watch, wrist, notifications, passkey, QR, pairing, quiet hours, Wear OS, Apple Watch, devices]
order: 12
---

**Settings > Phones and watches** shows where decisions reach you, and what each device may decide. Open it from **Settings**.

## Add a phone by scanning a code {#add-a-phone}

1. On your computer, open **Settings > Phones and watches** and choose **Add a device**. The page **Decide from your phone and your wrist** shows a code.
2. **1. Scan with your phone.** The code opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications.
3. On the phone, tap **Use passkey** and confirm with your fingerprint or face. The phone makes its own passkey and is signed in with it.
4. When the app is not installed yet, the phone offers **Add to Home Screen** (on iPhone, use Share, then “Add to Home Screen”). In the installed app the offer is not shown.
5. Tap **Allow notifications**. Your computer then shows “{name} is connected.” and the phone appears in the list, without a reload.

Showing a code asks you to confirm it's you first (your two-factor code, or your password), because the phone gets its own way to sign in. The code works once and only for five minutes. Showing a new code ends the old one. A code that has expired or was already used shows "This code has expired or was already used. Show a new code on your computer." and adds nothing; choose **Show a new code** on the computer.

On iPhone, notifications work only in the installed app, which keeps its own sign-in. Open the app from the Home Screen and choose **Sign in with a passkey** on the sign-in page.

## Your watch {#watch}

**2. Approve from your watch.** Routine decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey.

- **Wear OS and Galaxy Watch**: buttons on your wrist, straight from your Android phone. Nothing to install. Choose **Turn on**.
- **Apple Watch**: shows each decision. A tap opens it on your iPhone. To answer on the watch itself, add **Apple Watch answers** (below).

Use **Send a test to my wrist** to check it, then **Done** (or **Skip for now**).

## Apple Watch answers {#apple-watch-answers}

Answer routine decisions on your Apple Watch with the Guildwise Shortcut: **Yes**, **No**, **Not now**, or speak an answer. Anything that needs your passkey (code merges, releases, secrets, spending, deleting, new access for an agent, finishing anyway) shows its text with **Not now** only: decide it on your phone.

- **Add.** On your iPhone, open **Settings > Phones and watches** and choose **Add Apple Watch answers**. Name the watch, choose **Confirm it's you** and use your passkey. The watch key is shown once: **Copy watch key** and paste it into the Shortcut when it asks. The key leaves the page after 60 seconds. Then run the Shortcut once on your watch; the page says the watch is connected.
- **Use.** Run **Answer Guildwise** from a complication or with Siri. Each answer is held 30 seconds, with **Undo** on the watch and on your phone, and then goes through the Desk like any other answer. The card thread and **What you decided** say it came from your watch.
- **Renew.** A watch key lives 30 days, or 14 days without use. **Renew** asks for your passkey on the phone and gives it 30 more days; the key stays the same.
- **Remove.** **Remove** stops the key at once, without a passkey. An answer still inside its 30 seconds is not sent.
- **Limits.** At most 20 answers an hour and 60 a day. Going over, or five refused answers in a row, turns the watch key off and tells your phone: add the watch again.
- **A lost watch.** Remove it on your phone straight away. Removing the passkey it was added with, or a password reset, also turns it off.

With the wrist set to **Nothing: just tell me**, the watch shows what is waiting and answers nothing but **Not now**. Keep a passcode and wrist detection on: a watch must be personal.

## What each device may decide {#may-decide}

Each device in the list says what it may decide:

- **Passkey · may decide everything**: a computer with your passkey.
- **Passkey for sign-in · routine decisions only**: a phone added by scanning a code. Its passkey signs you in, but it does not approve items that need your passkey (code merges, releases, approval steps): approve those with the passkey of your computer.
- **No passkey · routine decisions only**: any other device that gets notifications.

With the wrist set to **Nothing: just tell me**, phones and watches show **Nothing: just tell me** instead of routine decisions.

The server checks every answer again when it arrives; nothing a phone or watch sends decides what an item is.

**Remove** takes a device off the list. A phone added by scanning a code is also signed out, and its passkey can no longer sign in.

A phone that signed in by scanning but never allowed notifications is listed under **Signed in, no notifications**, with **Remove**, so a passkey that can still sign in is never hidden.

Resetting your password, changing it, recovering your two-factor login, and being removed from your last organization all end every phone passkey: the phones are signed out and have to be added again (a password change keeps only the device you changed it on).

## What your wrist may decide {#wrist-policy}

The card **What your wrist may decide** has two choices. It is the same setting as **Answer from notifications** in Settings.

- **Routine decisions** (On unless you change it): answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.
- **Nothing: just tell me**: the watch shows what is waiting. You decide on the phone. A notification then carries only **Review**, which opens the Desk.

Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.

## Quiet hours {#quiet-hours}

Hold routine decisions between the start and the end you choose (in your own time zone). Anything blocking a release still comes through. When quiet hours end, the held decisions that still wait on you are sent (at most five at once); the rest show as waiting on the Desk and in the app badge.

## Send a test {#send-a-test}

**Send a test** sends a test notification to all devices or to the one you choose. It carries the buttons your wrist policy allows; pressing them changes nothing. The page then says how many devices it reached, or "The test could not be delivered. Remove the device and add it again."
