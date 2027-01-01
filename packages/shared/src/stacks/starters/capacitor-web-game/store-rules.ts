/**
 * The store rules for children's apps, as data only. Written into each project as store-check/rules.json; the check
 * (scripts/store-check.mjs) holds no rule text. Sources as read for the APP-4 report (section 7.3), plus the privacy
 * manifest and the two store forms.
 */

export interface StoreTouch {
  store: string;
  section: string;
  name: string;
  source: string;
  read: string;
}

export interface StoreLook {
  in?: string;
  match?: string;
  flags?: string;
  unless?: string;
  file?: string;
  expect?: {
    tracking: boolean;
    trackingDomains: string[];
    collectedDataTypes: string[];
    requiredReasons: Record<string, string[]>;
  };
}

export interface StoreRule {
  id: string;
  title: string;
  kind: 'lines' | 'dependency' | 'file-present' | 'privacy-manifest';
  looksFor: StoreLook[];
  allowFiles?: string[];
  message: string;
  whatToDo: string;
  touches: StoreTouch[];
  privacy?: { apple: string[]; google: string[] };
}

export interface StoreDraftQuestion {
  id: string;
  question: string;
  whenClean?: string;
  whenFound?: string;
  always?: string;
  onlyWhenFound?: boolean;
}

export interface StoreDraft {
  title: string;
  source: string;
  read: string;
  questions: StoreDraftQuestion[];
}

export interface StoreRules {
  version: 1;
  report: {
    title: string;
    notice: string;
    clean: string;
    found: string;
    labels: {
      where: string;
      storeRule: string;
      whatToDo: string;
      line: string;
      setting: string;
      notChecked: string;
    };
    notChecked: string[];
  };
  drafts: {
    title: string;
    heading: string;
    labels: { source: string; read: string; answer: string };
    apple: StoreDraft;
    google: StoreDraft;
  };
  rules: StoreRule[];
}

const READ = '2027-01-01';

/** Apple App Review Guidelines (1.3 Kids Category, 2.5.2 Software Requirements, 5.1.4 Kids). */
const A_GL = 'https://developer.apple.com/app-store/review/guidelines/';
/** Apple's page on apps for kids, with the parental gate. */
const A_KIDS = 'https://developer.apple.com/app-store/kids-apps/';
/** Google Play Families policies. */
const G_FAM = 'https://support.google.com/googleplay/android-developer/answer/9893335';
/** Added to section 7.3: required reason API, privacy manifest files, App Privacy details, Data safety. */
const A_RR =
  'https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api';
const A_PM = 'https://developer.apple.com/documentation/bundleresources/privacy-manifest-files';
const A_APD = 'https://developer.apple.com/app-store/app-privacy-details/';
const G_DS = 'https://support.google.com/googleplay/android-developer/answer/10787469';

const apple = (section: string, name: string, source = A_GL): StoreTouch => ({
  store: 'Apple App Store',
  section,
  name,
  source,
  read: READ,
});
const google = (name: string): StoreTouch => ({
  store: 'Google Play',
  section: 'Families policies',
  name,
  source: G_FAM,
  read: READ,
});

const KIDS_CATEGORY = apple('App Review Guideline 1.3', 'Kids Category');
const KIDS_DATA = apple('App Review Guideline 5.1.4', 'Kids');

