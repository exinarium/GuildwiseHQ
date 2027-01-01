# APP-20: A check for children's apps before a release, on Linux: design

Date: 2027-01-01. Status: design for the builder. Base branch `development` (read at the current head). The starter this
card builds on (APP-18, `capacitor-web-game`) is **not on `development` yet**. This design was made against its build
branch `guildwise/app-18-file-exactly-one-card-owner-card-305-do` at `754e1ee98` (7 commits on top of `development`). Section 10
lists what is assumed from it. Nothing here touches `release/guildwise2.0`.

Sources: APP-4 report (section 7.2, section 7.3 "Store rules for children's apps (sources read 2027-01-01)", and section 12
card 7), the APP-18 design and its build branch, the APP-22 design (the same starter added later to an upload project),
and the store pages listed in 3.2.

## 0. The question

Card 7 of APP-4: a person who does not write code gets an app for iPhone, iPad and Android made from the starter.
Before a release, a check tells them in plain words what would stop the app in a children's category, or put it at risk.
The check:

- runs on Linux, offline, without a Mac, as part of the project's normal check;
- finds internet addresses, ad and analytics libraries, the advertising id, location permissions, links out without a
  parental gate, and a missing or wrong Apple privacy manifest;
- explains each finding in plain words and also writes it as JSON;
- drafts the Apple App Privacy and Google Play Data safety answers;
- takes all its rules from **one data file** with a source and a date for each rule.

Where does this go in the starter, what is the data model of that file, and how is it proved?

## 1. Findings (what the starter gives us, on the APP-18 branch)

| Fact | Where (APP-18 branch) |
|---|---|
| The template is TypeScript modules of **text constants**: each file a project gets is a string. `files.ts` merges `CONFIG_FILES`, `SHELL_FILES`, `SCRIPT_FILES`, `TEST_FILES` and the playbook into `CAPACITOR_WEB_GAME_FILES`, and `webGameWriteSteps()` turns them into write steps. JSON files (`package.json`, `capacitor.config.json`, `url-allow.json`) are made with `JSON.stringify(…, null, 2)`. | `packages/shared/src/stacks/starters/capacitor-web-game/{files,config,scripts,shell,tests,docs,pins}.ts` |
| The project's check is `pnpm run check` → `scripts/check.mjs`. It runs a fixed `STEPS` list (Lint, Unit tests, Web build, Defaults, Native defaults, Browser tests, Android, iOS in step, iPhone/iPad build). It prints a `Summary` and exits 1 if any step failed. `CHECK_SKIP` skips steps by name. The README calls this "the checks". No `test` script exists. | `scripts.ts` `CHECK`; `config.ts` `PACKAGE_JSON`, `README` |
| Project unit tests use `node:test`, with no extra packages: `test:unit` = `node --test "shell/test/*.test.mjs"`. | `config.ts`, `shell.ts` |
| `build-web.mjs` assembles `www/` (the game, `__shell/`, `__vendor/<pkg>@<v>/`, Capacitor libs in `__shell/lib/`). It **fails on any address left in `www/`** that `url-allow.json` does not allow. `check-defaults.mjs` has a `DENY` list of package names (ads, analytics, billing, browser, share, geolocation, `AD_ID`). It checks `package.json`, the Android gradle files and manifests, and `ios/App/CapApp-SPM/Package.swift`, plus the CSP and the addresses. | `scripts.ts` `BUILD_WEB`, `CHECK_DEFAULTS` |
| `url-allow.json` holds `[{ file, prefix, reason }]`. `file` is `*`, an exact path or a folder prefix. The starter's entries: `http://www.w3.org/` (XML names) and `https://capacitorjs.com/` in `www/__shell/lib/`. The example game adds three comment links of its vendored library. | `config.ts` `URL_ALLOW`; `apps/runner/test/fixtures/web-game-example/url-allow.json` |
| `native-defaults.mjs` removes `INTERNET`, sets `allowBackup="false"`, and writes `ios/App/App/PrivacyInfo.xcprivacy`: `NSPrivacyTracking` false, empty `NSPrivacyTrackingDomains`, empty `NSPrivacyCollectedDataTypes`, `NSPrivacyAccessedAPITypes` = UserDefaults with `CA92.1`. **It does not add the file to the Xcode target** (`project.pbxproj`). The APP-18 design leaves that to the Mac build card. `--check` only tests that the file exists and contains `NSPrivacyTracking`. | `scripts.ts` `NATIVE_DEFAULTS` |
| The link guard `links.js` cancels outside `a[href]`, `target=_blank` and `window.open` at run time. The only gated way out is `GameShell.openLink(url)`: it calls `askParent()`, which is off by default and returns `false`. | `shell.ts` `LINKS`, `SHELL`, `PARENT_GATE` |
| Template unit test: **"holds no web address except in the reviewed allow list"**. Every template file except `url-allow.json` must be free of `https?://`. Template scripts get around it with `'https:' + '//…'`. The playbook must equal `docs/WEB-GAME-APP-PLAYBOOK.md`. | `packages/shared/test/capacitor-web-game.test.ts` |
| Project lint: `biome check shell scripts tests`. `biome.json` `files.includes` = `shell/**`, `scripts/**`, `tests/**`, `*.ts`, `*.json`. | `config.ts` |
| Real proof (opt-in `AOM_WEB_GAME_REAL=1`, devbox): it creates the starter, puts in the Star Pond example game (with a CDN library vendored), runs `pnpm run check` and asserts summary lines. | `apps/runner/test/web-game-real.test.ts` |
| GuildwiseHQ's `pnpm lint` runs `scripts/check-plain-words.mjs` over user-facing text (old words such as runner or sandbox). | root `package.json` |

