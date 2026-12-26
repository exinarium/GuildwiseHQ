---
title: "GW2-05-DESIGN-SYSTEM"
kind: file
status: approved
version: 1
document_id: 7dd70486-4bf3-4715-aa0d-cc08e9075d01
approved_at: 2026-12-16T08:05:23.099Z
tags: ["gw2"]
---
# Guildwise 2.0 design system (as used in the prototype)

Direction kept from the earlier 2.0 designs: calm surface, loud signal. Quiet cards on a cool canvas, one ink hero per screen, and **lime only for "you are needed"** (the Desk badge, the "things need you" banner, the new-project button, the approve-with-passkey button, the watch's recommended answer). Do not use lime as decoration.

Type: Geist for text, Geist Mono for keys, hashes and commands. Body 14/20. Page title 24/30, weight 600. First-run title 32/38.
Shape: cards 16 px radius with a 1 px line and a faint shadow; buttons and inputs 8 px; large buttons 12 px; pills and chips fully round.
Touch: on screens up to 820 px wide, buttons, inputs and pills are at least 44 px high and the sidebar becomes a bottom tab bar.
Layout switches by the width of the app container, not the window (container queries), so the same code serves computer and phone.

## Colour tokens, light

| Token | Value |
| --- | --- |
| `--canvas` | `#f2f3f7` |
| `--surface` | `#fff` |
| `--sunken` | `#eef0f4` |
| `--line` | `#e2e5ea` |
| `--control` | `#838c9f` |
| `--fg` | `#12161f` |
| `--muted` | `#4b5365` |
| `--subtle` | `#5e687a` |
| `--brand` | `#3446d9` |
| `--brand-h` | `#2b3bc0` |
| `--brand-text` | `#2d3dc4` |
| `--brand-soft` | `#e8ebfd` |
| `--brand-soft-fg` | `#2433a8` |
| `--accent` | `#d4f24a` |
| `--accent-line` | `#b9d633` |
| `--success` | `#17724a` |
| `--success-soft` | `#e3f4eb` |
| `--success-soft-fg` | `#0f5a38` |
| `--warning` | `#9a5b00` |
| `--warning-soft` | `#fcefd2` |
| `--warning-soft-fg` | `#7a4500` |
| `--danger` | `#c0262f` |
| `--danger-soft` | `#fbe5e7` |
| `--danger-soft-fg` | `#9e1c25` |
| `--info` | `#0a64b4` |
| `--info-soft` | `#e1effb` |
| `--info-soft-fg` | `#084e8c` |
| `--neutral-soft` | `#e9ecf1` |
| `--neutral-soft-fg` | `#3b4252` |
| `--ink` | `#0d1220` |
| `--side` | `#e9ecf2` |
| `--side-fg` | `#3b4252` |
| `--side-label` | `#5e687a` |
| `--violet` | `#6d28d9` |
| `--violet-soft` | `#ede7fb` |
| `--sans` | `'Geist',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif` |
| `--monof` | `'Geist Mono',ui-monospace,Menlo,Consolas,monospace` |

## Colour tokens, dark (class `dk`)

| Token | Value |
| --- | --- |
| `--canvas` | `#080b12` |
| `--surface` | `#0f141f` |
| `--sunken` | `#151b28` |
| `--line` | `#262e3f` |
| `--control` | `#6f7a93` |
| `--fg` | `#f3f5f9` |
| `--muted` | `#a9b3c6` |
| `--subtle` | `#8f9ab0` |
| `--brand` | `#8796ff` |
| `--brand-h` | `#a2adff` |
| `--brand-text` | `#a9b4ff` |
| `--brand-soft` | `#1c2347` |
| `--brand-soft-fg` | `#c7ceff` |
| `--neutral-soft` | `#1b2231` |
| `--neutral-soft-fg` | `#c4cbda` |
| `--success-soft` | `#10291f` |
| `--success-soft-fg` | `#7be0ae` |
| `--warning-soft` | `#2f2410` |
| `--warning-soft-fg` | `#f2c36b` |
| `--danger-soft` | `#33151a` |
| `--danger-soft-fg` | `#ff9aa3` |
| `--info-soft` | `#102338` |
| `--info-soft-fg` | `#8cc7ff` |
| `--violet-soft` | `#241a45` |
| `--side` | `#0b0f18` |
| `--side-fg` | `#c4cbda` |
| `--side-label` | `#8f9ab0` |
| `--success` | `#4fcb8e` |
| `--warning` | `#f2b544` |
| `--danger` | `#ff7a85` |
| `--info` | `#62b3ff` |

Stage colours on boards: Spec `#7c3aed`, Build `#2563eb`, Review `#ca8a04`, Test `#0f766e`, Done `#15803d`.

## Components

Named as in the prototype's stylesheet (in GW2-prototype-source.zip, `src/app.css`).

| Component | Class | Use |
| --- | --- | --- |
| Card | `.card`, header `.ch`, padding `.cp` | Every grouped block |
| Button | `.btn`; primary `.p`; lime `.ac`; ink `.ink`; ghost `.g`; danger `.dg`; sizes `.sm`, `.lg` | One primary per view. Lime only for "needs you" actions |
| Chip | `.chip` with `.s` ok, `.w` warning, `.d` danger, `.b` brand, `.i` info, `.v` violet, `.ac` lime | State labels |
| Option row | `.opt`, selected `.on`, with `.rad` | Single choice with an explanation under each option |
| Step card | `.stepcard` `.now` / `.done` / `.todo` | Setup hub |
| Check row | `.check` `.ok` / `.run` / `.need` / `.bad` / `.wait` | Preflight and job steps |
| Callout | `.callout` with `.w`, `.d`, `.s`, `.i`, `.b` | One sentence of context with an icon |
| Recommendation | `.rec` | Ada's recommendation on a Desk item |
| Banner | `.banner` | "N things need you" |
| Hero | `.hero` with the Guild ring | Current project, one per screen |
| Stat | `.stat` | Small number with label |
| List row | `.li` | Rows inside a card |
| Modal / sheet | `.scrim` + `.modal` | Centered on computer, bottom sheet on phone |
| Tab bar | `.tabbar` | Phone navigation with the lime plus |
| Empty state | `.empty` | Icon, one line, one sentence, one button |
| Watch | `.watch`, `.wcard`, `.wbtn` | Watch notification layout |

## Writing rules used on the screens

- Say what happens, in the user's words: "No keys to make", not "SSH-less authentication".
- Every failure says what happened, that nothing is broken (when true), and offers the next step as a button.
- Product words: Computer, Team, private space, Balanced and Strict, Desk, Routine, Needs your passkey.
- No terminal commands on any first-run screen except under "I prefer a terminal".
