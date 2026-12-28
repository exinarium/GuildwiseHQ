# GWP-803: menu colours per mode (light menu in light mode)

## Question

The navigation menu (sidebar, tablet rail, phone drawer) is dark in light mode. The approved 2.0 design
(`docs/design/v2/GW2-05-DESIGN-SYSTEM.md`) gives light mode a light menu (`--side #e9ecf2`, `--side-fg #3b4252`,
`--side-label #5e687a`) and dark mode a dark menu (`#0b0f18`, `#c4cbda`, `#8f9ab0`). How do we build that, with every
menu state per mode, without changing the other surfaces that share the menu tokens today?

## Findings

### 1. Where the menu colours come from

- `apps/web/src/tokens.css` defines seven menu tokens: `--side-bg`, `--side-border`, `--side-fg`, `--side-fg-strong`,
  `--side-label`, `--side-hover`, `--side-active`. The light `:root` block holds the **dark** menu (`#0d1220`); the
  `[data-theme="dark"]` block only overrides `--side-bg #080b12`, `--side-border` (7 %) and `--side-active #171f36`,
  and inherits the rest from `:root`.
- `apps/web/src/index.css` maps them to Tailwind colours (`bg-side`, `text-side-fg`, `text-side-strong`,
  `text-side-label`, `bg-side-hover`, `bg-side-active`, `border-side-line`, lines 61-67) and sets the menu focus ring
  to lime: `.on-side :focus-visible { outline-color: var(--accent) }` (line 187).
- This was a deliberate 1.x decision: `docs/design/ui/decisions.md` item 2 ("Sidebar: always dark") and
  `docs/design/ui/design-system.md` section 1.7 ("Sidebar (dark in both themes)"). The approved 2.0 design system
  (2026-12-16) replaces it. Those two docs must be updated so they no longer contradict the code.

### 2. What the 2.0 design says about each state

GW2-05 lists only `--side`, `--side-fg` and `--side-label`. The other states are in the prototype stylesheet the
design names as its component source (`docs/design/v2/GW2-prototype-source.zip`, `src/app.css`):

| Element | Prototype rule | Light | Dark |
| --- | --- | --- | --- |
| Menu | `.side { background: var(--side); color: var(--side-fg) }` | `#e9ecf2` / `#3b4252` | `#0b0f18` / `#c4cbda` |
| Section heading | `.sl { color: var(--side-label) }` | `#5e687a` | `#8f9ab0` |
| Hover | `.ni:hover { background: rgb(255 255 255/.6); color: var(--fg) }`, `.dk .ni:hover { background: rgb(255 255 255/.06) }` | white 60 % on the menu, text `#12161f` | white 6 %, text `#f3f5f9` |
| Selected | `.ni.on { background: var(--surface); color: var(--fg); box-shadow: 0 1px 2px rgb(16 24 40/.10), 0 0 0 1px var(--line) }` | `#ffffff`, text `#12161f`, line `#e2e5ea` | `#0f141f`, text `#f3f5f9`, line `#262e3f` |
| Focus | `:focus-visible { outline: 2px solid var(--brand) }` | `#3446d9` | `#8796ff` |
| Search box | `.ks { background: var(--surface); color: var(--subtle) }` | `#ffffff` | `#0f141f` |
| Badge | `.ni .bd { background: var(--accent); color: #0d1220 }` | lime, ink text | same |
| Logo | `LOGO()`: ink tile `#0d1220`, white G, lime node, in both modes | ink tile | ink tile |

The design has no left "selected" bar; the app has a 3 px lime bar (`Sidebar.tsx` line 118). The design's rule is
"lime only for 'you are needed'; do not use lime as decoration", and lime on `#e9ecf2` is 1.07:1, so the bar cannot
stay lime in light mode.

### 3. The menu tokens are shared with surfaces that must not change

`bg-side` and friends are also used outside the menu, as an "always dark" ink surface:

| File | Use |
| --- | --- |
| `components/auth/AuthFrame.tsx:17` | sign-in brand panel (`bg-side text-white`, `Logo variant="dark"`) |
| `components/platform/PlatformShell.tsx:72-138` | platform admin header (`bg-side`, `text-side-strong`, `bg-side-active`, `text-side-label`, `hover:bg-side-hover`) |
| `components/ShiftLog.tsx:34,36,42` | log viewer (`bg-side`, `text-side-fg`, `text-side-label`) |
| `components/DevOpsPanel.tsx:420`, `components/RepoSetupStatus.tsx:166`, `pages/Workstations.tsx:715`, `components/workstations/AddCloudWorkstation.tsx:314`, `components/workstations/AddWorkstationWizard.tsx:297` | terminal / command blocks (`bg-side text-side-strong`) |

