# Guildwise 2.0 design set

## What this folder is

This folder is the reference for every 2.0 screen. Later 2.0 work points at these files: the words, the states
and the behaviour of each screen come from here.

The design documents sometimes mention `boards/` or `prototype.html`. Those paths describe the owner's working
folder. Here the set is flat: the prototype is `GW2-prototype.html`, and the board pictures are the
`GW2-boards-*.pdf` files and `GW2-boards-png.zip`.

## Open the prototype

Open `GW2-prototype.html` straight from the checkout in a browser: double-click it, or open
`file:///<path to your checkout>/docs/design/v2/GW2-prototype.html`. No server, no build and no network are needed.

Screens are reached through the links in the page; each screen has its own `#/...` address. The page tries to load
the Geist typeface from Google Fonts; offline it uses the system font instead, and nothing else needs the network.
The prototype has no server and fakes every wait: it shows behaviour, it is not code to copy.

## Files

- `GW2-00-START-HERE.md`: start here; what the set is and the rules for building from it.
- `GW2-01-SPEC.md`: the requirements. Section 4: the words on the screens (use them as written). Section 5: the
  numbered requirements, each tied to screens and work items. Section 8: the owner's decisions.
- `GW2-02-SCREENS.md`: every screen in words: route, state, exact text, actions.
- `GW2-03-DESIGN-NOTES.md`: why, what today looks like, what changed from round 1, open decisions.
- `GW2-04-BUILD-CARDS.md`: the work in build order, with sizes and dependencies.
- `GW2-05-DESIGN-SYSTEM.md`: colours, type, components, writing rules.
- `GW2-boards-1-first-run.pdf`: pictures of the first-run boards.
- `GW2-boards-2-new-project.pdf`: pictures of the new-project boards.
- `GW2-boards-3-working-day.pdf`: pictures of the working-day boards.
- `GW2-boards-4-settings.pdf`: pictures of the settings boards.
- `GW2-boards-5-phone-and-watch.pdf`: pictures of the phone and watch boards.
- `GW2-boards-png.zip`: the 81 round-2 boards as separate PNG images (file name = board name, for example
  `fr-01-welcome.png`).
- `GW2-prototype-source.zip`: the prototype's source (JavaScript stored as `.js.txt`, CSS, icons), its build script
  and its click-through test; for reading only, nothing in it is built or run here.
- `GW2-prototype.html`: the running prototype, the reference for behaviour.
- `GW2-round1-boards-corrected.zip`: the 76 earlier (round 1) boards with corrections, as PNG images, for the
  screens round 2 did not redraw.

GW2-02-SCREENS names the PDF for each group of screens.

## Do not edit

These files are copies of the owner's design set. Do not edit, reformat, rename or unpack them in place. Changes
come from the owner as a new version of the set. The Markdown files start with a short metadata block from the
owner's document store; it is part of the copy.