export const STORE_RULES: StoreRules = {
  version: 1,
  report: {
    title: "Store check for a children's app",
    notice:
      'The App Store and Google Play decide whether an app is accepted. Passing this check is no promise that they will accept this app.',
    clean: "Nothing was found that breaks the children's rules this check knows.",
    found: 'Found {count} thing(s) to change before the app goes to the stores.',
    labels: {
      where: 'Where',
      storeRule: 'Store rule',
      whatToDo: 'What to do',
      line: 'line',
      setting: 'setting',
      notChecked: 'Not checked here (a person must look at these in the stores):',
    },
    notChecked: [
      'The age band and the category you choose in the stores.',
      'The age and content rating questions of the stores.',
      'The words of the store page, for example "For Kids" or "For Children".',
      'The privacy policy itself: you must write one and give its address to both stores.',
      'Whether the game has lasting value for the App Store (Apple guideline 4.2).',
      'The Android version the app is made for (Google asks for a recent one).',
      'The closed test with 12 testers that Google asks of new personal accounts.',
      'Whether the iPhone and iPad build puts the Apple privacy file into the app; that is checked on a Mac.',
      'A question for grown-ups that you made yourself: only the one that comes with this app is recognised.',
    ],
  },
  drafts: {
    title: 'Privacy answers for the stores',
    heading: 'DRAFT for a person to read, change and fill in by hand. This check sends nothing to any store.',
    labels: { source: 'Where this form is described', read: 'read on', answer: 'Draft answer' },
    apple: {
      title: 'Apple App Store Connect: App Privacy',
      source: A_APD,
      read: READ,
      questions: [
        {
          id: 'collects',
          question: 'Do you or your third-party partners collect data from this app?',
          whenClean:
            'No. The label then reads "Data Not Collected". Saved progress stays on the device and is not collected.',
          whenFound: 'Probably yes. A person must check each of these before answering: {dataTypes}.',
        },
        {
          id: 'tracking',
          question:
            'Is data from this app used to track people across apps and web sites of other companies?',
          whenClean: 'No.',
          whenFound: 'A person must answer. The check found: {rules}.',
        },
        {
          id: 'privacy-policy',
          question: 'Privacy policy address',
          always: 'Needed for an app in the Kids Category. Write one and fill in its address.',
        },
      ],
    },
    google: {
      title: 'Google Play Console: Data safety',
      source: G_DS,
      read: READ,
      questions: [
        {
          id: 'collects-or-shares',
          question: 'Does your app collect or share any of the required user data types?',
          whenClean: 'No. The form then shows "No data collected".',
          whenFound: 'Probably yes. A person must check each of these before answering: {dataTypes}.',
        },
        {
          id: 'encrypted',
          question: 'Is all of the user data collected by your app encrypted in transit?',
          onlyWhenFound: true,
          whenFound: 'A person must answer. The check found: {rules}.',
        },
        {
          id: 'deletion',
          question: 'Do you provide a way for users to request that their data is deleted?',
          onlyWhenFound: true,
          whenFound: 'A person must answer. The check found: {rules}.',
        },
        {
          id: 'privacy-policy',
          question: 'Privacy policy address',
          always:
            'Needed for an app made for children (Families policies). Write one and fill in its address.',
        },
      ],
    },
  },
  rules: [
    {
      id: 'internet-address',
      title: 'Internet address',
      kind: 'lines',
      looksFor: [
        { in: 'web', match: '(?<url>\\b(?:https?|wss?)://[^\\s"\'<>)\\]`]+)' },
        { in: 'web', match: '["\'(](?<url>//[a-z0-9-]+(?:\\.[a-z0-9-]+)+[^\\s"\'<>)]*)' },
        { in: 'capacitor-config', match: '(?<url>\\b(?:https?|wss?)://[^\\s"\'<>)\\]`]+)' },
      ],
      allowFiles: ['url-allow.json'],
      message:
        'The app holds an internet address, so it may load something from the internet or send something there.',
      whatToDo:
        'Put the file the address points to inside the game, or remove the address. If it is only a name that is never loaded, add it to url-allow.json with the reason.',
      touches: [
        apple('App Review Guideline 2.5.2', 'Software Requirements'),
        KIDS_CATEGORY,
        google('Apps for children work without sending their data out'),
      ],
      privacy: {
        apple: ['Unknown: the app may send data to {host}'],
        google: ['Unknown: the app may send data to {host}'],
      },
    },
    {
      id: 'ads-library',
      title: 'Advertising library',
      kind: 'lines',
      looksFor: [
        {
          in: 'npm',
          match:
            'admob|googlemobileads|applovin|unity-ads|ironsource|chartboost|vungle|inmobi|facebook.*audience',
        },
        {
          in: 'android-gradle',
          match:
            'play-services-ads(?!-identifier)|admob|googlemobileads|applovin|unity3d\\.ads|unity-ads|ironsource|chartboost|vungle|inmobi|audience-network',
        },
        {
          in: 'ios-packages',
          match: 'admob|googlemobileads|applovin|unity-?ads|ironsource|chartboost|vungle|inmobi',
        },
        { in: 'web', match: 'adsbygoogle|googlesyndication|doubleclick\\.net|googletag\\.' },
      ],
      message: 'The app holds a library that shows advertising.',
      whatToDo:
        'Remove the advertising library and every place that uses it. An app for children shows no advertising.',
      touches: [KIDS_CATEGORY, google('Ads in apps for children')],
      privacy: {
        apple: ['Identifiers: Device ID', 'Usage Data: Advertising Data'],
        google: ['Device or other IDs', 'App activity: App interactions'],
      },
    },
    {
      id: 'analytics-library',
      title: 'Analytics or crash report library',
      kind: 'lines',
      looksFor: [
        {
          in: 'npm',
          match: 'firebase|analytics|sentry|bugsnag|amplitude|mixpanel|segment|appsflyer|adjust|posthog',
        },
        {
          in: 'android-gradle',
          match:
            'com\\.google\\.firebase|firebase-analytics|firebase-crashlytics|play-services-analytics|io\\.sentry|bugsnag|appsflyer|com\\.adjust|mixpanel|amplitude',
        },
        {
          in: 'ios-packages',
          match: 'Firebase|Sentry|Bugsnag|AppsFlyer|Adjust|Mixpanel|Amplitude',
          flags: '',
        },
        {
          in: 'web',
          match:
            'googletagmanager|google-analytics|\\bgtag\\(|\\bfbq\\(|connect\\.facebook\\.net|mixpanel\\.init|amplitude\\.getInstance|Sentry\\.init|posthog\\.init|plausible\\.io|hotjar',
        },
      ],
      message: 'The app holds a library that counts how the app is used or sends crash reports.',
      whatToDo:
        'Remove the library and every place that uses it. An app for children does not send what a child does to other companies.',
      touches: [KIDS_CATEGORY, KIDS_DATA, google('Data of children and the libraries that collect it')],
      privacy: {
        apple: ['Usage Data: Product Interaction', 'Diagnostics: Crash Data'],
        google: ['App activity: App interactions', 'App info and performance: Crash logs'],
      },
    },
    {
      id: 'advertising-id',
      title: 'Advertising id',
      kind: 'lines',
      looksFor: [
        {
          in: 'android-manifest',
          match: 'android:name="(?<setting>com\\.google\\.android\\.gms\\.permission\\.AD_ID)"',
          unless: 'tools:node="remove"',
        },
        { in: 'android-gradle', match: '(?<setting>play-services-ads-identifier)' },
        { in: 'ios-plist', match: '<key>(?<setting>NSUserTrackingUsageDescription)</key>' },
        {
          in: 'ios-code',
          match:
            'ASIdentifierManager|advertisingIdentifier|ATTrackingManager|import AdSupport|import AppTrackingTransparency',
          flags: '',
        },
      ],
      message: 'The app asks for the advertising id, a number that follows a person across apps.',
      whatToDo:
        'Remove the advertising id. On Android remove the AD_ID permission or the library that adds it; on iPhone and iPad remove the tracking question and the advertising code.',
      touches: [google('Ads and data of children'), KIDS_DATA],
      privacy: { apple: ['Identifiers: Device ID'], google: ['Device or other IDs'] },
    },
    {
      id: 'location-permission',
      title: 'Location',
      kind: 'lines',
      looksFor: [
        {
          in: 'android-manifest',
          match:
            'android:name="(?<setting>android\\.permission\\.ACCESS_(?:FINE|COARSE|BACKGROUND)_LOCATION)"',
          unless: 'tools:node="remove"',
        },
        { in: 'ios-plist', match: '<key>(?<setting>NSLocation\\w*UsageDescription)</key>' },
        { in: 'npm', match: 'geolocation' },
        { in: 'web-code', match: 'navigator\\.geolocation' },
      ],
      message: 'The app asks where the device is.',
      whatToDo:
        'Remove the location permission and the code that asks for the location. An app for children does not ask where a child is.',
      touches: [google('Location of children'), KIDS_DATA],
      privacy: { apple: ['Location: Precise Location'], google: ['Location: Precise location'] },
    },
    {
      id: 'link-out-without-gate',
      title: 'Link out of the app',
      kind: 'lines',
      looksFor: [
        {
          in: 'web-code',
          match:
            'href\\s*=\\s*["\']?\\s*(?<url>(?:https?:|wss?:|mailto:|tel:|sms:|itms-apps:|itms-appss:|market:|intent:|//)[^"\'\\s>]*)',
          unless: 'GameShell\\.(?:openLink|askParent)',
        },
        {
          in: 'web-code',
          match: 'target\\s*=\\s*["\']?_blank',
          unless: 'GameShell\\.(?:openLink|askParent)',
        },
        { in: 'web-code', match: '\\bwindow\\.open\\s*\\(', unless: 'GameShell\\.(?:openLink|askParent)' },
        {
          in: 'web-code',
          match:
            '\\blocation(?:\\.href)?\\s*=\\s*["\'](?:https?:|mailto:|tel:|sms:|itms-apps:|market:|intent:|//)|\\blocation\\.(?:assign|replace)\\s*\\(\\s*["\'](?:https?:|mailto:|tel:|sms:|itms-apps:|market:|intent:|//)',
          unless: 'GameShell\\.(?:openLink|askParent)',
        },
        {
          in: 'web-code',
          match: '\\bnavigator\\.share\\s*\\(',
          unless: 'GameShell\\.(?:openLink|askParent)',
        },
        { in: 'npm', match: '@capacitor/browser|@capacitor/share|@capacitor/app-launcher|inappbrowser' },
      ],
      message:
        'The game has a link or a button that leaves the app (to a web site, a store, mail, a phone number or sharing) and is not behind the parental gate of this app.',
      whatToDo:
        'Remove the link, or open it with GameShell.openLink so that a grown-up has to answer a question first. Switch the grown-up question on in shell/settings.js.',
      touches: [KIDS_CATEGORY, apple('Apps for kids', 'Parental gates', A_KIDS)],
    },
    {
      id: 'purchase-library',
      title: 'Purchases',
      kind: 'lines',
      looksFor: [
        { in: 'npm', match: 'purchase|revenuecat|billing' },
        { in: 'android-gradle', match: 'com\\.android\\.billingclient|revenuecat' },
        { in: 'ios-packages', match: 'StoreKit|RevenueCat|purchases-ios', flags: '' },
        { in: 'ios-code', match: 'import StoreKit|SKPaymentQueue|RevenueCat', flags: '' },
      ],
      message: 'The app holds a library for buying things inside the app.',
      whatToDo:
        'Remove the purchase library. If the app must sell something, a grown-up has to answer a question first, and the store pages must say clearly that it costs real money.',
      touches: [KIDS_CATEGORY, google('Purchases in apps for children')],
      privacy: { apple: ['Purchases: Purchase History'], google: ['Financial info: Purchase history'] },
    },
    {
      id: 'privacy-manifest-missing',
      title: 'Apple privacy file missing',
      kind: 'file-present',
      looksFor: [{ file: 'ios/App/App/PrivacyInfo.xcprivacy' }],
      message:
        'The Apple privacy file (PrivacyInfo.xcprivacy) is missing, so Apple cannot see what the app collects.',
      whatToDo: 'Run node scripts/native-defaults.mjs to write the privacy file again, then commit it.',
      touches: [
        apple('Privacy manifest', 'Describing use of required reason API', A_RR),
        apple('Privacy manifest', 'Privacy manifest files', A_PM),
      ],
    },
    {
      id: 'privacy-manifest-wrong',
      title: 'Apple privacy file not right',
      kind: 'privacy-manifest',
      looksFor: [
        {
          file: 'ios/App/App/PrivacyInfo.xcprivacy',
          expect: {
            tracking: false,
            trackingDomains: [],
            collectedDataTypes: [],
            requiredReasons: { NSPrivacyAccessedAPICategoryUserDefaults: ['CA92.1'] },
          },
        },
      ],
      message:
        'The Apple privacy file (PrivacyInfo.xcprivacy) does not say what an app for children must say: no tracking, no data collected, and why the app saves progress on the device.',
      whatToDo:
        'Run node scripts/native-defaults.mjs to write the privacy file again, then commit it. If something really is collected, a person must decide what to write.',
      touches: [
        apple('Privacy manifest', 'Privacy manifest files', A_PM),
        KIDS_DATA,
        apple('Privacy manifest', 'Describing use of required reason API', A_RR),
      ],
      privacy: {
        apple: ['What the Apple privacy file says is collected or used for tracking'],
        google: ['What the Apple privacy file says is collected'],
      },
    },
  ],
};