If only the `--side-*` values change, these turn light in light mode and the AuthFrame / PlatformShell white text
becomes unreadable. The card's constraint says to split a shared token and keep the other surfaces' values.

### 4. Menu components

All menu components already use the side tokens and contain no hex colours: `Sidebar.tsx` (SidebarBody, Item,
CountPill, CollapseButton), `AppShell.tsx` (tablet aside line 298, phone drawer line 470, drawer close button line 489),
`HealthLine.tsx`, `OrgSwitcher.tsx`, `ProjectSwitcher.tsx`, `UserMenu.tsx`. Mode-specific things that are not tokens
yet:

- `Sidebar.tsx:188` renders `<Logo variant="dark">` (white letters): unreadable on a light menu. `Logo` already has
  `variant="auto"` (ink letters in light, white in dark, switched by the `dark:` variant, which follows `data-theme`).
  `LogoMark` (collapsed rail) is an ink tile with a hairline and works on both backgrounds.
- `Sidebar.tsx:118` selected bar `bg-accent` (lime).
- `index.css:187` focus ring `var(--accent)` (lime).
- Fine as they are: `CountPill` (`bg-danger-solid text-white` 5.90:1, `bg-accent text-accent-fg` 14.76:1), the lime
  "New project / New card" button (design: lime for new project), `OrgMark` (white initials on a computed avatar hue,
  not a menu colour), Radix popovers (`bg-surface`, already mode-aware), the rail tooltip (`bg-fg text-canvas`).