Consequences for this card:

1. The check is **another template file set** in the same style: a script, a rules JSON, a test, examples and a
   help page, written into every new project. The runner, the server and the bootstrap do not change.
2. The source addresses in the rules file conflict with the "no web address" template test. That test must allow
   `store-check/rules.json` too (a unit test change, not E2E).
3. `www/` is the bundle the check reads, so the check runs after the web build. In `check.mjs` it goes after the
   Android build: a merged Android manifest then exists and is read too (2.3).

## 2. Options compared

### 2.1 Where the check lives

| Option | Verdict |
|---|---|
| **A. In the template, run in the project** (`scripts/store-check.mjs`, `store-check/rules.json`, tests in `store-check/test/`) | **Chosen.** Every project made from the starter has it and can run it offline. A later store card or a person edits the rules file in the project. It fits APP-4 ("a check run by tests"), the card ("added to the starter and wired into its test command") and APP-22 (a shell added later carries the check too). |
| B. In GuildwiseHQ (runner or shared code) that reads a project | The project cannot run it by itself, and it needs a Guildwise computer. It goes against "runs as part of that project's normal test command". |
| C. Extend `check-defaults.mjs` | Mixes the starter's own floor (CSP, build scan) with store rules, and keeps rule text in code. This is refused by R4. |

### 2.2 Rules in data: how far

| Option | Verdict |
|---|---|
| Each rule holds its own code (a function in the script) | Breaks R4 ("adding or changing a rule means editing only this file"). |
| **A few generic matcher kinds in code, everything else in data** | **Chosen.** Four kinds (`lines`, `dependency`, `file-present`, `privacy-manifest`) and a fixed set of named file scopes. A rule picks a kind, scopes, patterns, allow/unless lists and its texts. A new rule of an existing kind needs only the data file. A brand-new kind of evidence needs code, and the validator says so in plain words. |
| A full query language | Too much for ~9 rules, and harder for a person to read. |

### 2.3 Android permissions: source manifest or merged manifest (planner's open point)

The merged manifest (`android/app/build/intermediates/merged_manifest*/…/AndroidManifest.xml`) shows permissions that
libraries add (for example `AD_ID` from an ads SDK). It only exists after a Gradle build, and Gradle is not always
available (offline, no SDK). **Decision:** always read the source manifest and the dependency lists, which catch the
libraries that add such permissions. Also read the merged manifest **when it exists**. In `check.mjs` the store check
runs after the Android step, so a normal full check reads a fresh merged manifest. A finding from it names that file.

### 2.4 Parental gate detection (planner's open point)

A parental gate cannot be proved by reading files. **Decision:** the only gate the check recognises is the starter's
own, `GameShell.openLink(…)` (and `GameShell.askParent`). A link, `window.open`, a `location` change to an outside
address, `navigator.share`, or a browser/share/app-launcher plugin in the person's code is reported as "not behind the
parental gate". The shell's own files (`www/__shell/`) and vendored libraries (`www/__vendor/`) are not searched for this
rule. The shell guards them at run time, and libraries often contain unused helpers. The help page says plainly that a
home-made gate is not recognised and a person must judge it.

### 2.5 Where the failing examples live

| Option | Verdict |
|---|---|
| Folders of fixture files (about 10 small apps) in every project | Clutters the person's repository. |
| Examples inside the rules file | Mixes test data with store rules that people edit. |
| **`store-check/test/examples.mjs`**: a clean app as a map of path → text, and per rule the files to change | **Chosen.** This is the same pattern as the template itself. The test writes each example to a temporary folder. A rule without an example fails the test (test plan 3). |

## 3. The design

### 3.1 Files (GuildwiseHQ)

| File | Change |
|---|---|
| `packages/shared/src/stacks/starters/capacitor-web-game/store-rules.ts` (new) | `STORE_RULES`: the rules data as one typed, data-only object. It holds no logic and is written into projects as `store-check/rules.json` with `JSON.stringify(STORE_RULES, null, 2) + '\n'`. Export the types (`StoreRule`, `StoreTouch`, …) for the tests. |
| `packages/shared/src/stacks/starters/capacitor-web-game/store-check.ts` (new) | `STORE_CHECK_FILES`: `scripts/store-check.mjs`, `store-check/rules.json`, `store-check/README.md` (the help page for the check), `store-check/test/examples.mjs`, `store-check/test/store-check.test.mjs`. Each is a text constant, like `scripts.ts`. |
| `…/capacitor-web-game/files.ts` | Spread `STORE_CHECK_FILES` into `CAPACITOR_WEB_GAME_FILES`. Export `STORE_RULES`. |
| `…/capacitor-web-game/config.ts` | `package.json` scripts: `check:store` = `node scripts/build-web.mjs && node scripts/store-check.mjs`; `test:unit` = `node --test "shell/test/*.test.mjs" "store-check/test/*.test.mjs"`; `lint` = `biome check shell scripts tests store-check/test`. `biome.json` `files.includes` + `store-check/test/**` (**not** `rules.json`: biome would reformat the generated JSON and fail lint). README: a "Store check" paragraph (3.8). |
| `…/capacitor-web-game/scripts.ts` `CHECK` | `Unit tests` step gets the second pattern. `Lint` gets `store-check/test`. New step `['Store check', node, ['scripts/store-check.mjs']]` **after `Android`, before `iOS in step`**. |
| `…/capacitor-web-game/docs.ts` and `docs/WEB-GAME-APP-PLAYBOOK.md` (kept equal) | Section 7 "Children's defaults" and section 8 "Checks to run": a short store-check paragraph, with the stores-decide sentence (3.8). |
| `docs/STACK-CATALOGUE.md` | In the `capacitor-web-game` section: one line on the store check, the `check:store` command, the output folder `build/store-check/`, and that the rules and sources are in `store-check/rules.json`. |
| `packages/shared/test/capacitor-web-game.test.ts` | "no web address" test: allow `store-check/rules.json` next to `url-allow.json`. |
| `packages/shared/test/capacitor-web-game-store-check.test.ts` (new) | 3.9. |
| `apps/runner/test/web-game-real.test.ts` | Expect `Store check: passed`. Assert `build/store-check/findings.json` has `passed: true` and the Apple draft says "Data Not Collected". Copy `build/store-check/` to `AOM_WEB_GAME_OUT`. |

No change in the runner code, server, web app, bootstrap or `check-defaults.mjs`. The `DENY` list there stays as the
starter's own floor. It also covers sign-in and push, which are not store rules. Its words are messages for builders,
not store findings.

### 3.2 Rules and sources (section 7.3, and what is added)

Section 7.3 sources (read 2027-01-01 by APP-4):

- **A-GL** `https://developer.apple.com/app-store/review/guidelines/`: 1.3 "Kids Category", 2.5.2 "Software
  Requirements", 5.1.4 "Kids".
- **A-KIDS** `https://developer.apple.com/app-store/kids-apps/`: the parental gate ("an adult-level task").
- **G-FAM** `https://support.google.com/googleplay/android-developer/answer/9893335`: "Families policies".

Added because 7.3 has no row for the privacy manifest and the two store forms. The privacy manifest is in 7.2 and the
forms are R3 of the card. All were read on 2027-01-01 in this design shift:

- **A-RR** `https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api`: "Starting
  May 1, 2024, apps that don't describe their use of required reason API in their privacy manifest file aren't accepted
  by App Store Connect."
- **A-PM** `https://developer.apple.com/documentation/bundleresources/privacy-manifest-files`: the keys of
  `PrivacyInfo.xcprivacy`. The page renders with script, so only its title loaded here. **The builder opens it and sets
  `read` to the day they actually read it.**
- **A-APD** `https://developer.apple.com/app-store/app-privacy-details/`: "Data that is processed only on device is not
  'collected'". The definitions of collect and tracking.
- **G-DS** `https://support.google.com/googleplay/android-developer/answer/10787469`: the Data safety form. The first
  question is "Does your app collect or share any of the required user data types?". The encryption and deletion questions
  come only after a "yes".

The builder notes on the card that A-RR, A-PM, A-APD and G-DS are additions to 7.3 (AC 6 says "match section 7.3").
They cover rules and drafts that 7.3 has no row for. Every 7.3 rule keeps its 7.3 source.

The rules (ids are stable; the texts are a proposal in plain words and may be polished; the `touches` are fixed by 7.3):

| id | Looks for | Touches (store, section, name, source) |
|---|---|---|
| `internet-address` | an `http(s)://`, `ws(s)://` or `//host` address in the bundle (`www/**` text files, `capacitor.config.json`) that `url-allow.json` does not allow | Apple 2.5.2 "Software Requirements" (A-GL); Apple 1.3 "Kids Category" (A-GL); Google "Families policies" (G-FAM) |
| `ads-library` | an ad SDK in `package.json`, the Android gradle files, the iOS package list, or the web files (incl. vendored) | Apple 1.3 "Kids Category" (A-GL); Google "Families policies" (G-FAM) |
| `analytics-library` | an analytics or crash-report SDK, in the same places | Apple 1.3 "Kids Category" and 5.1.4 "Kids" (A-GL); Google "Families policies" (G-FAM) |
| `advertising-id` | Android `com.google.android.gms.permission.AD_ID` (unless `tools:node="remove"`), `play-services-ads-identifier`; iOS `NSUserTrackingUsageDescription`, `ASIdentifierManager`, `advertisingIdentifier`, `ATTrackingManager`, `AdSupport`/`AppTrackingTransparency` | Google "Families policies" (G-FAM); Apple 5.1.4 "Kids" (A-GL) |
| `location-permission` | Android `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`; iOS `NSLocation…UsageDescription`; `@capacitor/geolocation`; `navigator.geolocation` in the game | Google "Families policies" (G-FAM); Apple 5.1.4 "Kids" (A-GL) |
| `link-out-without-gate` | see 2.4; `mailto:`, `tel:`, `sms:`, `itms-apps:`, `market:`, `intent:` count too | Apple 1.3 "Kids Category" (A-GL); Apple "Parental gates" (A-KIDS) |
| `purchase-library` | in-app purchase libraries (Google Play Billing, StoreKit use, RevenueCat, purchase plugins) | Apple 1.3 "Kids Category" (A-GL); Google "Families policies" (G-FAM) |
| `privacy-manifest-missing` | `ios/App/App/PrivacyInfo.xcprivacy` absent | Apple "Describing use of required reason API" (A-RR); Apple "Privacy manifest files" (A-PM) |
| `privacy-manifest-wrong` | the manifest says tracking true, lists tracking domains or collected data, or lacks the UserDefaults entry with `CA92.1` | Apple "Privacy manifest files" (A-PM); Apple 5.1.4 "Kids" (A-GL); Apple "Describing use of required reason API" (A-RR) |