- Not menu tokens, not changed: the phone top bar (`bg-canvas`, `text-fg`, already mode-aware), `MobileTabBar`
  (`bg-surface`, matches the design's `.tabbar`), `components/ui/Menu.tsx` (does not use side tokens).

### 5. Runtime switching

`public/theme-init.js` and `lib/useTheme.ts` set `<html data-theme>`; the system setting is followed through a
`prefers-color-scheme` listener. Every menu colour is a CSS custom property resolved from `[data-theme="dark"]`, so a
mode switch repaints the menu without a reload. Nothing to build here beyond keeping every value in tokens.

### 6. Design vs current dark values

Current dark menu: `#080b12` / `#b4bdd0` / `#8d98b0`; design dark: `#0b0f18` / `#c4cbda` / `#8f9ab0`. The card's
acceptance criterion says the dark menu "uses the design's dark-mode menu tokens" and the constraint says the design
is the source of truth, so **the design values win**. No owner question is needed. The light canvas (`#f5f6f8` vs
design `#f2f3f7`) is out of scope and stays as it is.

## Options

| | A. Split: menu keeps `--side-*` (now per mode), new `--ink-*` for the always-dark surfaces | B. New `--menu-*` family for the menu, `--side-*` stays dark | C. Change `--side-*` only |
| --- | --- | --- | --- |
| Menu names match the design (`--side`, `--side-fg`, `--side-label`) | yes | no | yes |
| Files touched | tokens/index.css + 1 line in Sidebar + 8 non-menu files (about 16 class renames) | tokens/index.css + 6 menu files (about 40 class renames) | tokens only |
| Other surfaces keep their colours | yes | yes | **no** (sign-in panel and platform header become unreadable) |
| Future readers | "side" = menu, "ink" = the design's `--ink` dark surface | two dark families with similar names | - |

**Recommendation: A.** The design's `--ink` token is `#0d1220`, exactly the current light value of the shared dark
surface, so the name is the design's own.

## Design

### Tokens (`apps/web/src/tokens.css`)

Every `--side-*` token is defined in **both** blocks (no inheritance from `:root`, so the dark menu can never fall
back to a light value). Values with "derived" are not in the design and are stated for the handoff note
(requirement 7).

| Token | Light (`:root`) | Dark (`[data-theme="dark"]`) | Source |
| --- | --- | --- | --- |
| `--side-bg` | `#e9ecf2` | `#0b0f18` | GW2-05 `--side` |
| `--side-fg` | `#3b4252` | `#c4cbda` | GW2-05 `--side-fg` |
| `--side-label` | `#5e687a` | `#8f9ab0` | GW2-05 `--side-label` |
| `--side-fg-strong` | `#12161f` | `#f3f5f9` | GW2-05 `--fg` (prototype hover / selected text) |
| `--side-hover` | `rgb(255 255 255 / 0.6)` (on the menu: `#f6f7fa`) | `rgb(255 255 255 / 0.06)` (`#1a1d26`) | prototype `.ni:hover` |
| `--side-active` | `#ffffff` | `#0f141f` | prototype `.ni.on` = GW2-05 `--surface` |
| `--side-active-shadow` | `0 1px 2px rgb(16 24 40 / 0.1), 0 0 0 1px #e2e5ea` | `0 1px 2px rgb(16 24 40 / 0.1), 0 0 0 1px #262e3f` | prototype `.ni.on` (line = GW2-05 `--line`) |
| `--side-field` (search box) | `#ffffff` | `#0f141f` | prototype `.ks` = `--surface` |
| `--side-border` (dividers, outlines) | `rgb(13 18 32 / 0.1)` (`#d3d6dd`) | `rgb(255 255 255 / 0.07)` (`#1c2028`) | **derived**: light = design `--ink` at 10 % (the design `--line #e2e5ea` is 1.07:1 on `#e9ecf2`, the dividers would vanish); dark = current value kept |
| `--side-ring` (focus) | `#3446d9` | `#8796ff` | GW2-05 `--brand` (prototype `:focus-visible`) |
| `--side-indicator` (3 px selected bar) | `#3446d9` | `#8796ff` | **derived**: GW2-05 `--brand`; replaces lime (design rule: no decorative lime; lime is 1.07:1 on the light menu) |

New "ink" family, **current values unchanged**, for the always-dark non-menu surfaces:

```css
:root {
  --ink: #0d1220;
  --ink-fg: #b4bdd0;
  --ink-fg-strong: #ffffff;
  --ink-label: #8d98b0;
  --ink-hover: rgb(255 255 255 / 0.06);
  --ink-active: #1e2740;
}
:root[data-theme="dark"] {
  --ink: #080b12;
  --ink-active: #171f36;
}
```

(Exactly today's `--side-*` values and inheritance, so these surfaces look the same in both modes.)

### Tailwind mapping (`apps/web/src/index.css`, `@theme inline`)

```css
--color-side: var(--side-bg);            /* existing */
...                                       /* existing side-fg, side-strong, side-label, side-hover, side-active, side-line */
--color-side-field: var(--side-field);
--color-side-ring: var(--side-ring);
--color-side-indicator: var(--side-indicator);
--shadow-side-active: var(--side-active-shadow);
--color-ink: var(--ink);
--color-ink-fg: var(--ink-fg);
--color-ink-strong: var(--ink-fg-strong);
--color-ink-label: var(--ink-label);
--color-ink-hover: var(--ink-hover);
--color-ink-active: var(--ink-active);
```

and `.on-side :focus-visible { outline-color: var(--side-ring); }`.

### Component changes

Menu (colours only, no layout or behaviour change):

- `components/shell/Sidebar.tsx`
  - line 188: `<Logo variant="dark" height={28} />` becomes `<Logo variant="auto" height={28} />`.
  - `Item` (line 113): selected `bg-side-active text-side-strong` gets `shadow-side-active`.
  - line 118: selected bar `bg-accent` becomes `bg-side-indicator`.
  - search button (line 204): add `bg-side-field`; keep `hover:bg-side-hover hover:text-side-strong`.
- `components/shell/AppShell.tsx`: no class change (`bg-side` on the tablet aside and the phone drawer follows the
  tokens). Only the JSDoc on line 91 ("dark sidebar") becomes "sidebar". Keep the edit to that one comment line:
  GWP-804 (same group) edits this file's top bar.
- `HealthLine.tsx`, `OrgSwitcher.tsx`, `ProjectSwitcher.tsx`, `UserMenu.tsx`: no change (they use side tokens only).

Non-menu surfaces (rename to ink, same colours):

- `components/auth/AuthFrame.tsx:17`: `bg-side` becomes `bg-ink`.
- `components/platform/PlatformShell.tsx`: `bg-side` becomes `bg-ink`, `text-side-strong` becomes `text-ink-strong`,
  `bg-side-active` becomes `bg-ink-active`, `text-side-label` becomes `text-ink-label`, `hover:bg-side-hover` becomes
  `hover:bg-ink-hover`. Leave its `text-white` / `bg-white/10` as they are (not the menu, same values).
- `components/ShiftLog.tsx`: `bg-side` becomes `bg-ink`, `text-side-fg` becomes `text-ink-fg`, `text-side-label`
  becomes `text-ink-label`.
- `DevOpsPanel.tsx:420`, `RepoSetupStatus.tsx:166`, `pages/Workstations.tsx:715`,
  `workstations/AddCloudWorkstation.tsx:314`, `workstations/AddWorkstationWizard.tsx:297`: `bg-side` becomes `bg-ink`,
  `text-side-strong` becomes `text-ink-strong`.

After the change, side utilities appear only in `components/shell/**` (the test below enforces it).

### Docs

- `docs/design/ui/design-system.md` section 1.7: replace the "dark in both themes" table with the per-mode table
  above (reference GW2-05), add the ink family, and change the focus line (around line 260) from "lime on the dark
  sidebar" to `--side-ring`.
- `docs/design/ui/decisions.md` item 2: mark as replaced by the 2.0 design (light menu in light mode, dark in dark).
- `docs/design/ui/layout-and-navigation.md:322` (lime focus on the dark sidebar) and `docs/design/ui/name.md:42` (logo
  on the ink sidebar): update to "menu follows the mode; logo `auto`".

### Measured contrast (WCAG 2.1, alpha colours composited on the menu background)

Light (menu `#e9ecf2`, hover `#f6f7fa`, selected `#ffffff`, search field `#ffffff`):

| Pair | Ratio | Needs |
| --- | --- | --- |
| item text `#3b4252` / menu | 8.50 | 4.5 |
| item text / hover | 9.39 | 4.5 |
| item text / search field | 10.06 | 4.5 |
| hover text `#12161f` / hover | 16.90 | 4.5 |
| selected text `#12161f` / selected | 18.10 | 4.5 |
| heading, role, kbd `#5e687a` / menu | 4.75 | 4.5 |
| `#5e687a` / hover | 5.25 | 4.5 |
| `#5e687a` / selected or search field | 5.62 | 4.5 |
| focus ring `#3446d9` / menu, hover, selected | 5.87, 6.48, 6.94 | 3 |
| selected bar `#3446d9` / menu, selected | 5.87, 6.94 | 3 |
| logo tile and wordmark `#0d1220` / menu | 15.78 | 3 |
| health dots: ok `#17724a`, warning `#b45f06`, failed ring `#c0262f`, loading `#5e687a` / menu | 5.01, 3.87, 4.99, 4.75 | 3 |
| badges: ink on lime, white on `#c0262f` | 14.76, 5.90 | 4.5 |

Dark (menu `#0b0f18`, hover `#1a1d26`, selected `#0f141f`, search field `#0f141f`):

| Pair | Ratio | Needs |
| --- | --- | --- |
| item text `#c4cbda` / menu | 11.77 | 4.5 |
| item text / hover | 10.34 | 4.5 |
| item text / search field | 11.32 | 4.5 |
| hover text `#f3f5f9` / hover | 15.42 | 4.5 |
| selected text `#f3f5f9` / selected | 16.87 | 4.5 |
| heading, role, kbd `#8f9ab0` / menu, hover, selected | 6.77, 5.94, 6.51 | 4.5 |
| focus ring `#8796ff` / menu, hover, selected | 7.15, 6.28, 6.87 | 3 |
| selected bar `#8796ff` / menu | 7.15 | 3 |
| wordmark `#ffffff` / menu (tile has a white hairline) | 19.16 | 3 |
| health dots: ok `#2fa56a`, warning `#f2b544`, failed ring `#c0262f`, loading `#8f9ab0` / menu | 6.12, 10.47, 3.25, 6.77 | 3 |
| badges: as light | 14.76, 5.90 | 4.5 |

Every pair passes. Dividers (`--side-border`, 1.23 light / 1.17 dark) and the selected background vs the menu are
decorative; the selected state is carried by the 3 px bar (at least 5.87:1), the stronger text and `aria-current`.

## Acceptance criteria mapped to the design

| Criterion | Where |
| --- | --- |
| Light menu `#e9ecf2`, item text `#3b4252` | `:root` `--side-bg`, `--side-fg`; unit test compares them with GW2-05 |
| Dark menu uses the design's dark tokens | dark block `#0b0f18` / `#c4cbda` / `#8f9ab0`; same test |
| Logo, selected, hover, focus ring, secondary text/icons, phone menu per mode | `Logo variant="auto"`; `--side-active` + shadow + indicator; `--side-hover`; `--side-ring`; `--side-label`; phone drawer is `bg-side` + `SidebarBody` |
| Switch without reload | every value is a custom property under `data-theme`; manual check plus the tester's E2E |
| WCAG AA in both modes and all states, ratios listed | table above; unit test recomputes them from tokens.css |
| No menu component hard-codes a mode-independent dark colour | ink split; static test over `components/shell` |
| Screenshots | test stage (see below) |

## Tests

New unit test `apps/web/src/test/menu-tokens.test.ts`. It reads source files the way `safe-area.test.tsx` and
`ai-signin.test.tsx` do (`readFileSync`), so it needs no CSS in jsdom:

1. Parse the `:root` and `:root[data-theme="dark"]` blocks of `tokens.css` (regex over `--name: value;`).
2. Every menu token (`side-bg`, `side-fg`, `side-fg-strong`, `side-label`, `side-hover`, `side-active`,
   `side-active-shadow`, `side-field`, `side-border`, `side-ring`, `side-indicator`) is declared in **both** blocks.
3. Parse the "Colour tokens, light" and "Colour tokens, dark" tables of `docs/design/v2/GW2-05-DESIGN-SYSTEM.md`;
   `--side-bg`/`--side-fg`/`--side-label` equal `--side`/`--side-fg`/`--side-label` per mode, and the light and dark
   `--side-bg` differ.
4. Contrast: a small `ratio()` helper (WCAG relative luminance, `rgb(r g b / a)` composited on `--side-bg`) checks the
   pairs in the tables above (text pairs at least 4.5, ring, indicator and icons at least 3) in both modes.
5. The ink tokens keep their old values (`--ink #0d1220` light / `#080b12` dark, `--ink-fg-strong #ffffff`,
   `--ink-active #1e2740` / `#171f36`): the regression guard for the sign-in panel, the platform header and the
   terminal blocks.
6. Static guard: no file under `components/shell/` contains a hex colour in a class or style, `bg-ink`, or
   `variant="dark"`; no `.tsx` outside `components/shell/` uses a side utility
   (`/\b(?:bg|text|border|shadow)-side(?:-[a-z]+)?\b/`); `index.css` has `.on-side :focus-visible` with
   `var(--side-ring)`.

Optional component check (in `nav-shell.test.tsx` style): render `SidebarBody` expanded and assert the logo renders
both images (`/brand/logo-hq.svg` with `dark:hidden`, `/brand/logo-hq-dark.svg` with `hidden dark:block`).

Regression: `mobile-shell.test.tsx`, `nav-shell.test.tsx`, `safe-area.test.tsx`, `card-back-shell.test.tsx`,
`releases-badge-shell.test.tsx`, then the full web unit suite. No test queries the logo by alt text (checked), so the
`auto` logo (`role="img"` with `aria-label`) breaks no query.

E2E and screenshots (tester, a new spec such as `e2e/tests/menu-colours.spec.ts`): in light and dark, at desktop and
phone width, check the computed `background-color` of `[data-testid="tablet-sidebar"]` and of the phone drawer,
toggle the theme through the user menu and check the colour changes without a reload, focus a menu item with the
keyboard, hover one, and save screenshots (selected, hovered, focused item; phone menu) for the card. No existing E2E
spec asserts menu colours, so no `e2e-change` is needed.

## Risks

- **Dark selected item is subtle by design**: `#0f141f` on `#0b0f18` is 1.04:1, darker than hover (`#1a1d26`). The
  selected state stays clear through the `#262e3f` line, the `#8796ff` bar (7.15:1) and the brighter text. If UAT finds
  it too weak, the follow-up is a dark-only token change (`--side-active` back to `#171f36`, 1.17:1), not a code change.
- **Selected bar changes from lime to brand in dark mode too.** This follows the design's lime rule; if the owner wants
  the lime bar kept in dark, it is one value (`--side-indicator: var(--accent)` in the dark block).
- **Group conflict**: GWP-804 edits `AppShell.tsx` (top bar). This card only touches the comment on line 91 there.
- The 1.x docs say "always dark"; leaving them unedited would invite a later "fix" back to dark. Update them in the
  same change.
- Out of scope, noted only: the platform header keeps the default focus ring (`#3446d9` on `#0d1220`, low contrast);
  it is not the app menu.