`purchase-library` is not in the card's list. It is in 7.3 ("Purchases: only behind a parental gate" / Google "clearly
real money"), and the card says 7.3 wins. It reuses the library matcher, so it costs one rule and one example.

**Not checked (listed on the help page and in the report, from 7.3):** the age band and category, the age or content
rating questionnaires, the words "For Kids" in the store text, the privacy policy itself, Apple 4.2 (lasting value),
Google's target API level, Google's 12-tester closed test, and whether the Mac build puts `PrivacyInfo.xcprivacy` into
the app (APP-4 card 8).

Starting patterns (data, the builder finalises them; none may match the clean starter or the Star Pond proof):

- ads, npm or gradle or swift: `admob`, `play-services-ads(?!-identifier)`, `googlemobileads`, `applovin`,
  `unity3d\.ads|unity-ads`, `ironsource`, `chartboost`, `vungle`, `inmobi`, `facebook.*audience`, `@capacitor-community/admob`.
  Web: `adsbygoogle`, `googlesyndication`, `doubleclick`, `googletag\.`.
- analytics: npm `firebase`, `analytics`, `sentry`, `bugsnag`, `amplitude`, `mixpanel`, `segment`, `appsflyer`, `adjust`,
  `posthog`, `@capacitor-firebase/`. gradle `com\.google\.firebase`, `play-services-analytics`, `io\.sentry`,
  `appsflyer`, `com\.adjust`. swift `Firebase`, `Sentry`, `AppsFlyer`, `Adjust`, `Mixpanel`, `Amplitude`. Web
  `googletagmanager`, `google-analytics`, `\bgtag\(`, `\bfbq\(`, `connect\.facebook\.net`, `mixpanel\.init`,
  `amplitude\.`, `Sentry\.init`, `posthog\.init`, `plausible`, `hotjar`.
- purchases: npm `purchase|revenuecat`, gradle `com\.android\.billingclient`, swift or iOS code `StoreKit|RevenueCat|SKPaymentQueue`.

### 3.3 The data model (`store-check/rules.json`)

```jsonc
{
  "version": 1,
  "report": {
    "title": "Store check for a children's app",
    "notice": "The App Store and Google Play decide whether an app is accepted. Passing this check is no promise that they will accept this app.",
    "clean": "Nothing was found that breaks the children's rules this check knows.",
    "labels": { "where": "Where", "storeRule": "Store rule", "whatToDo": "What to do", "line": "line", "setting": "setting" },
    "notChecked": ["The age band and the category you choose in the stores.", "…"]
  },
  "drafts": {
    "heading": "DRAFT for a person to read, change and fill in by hand. This check sends nothing to any store.",
    "apple": {
      "title": "Apple App Store Connect: App Privacy",
      "source": "https://developer.apple.com/app-store/app-privacy-details/", "read": "2027-01-01",
      "questions": [
        { "id": "collects", "question": "Do you or your third-party partners collect data from this app?",
          "whenClean": "No. The label then reads \"Data Not Collected\". Saved progress stays on the device and is not collected.",
          "whenFound": "Probably yes. A person must check each of these before answering: {dataTypes}." },
        { "id": "tracking", "question": "Is data used to track people?", "whenClean": "No.",
          "whenFound": "A person must answer. The check found: {rules}." },
        { "id": "privacy-policy", "question": "Privacy policy address",
          "always": "Needed for an app in the Kids Category. Write one and fill in its address." }
      ]
    },
    "google": { "title": "Google Play Console: Data safety", "source": "https://support.google.com/googleplay/android-developer/answer/10787469", "read": "2027-01-01",
      "questions": [ { "id": "collects-or-shares", "question": "Does your app collect or share any of the required user data types?", "whenClean": "No. The form then shows \"No data collected\".", "whenFound": "…{dataTypes}…" },
                     { "id": "encrypted", "question": "Is all of the user data collected by your app encrypted in transit?", "onlyWhenFound": true, "whenFound": "A person must answer." },
                     { "id": "deletion", "question": "Do you provide a way for users to request that their data is deleted?", "onlyWhenFound": true, "whenFound": "A person must answer." },
                     { "id": "privacy-policy", "question": "Privacy policy address", "always": "Needed for an app made for children (Families policies). Write one and fill in its address." } ] }
  },
  "rules": [
    {
      "id": "advertising-id",
      "title": "Advertising id",
      "kind": "lines",
      "looksFor": [
        { "in": "android-manifest", "match": "android:name=\"(?<setting>com\\.google\\.android\\.gms\\.permission\\.AD_ID)\"", "unless": "tools:node=\"remove\"" },
        { "in": "android-gradle", "match": "(?<setting>play-services-ads-identifier)" },
        { "in": "ios-plist", "match": "<key>(?<setting>NSUserTrackingUsageDescription)</key>" },
        { "in": "ios-code", "match": "ASIdentifierManager|advertisingIdentifier|ATTrackingManager" }
      ],
      "message": "The app asks for the advertising id, a number that follows a person across apps.",
      "whatToDo": "Remove the advertising id. On Android remove the AD_ID permission or the library that adds it; on iPhone remove the tracking question and the advertising code.",
      "touches": [
        { "store": "Google Play", "section": "Families policies", "name": "Ads and data of children", "source": "https://support.google.com/googleplay/android-developer/answer/9893335", "read": "2027-01-01" },
        { "store": "Apple App Store", "section": "App Review Guideline 5.1.4", "name": "Kids", "source": "https://developer.apple.com/app-store/review/guidelines/", "read": "2027-01-01" }
      ],
      "privacy": { "apple": ["Identifiers: Device ID"], "google": ["Device or other IDs"] }
    }
    // … the other eight rules
  ]
}
```

Fields of a rule:

- `id`: unique, `^[a-z][a-z0-9-]*$`.
- `title`: short name for the summary.
- `kind`: one of `lines` | `dependency` | `file-present` | `privacy-manifest`.
- `looksFor`: kind-specific, see below. This is the "what it looks for" of R4.
- `message`: the rule's own sentence.
- `whatToDo`: what to do about it.
- `touches[]`: at least one entry of `{ store, section, name, source, read }`. `source` is an `https://` address and
  `read` is a `YYYY-MM-DD` date not in the future.
- `privacy`: optional. It lists data types for the drafts.

Matcher kinds:

- **`lines`**: `looksFor[]` of `{ in: <scope>, match: <regex>, flags?, unless?: <regex>, exclude?: [path prefix] }`,
  plus on the rule `allow?: [{file, prefix, reason}]` and `allowFiles?: ["url-allow.json"]`.
  - Each line of each file in the scope is tested.
  - A named group `url` is checked against the allow lists.
  - A named group `setting` becomes the finding's `setting`.
  - Matching is case-insensitive unless `flags` says otherwise.
- **`dependency`**: `looksFor[]` of `{ in: "npm", match }`. It is tested against each dependency name in
  `dependencies`, `devDependencies` and `optionalDependencies` of `package.json`. The line is the name's line in
  `package.json`. (Gradle and Swift dependency lines use `lines` with the scopes `android-gradle` and `ios-packages`.)
- **`file-present`**: `{ file }`. A finding when the file is absent (`setting` = the file path).
- **`privacy-manifest`**: `{ file, expect: { tracking: false, trackingDomains: [], collectedDataTypes: [], requiredReasons: { "NSPrivacyAccessedAPICategoryUserDefaults": ["CA92.1"] } } }`.
  - One finding per key that differs, with `setting` = the plist key and the line of that key.
  - A file that is not a readable plist gives one finding with `setting` = the whole file.
  - When the file is absent, nothing is reported (the `-missing` rule covers it).
  - Extra required-reason entries are allowed. A later plugin may need them.

Scopes (fixed in code, listed on the help page; `ios/App/App/public/` and `android/app/src/main/assets/public/`
copies are never read):

| Scope | Files |
|---|---|
| `web` | `www/**` text files (`html htm js mjs css json svg txt xml webmanifest`) |
| `web-code` | `web` without `www/__shell/` and `www/__vendor/` |
| `capacitor-config` | `capacitor.config.json` |
| `npm` | `package.json` dependency names (kind `dependency`) |
| `android-manifest` | `android/app/src/main/AndroidManifest.xml`, and each `android/app/build/intermediates/merged_manifest*/**/AndroidManifest.xml` when present |
| `android-gradle` | `android/**/*.gradle`, `android/**/*.gradle.kts`, not under `build/` or `.gradle/` |
| `ios-plist` | `ios/App/App/Info.plist` |
| `ios-code` | `ios/App/App/**/*.swift`, `*.m`, `*.h` (not `public/`) |
| `ios-packages` | `ios/App/CapApp-SPM/Package.swift`, `ios/App/Podfile` |

Rule texts never appear in the script. All user-facing words of the report come from `report`, `drafts` and the rules.
The only words in code are the rules-file errors (3.5), because they must work when the file is broken.

### 3.4 The script (`scripts/store-check.mjs`)

Node built-ins only (`node:fs`, `node:path`, `node:url`, `node:process`). It has no network module, no `fetch` and no
child process. It runs on Node 22 (GuildwiseHQ's tests) and 24 (the project). Its exports are for the tests:
`loadRules(file)`, `runChecks(root, rules)`, `renderReport(result, rules)`, `renderDrafts(result, rules)`,
`readPlist(text)` (a small XML plist reader: `dict`, `array`, `string`, `true`/`false`, `integer`, with the line of each
top-level key).

```
node scripts/store-check.mjs [--root <app folder>] [--rules <file>] [--out <folder>]
  --root   default: the project (the folder above scripts/)
  --rules  default: <project>/store-check/rules.json
  --out    default: <root>/build/store-check
```

Flow:

1. **Load and validate the rules** (3.5). On any problem, print each problem as one plain sentence, write nothing
   else, and exit **2**.
2. If `<root>/www/index.html` is missing, print "The app is not built yet, so there is nothing to check. Run pnpm run
   build:web first." and exit **2**. (`check:store` builds first. `check.mjs` has built it already.)
3. Run every rule and collect findings. Sort by rule order, then file, then line.
4. Write `<out>/report.txt`, `<out>/findings.json`, `<out>/privacy-drafts.md` and `<out>/privacy-drafts.json`. Print
   `report.txt` to stdout.
5. Exit **0** with no findings and **1** with any finding. The whole run is inside one `try`. An unexpected error
   prints "The store check stopped because of an unexpected problem: <message>", never a stack trace, and exits 2.

`report.txt` (all words from the rules file):

```
Store check for a children's app

The App Store and Google Play decide whether an app is accepted. Passing this check is no promise that they will accept this app.

1. The app asks for the advertising id, a number that follows a person across apps.
   Where: android/app/src/main/AndroidManifest.xml, line 12 (setting com.google.android.gms.permission.AD_ID)
   Store rule: Google Play, Families policies "Ads and data of children"; Apple App Store, App Review Guideline 5.1.4 "Kids"
   What to do: Remove the advertising id. …

Not checked here: …
```

`findings.json`:

```json
{
  "version": 1,
  "passed": false,
  "notice": "<report.notice>",
  "rulesFile": "store-check/rules.json",
  "findings": [
    {
      "rule": "advertising-id",
      "message": "…",
      "whatToDo": "…",
      "file": "android/app/src/main/AndroidManifest.xml",
      "line": 12,
      "setting": "com.google.android.gms.permission.AD_ID",
      "evidence": "<the matched text, at most 200 characters>",
      "touches": [ { "store": "Google Play", "section": "Families policies", "name": "…", "source": "https://…", "read": "2027-01-01" } ]
    }
  ]
}
```

`line` is `null` for a finding without a line (a missing file). Each entry of `touches` carries the **store** and the
**store rule** (`section` + `name`), so a finding that touches two stores lists both (AC 4). There is no timestamp, so
the output is deterministic for tests and diffs. This file is what a later card shows in Guildwise.

`privacy-drafts.md` / `.json`:

- The `drafts.heading` sits at the top of both.
- For each store, each question comes with its draft answer:
  - `whenClean` when no finding has `privacy` data;
  - otherwise `whenFound`, where `{dataTypes}` is the union of the findings' `privacy.<store>` lists and `{rules}` the
    titles of the rules found;
  - `always` in every case.
- `onlyWhenFound` questions are left out for a clean app, as on Google's form.
- An `internet-address` finding adds "Unknown: the app may send data to <host>" to `{dataTypes}` (the rule's
  `privacy.apple`/`google` = `["Unknown: the app may send data to {host}"]`, where `{host}` is filled in from the
  finding).

### 3.5 Validation of the rules file (AC 7, test plan 4)

All problems are collected and printed. Each sentence names the file:

- missing: "The rules file store-check/rules.json is missing. The store check cannot run without it."
- not JSON: "The rules file store-check/rules.json cannot be read: it is not valid JSON (line N)." (the line is taken
  from the `JSON.parse` position)
- no `rules` list, empty list, duplicate or bad `id`, missing `message`, `whatToDo` or `touches`;
- a touch without `source`, or a source that is not an `https://` address: "Rule \"ads-library\" has no source address
  for Google Play. Every store rule needs the address where it was read and the date it was read."
- a touch without `read`, a `read` that is not `YYYY-MM-DD`, or a date in the future;
- an unknown `kind` or scope: "Rule \"x\" uses \"y\", which this check does not know. Known: …";
- a pattern that is not a valid regular expression: "The pattern of rule \"x\" cannot be used: <first line of the
  message>";
- `report.notice`, `drafts.heading` or a draft question without text.

### 3.6 Tests in the project (`store-check/test/store-check.test.mjs`, `node:test`)

`examples.mjs` exports:

- `cleanApp()`: path → text for a built starter app. It holds:
  - `package.json` with the starter's deps;
  - `capacitor.config.json`;
  - `url-allow.json` (the starter's);
  - `www/index.html`, with the CSP and the shell tags as `build-web` makes them, a `GameShell.openLink(…)` button, and
    an `a href="level2.html"` link;
  - `www/game.js`;
  - `www/img/star.svg` with the w3.org namespace (shows the allow list works);
  - `www/__shell/links.js` containing `window.open` (shows the exclusion);
  - `android/app/src/main/AndroidManifest.xml` after native-defaults;
  - `android/app/build.gradle`, `android/capacitor.settings.gradle`, `android/variables.gradle`;
  - `ios/App/App/Info.plist`, `ios/App/App/PrivacyInfo.xcprivacy` (the starter's), `ios/App/CapApp-SPM/Package.swift`;
  - `ios/App/App/AppDelegate.swift`.

  Addresses are written as `'https:' + '//…'` (template test).
- `FAILING`: `{ [ruleId]: { change: { [path]: text | null }, expect: { file, line?, setting? } } }`. It holds one entry
  per rule, each hitting **only** that rule:
  - `internet-address`: `fetch('https://api.example.org/score')` in `www/game.js`;
  - `ads-library`: `@capacitor-community/admob` in `package.json`;
  - `analytics-library`: `implementation 'com.google.firebase:firebase-analytics:…'` in `android/app/build.gradle`;
  - `advertising-id`: the AD_ID `uses-permission` in the manifest;
  - `location-permission`: `NSLocationWhenInUseUsageDescription` in `Info.plist`;
  - `link-out-without-gate`: `<a href="mailto:parent@example.org">` in `www/index.html` (no http, so it does not also
    hit `internet-address`);
  - `purchase-library`: `com.android.billingclient:billing` in gradle;
  - `privacy-manifest-missing`: the manifest set to `null`;
  - `privacy-manifest-wrong`: `NSPrivacyTracking` `<true/>`.

Tests (they mirror the card's test plan):

1. The clean app gives exit 0, `findings: []`, `passed: true`. The Apple draft answer contains "Data Not Collected".
   The Google draft answer contains "No data collected". Both drafts start with `drafts.heading`.
2. For each rule in `rules.json`, its example gives exit 1 and **exactly one** finding:
   - `rule` = id, `message` = `rule.message`, `whatToDo` = `rule.whatToDo`, `touches` deep-equal `rule.touches`;
   - `file`/`line`/`setting` as expected;
   - `report.txt` contains the message, the file and every touch's store and section.
3. Every rule has an example, and every example names a rule. Every touch has an `https://` source and a valid, past
   `read` date.
4. Rules-file errors, one case each: missing file, broken JSON, a touch without source, a touch without read, an unknown
   kind, a bad pattern. Each gives exit 2, and stderr contains the plain sentence. stderr and stdout contain no
   `    at `, `Error:` or `SyntaxError`.
5. For each failing example, `findings.json` and `report.txt` agree: every message, what-to-do and file from JSON
   appears in the text, and the finding counts match.
6. The `analytics-library` example: the Apple answer is the `whenFound` text with the rule's data types, the Google
   answer also includes the encryption and deletion questions, and both carry the heading.
7. `report.txt` contains `report.notice`. `store-check/README.md` and `README.md` contain the same sentence.
8. Extra detection cases (not the per-rule proofs; only that the rule is among the findings):
   - an analytics script in the web files, an ads SDK in `Package.swift`, and `ACCESS_FINE_LOCATION` in the manifest;
   - `window.open` in the game and `navigator.share`;
   - AD_ID with `tools:node="remove"` is **not** reported;
   - an address allowed by `url-allow.json` is not reported;
   - a merged manifest under `android/app/build/intermediates/` is read.
9. The script has no network: its text contains no `node:http`, `node:https`, `node:net`, `fetch(`, `child_process`.

### 3.7 Wiring

- `pnpm run check:store` is the documented single command (builds `www/`, then checks). It gives exit 0 when clean
  and 1 with findings (2 for a broken rules file or an unbuilt app).
- `pnpm run check` (the project's normal check) runs the **Store check** step after **Android** and prints
  `Store check: passed|failed` in the summary. `pnpm run test:unit` (inside the check's Unit tests step) runs the
  store-check tests with the rest. `CHECK_SKIP=Store check` skips it like other steps.

### 3.8 Docs (AC 8)

- `store-check/README.md` (new, in each project: "the starter's page for the check"):
  - what it is for;
  - the command;
  - what it looks at (the rules table in words, the scopes);
  - what it does not look at (`notChecked`);
  - where the outputs are (`build/store-check/…`);
  - that the drafts are for a person and nothing is sent;
  - how to change or add a rule (edit `store-check/rules.json`, add an example in `store-check/test/examples.mjs`;
    a rule without an example or source fails the tests);
  - that only the starter's gate is recognised;
  - the notice sentence, word for word.
- `README.md` (project) "Checks": one paragraph on `pnpm run check:store` and the same sentence.
- The playbook (both copies) gets the same short paragraph, and docs/STACK-CATALOGUE.md gets one line.

All these texts are plain words: no "SDK", "manifest" or "regex" without a short explanation, and no agent or tool
names. GuildwiseHQ's `pnpm lint` plain-words check runs over the new TS strings.

### 3.9 Tests in GuildwiseHQ (vitest, run by the builder)

`packages/shared/test/capacitor-web-game-store-check.test.ts`:

- Writes the template's `scripts/store-check.mjs`, `store-check/**` and `README.md` to a temp folder (`mkdtempSync`
  under `os.tmpdir()`). Runs `process.execPath --test store-check/test/` there and expects exit 0, with the output in
  the failure message. This runs every project test of 3.6 on Linux in the repository's own suite.
- `store-check/rules.json` equals `JSON.stringify(STORE_RULES, null, 2) + '\n'` and parses.
- The rule ids are exactly the nine of 3.2. Every 7.3 rule cites only sources in the set {A-GL, A-KIDS, G-FAM} plus the
  listed additions for the manifest rules, and every `read` is a valid date.
- No rule `message` or `whatToDo`, and not the notice, appears in `scripts/store-check.mjs` (no rule text in code).
- `package.json` has `check:store`, `test:unit` includes `store-check/test`, and `check.mjs` has the `Store check` step
  after `Android`.
- The updated "no web address" test. The playbook equality test stays as it is.

`apps/runner/test/web-game-real.test.ts` (opt-in, devbox): `Store check: passed` in the summary, and Star Pond's
`findings.json` has `passed: true`. This is the manual run on a fresh project. The builder reads `report.txt` and
`privacy-drafts.md` as a non-programmer would and attaches them to the card.

## 4. Data model and API

There is no server, runner or database change. The new data is `store-check/rules.json` (3.3) and the outputs
`build/store-check/{report.txt,findings.json,privacy-drafts.md,privacy-drafts.json}`. The shared package exports
`STORE_RULES` and its types.

## 5. Risks

| Risk | Mitigation |
|---|---|
| A pattern matches the real starter or the Capacitor libraries (false finding on a clean app) | Vendored and shell files are kept out of `link-out-without-gate`. The real devbox run of the starter with Star Pond must pass. Patterns are data, so they can be fixed without code. |
| A pattern is too narrow and misses a real SDK | There is a second wall: the existing `DENY` list of `check-defaults.mjs`. The help page says the check is no promise. New names are a data change. |
| `PrivacyInfo.xcprivacy` exists but is not in the Xcode target (APP-18 left it out) | Listed under "not checked" and left for the Mac build card (APP-4 card 8). Record it as a follow-up if APP-18 lands without it. |
| Stale merged manifest from an earlier build | The finding names the `build/…` file. A fresh `pnpm run check` rebuilds it first. |
| Biome reformats `rules.json` and the lint fails | `rules.json` stays out of the lint scope (3.1). |
| Source pages change | Each touch has `read`. A later store card re-reads and updates the dates in data only. |
| A home-made parental gate is reported | Intended. The message says "not behind the parental gate of this app", and the help page says a person judges a home-made gate. |
| Projects made before this card have no store check | Only new projects (and APP-22's add-later) get it. That is out of scope here. |

## 6. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| One documented command, Linux, offline, exit 0/non-zero, part of the normal test command | 3.4, 3.7 (`check:store`, the `Store check` step, `test:unit`) | 3.6 test 1 and 2; 3.9 (check.mjs step); real run |
| Finds each kind (address, ads, analytics, AD_ID, location, ungated link, missing or wrong manifest) | 3.2, 3.3 | 3.6 tests 2 and 8 |
| Plain words: what, where, store + section + name, what to do; no stack trace or jargon | 3.3 texts, 3.4 report, 3.5 | 3.6 tests 2 and 4; plain-words lint; the builder's manual read |
| JSON with rule id, store, store rule, file, line or setting, message, what to do | 3.4 `findings.json` | 3.6 test 5 |
| Drafts for Apple and Google, question by question, marked draft, nothing sent | 3.3 `drafts`, 3.4 | 3.6 tests 1, 6 and 9 |
| One data file with id, looks-for, store, store rule, message, what to do, source, date; matches 7.3; no code change | 3.2, 3.3 | 3.6 test 3; 3.9 (ids, sources, no rule text in the script) |
| Missing, broken or sourceless rules file: plain words, fails, no crash | 3.5 | 3.6 test 4 |
| Report and page say the stores decide | 3.3 `notice`, 3.8 | 3.6 test 7 |
| Clean example, and one failing example per rule with its own sentence | 3.6 `examples.mjs` | 3.6 tests 1–3, run by 3.9 on Linux |
| Branch from development; existing repo and starter tests pass | 3.1 | the full `packages/shared` and `apps/runner` unit suites, the starter template tests, root lint |

## 7. Order of work for the builder

1. Wait until APP-18 has merged into `development`. Compare the landed starter with section 10 and adjust the paths.
2. `store-rules.ts` (data), then `store-check.ts` (script, README, examples, test), wired into `files.ts`.
3. `config.ts` (scripts, biome, README) and `scripts.ts` (`CHECK` steps), the playbook in both places, and
   STACK-CATALOGUE.
4. The vitest files (3.9) and the update of the "no web address" test.
5. Run `pnpm --filter @aom/shared test`, the `apps/runner` unit suite and root `pnpm lint`. The opt-in real run on
   devbox (`AOM_WEB_GAME_REAL=1`, as in APP-18) needs the network and the Android SDK. Attach `report.txt` and
   `privacy-drafts.md` from it to the card.
6. Note on the card: the sources added beyond 7.3 (3.2), and the `purchase-library` rule (from 7.3).

## 8. E2E

No E2E spec changes. The project's `tests/e2e` are unchanged, and the store check is a `node:test` suite.

## 9. What was left out on purpose

- There is no Guildwise screen for the findings. `findings.json` is its input, for a later card.
- There is no automatic fixing. The what-to-do text tells the builder or the person what to change.
- The rules do not cover sign-in or push notifications. They are not in 7.3 and stay in `check-defaults` `DENY`.

## 10. Assumptions about unlanded dependencies (APP-18)

1. The starter lands as on its build branch at `754e1ee98`: template text modules under
   `packages/shared/src/stacks/starters/capacitor-web-game/`, merged in `files.ts` into `CAPACITOR_WEB_GAME_FILES`, with
   JSON files made by `JSON.stringify`. If it is wrong, put `STORE_CHECK_FILES` wherever the template's files are
   collected. The script and the data do not change.
2. `scripts/check.mjs` has a `STEPS` list with the step names above, and the `package.json` scripts
   `test:unit`/`lint`/`build:web`/`check`. If it is wrong, wire the store check into whatever the project's check
   command is, after the web build (and after the Android build if there is one).
3. `build-web.mjs` builds `www/` with `__shell/` and `__vendor/`, and `url-allow.json` has the `{file, prefix, reason}`
   shape. If it is wrong, change the scope `web-code` exclusions and the allow reader.
4. `native-defaults.mjs` writes `ios/App/App/PrivacyInfo.xcprivacy` as in 1 (tracking false, empty lists, UserDefaults
   `CA92.1`) and leaves the Android manifest without `INTERNET`, AD_ID or location. If it is wrong, the clean starter
   fails the check. Fix the starter default (in scope here: the card's clean example must pass), not the rule.
5. The template test "holds no web address except in the reviewed allow list" and the playbook equality test exist as
   on the branch. If they are different, adapt the exemption for `store-check/rules.json` to the landed test.
6. `apps/runner/test/web-game-real.test.ts` exists with the summary-line list. If it is wrong, add the store-check
   assertions to whatever real proof APP-18 landed.
