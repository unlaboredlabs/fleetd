// The app's Expo config. Native projects are generated from it (`expo prebuild`) on each build, never kept in git.
//
// Hubs are often plain HTTP on a tailnet, at any address, so cleartext is allowed everywhere: ATS's arbitrary loads on
// iOS (scripts/ats.ts checks nothing cancels it), usesCleartextTraffic on Android. The key goes over that link as the
// desktop app's does.
//
// Builds read these from the environment:
// - FLEETD_APP_ID: the bundle id and Android package (default sh.fleetd.app). A self-built, signed app needs its own:
//   an Apple team can't sign another's id.
// - FLEETD_BUILD_NUMBER: the build's number (CFBundleVersion, versionCode), which each store upload must raise; the
//   release workflow uses its run number. It is also the version's PATCH: the app is 0.MINOR.<build> (0.9.214), as
//   fleetd's builds are 0.MINOR.PATCH, with MINOR fleetd's own (.github/release/minor), so each upload's version goes
//   up too, as the App Store asks of a version after one it took. Without it, 0.MINOR.0. Neither is in the runtime
//   version: the fingerprint leaves the version and build numbers out.
// - FLEETD_UPDATES_CERT: a code signing certificate (PEM) for over-the-air updates (D219). Without it the app takes no
//   updates at all: an unsigned bundle is never loaded. FLEETD_UPDATES_CHANNEL (edge or stable, default edge) is the
//   expo-channel-name it asks FLEETD_UPDATES_URL (default https://fleetd.sh/updates; a fork with its own certificate
//   sets its own) for, with its runtime version and platform: scripts/updates.ts writes those manifests on each
//   release, and site/cloudflare/worker.mjs routes the headers to them.
// - FLEETD_GOOGLE_SERVICES_FILE: the Firebase project's google-services.json, for FCM on Android. Without it the app
//   builds and runs, and gets no notifications: Android gives it no push token.
// - FLEETD_ANDROID_KEYSTORE: a keystore that signs release builds (plugins/android-signing.js), else debug-signed.
// - EXPO_PUBLIC_FLEETD_ACCOUNTS_URL and EXPO_PUBLIC_FLEETD_WORKOS_CLIENT_ID: fleetd cloud's accounts service and WorkOS
//   client id, both public, which Metro inlines into the bundle (src/cloud/config.ts). With both, the first screen
//   offers Sign In beside Use Your Own Hub. Releases set both (mobile-release.yml, and build-release.yml for their
//   over-the-air updates); a build without them is the self-hosted app.
// - EXPO_PUBLIC_FLEETD_SHARE_USAGE: "1" builds in what a fleetd cloud team's phone tells PostHog, and its switch in
//   Settings (src/metricsDevice.ts); without it none of that is kept or sent. No release sets it yet: the App Store's
//   and Google Play's privacy answers come first (.github/release/mobile-env.sh).
// - FLEETD_APP_LINKS: "1" once Apple's App ID and its provisioning profile have Associated Domains (without them a signed
//   iOS build fails): the phone's camera then opens Open on your phone's QR code, https://fleetd.sh/phone#…, straight in
//   the app, on both platforms, for a build signed as site/.well-known says. Any other opens the page in the browser.
//
// The runtime version is the native fingerprint, which takes in this config (not the build number): the release's
// update job (build-release.yml) resolves it with the same settings, so a build gets only bundles made for it, and a
// native change, or another URL or channel, gives builds a runtime version older bundles don't match.
//
// `scheme` registers fleetd:// links: a pairing QR code (`fleetd://pair?hub=…&code=…`) scanned with iOS's Camera opens
// the app, which pairs with it. Sign In's page comes back on fleetd://signin/callback, which the system's auth session
// (expo-web-browser) takes itself.
//
// Notifications use the platforms' own push, APNs and FCM, through `fleetd push-relay`, never Expo's push service
//. The iOS Notification Service Extension that opens them comes from plugins/notification-service.
//
// "fleetd" in iOS's share sheet, which sends text, links and images from other apps into a chat, is the Share
// Extension from plugins/share-extension.
//
// fleetd's Shortcuts actions (Open Chat, Send Message and the rest, D289) are App Intents in the app's own target, from
// plugins/app-intents: no extension, so no App ID or profile of their own.
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";

const appId = process.env.FLEETD_APP_ID || "sh.fleetd.app";
const updatesCert = process.env.FLEETD_UPDATES_CERT || undefined;
const build = /^\d+$/u.test(process.env.FLEETD_BUILD_NUMBER ?? "") ? process.env.FLEETD_BUILD_NUMBER : undefined;
const channel = process.env.FLEETD_UPDATES_CHANNEL === "stable" ? "stable" : "edge";
const updatesUrl = process.env.FLEETD_UPDATES_URL || "https://fleetd.sh/updates";
const appLinks = process.env.FLEETD_APP_LINKS === "1";
const googleServices = process.env.FLEETD_GOOGLE_SERVICES_FILE || undefined;

/** 0.MINOR.<build>, MINOR from fleetd's `.github/release/minor` ("0.9"); a copy of app/mobile alone reads 0.0. */
const versionOf = (projectRoot: string): string => {
  const minorFile = resolve(projectRoot, "../../.github/release/minor");
  const minor = existsSync(minorFile) ? readFileSync(minorFile, "utf8").trim() : "0.0";
  return `${/^\d+\.\d+$/u.test(minor) ? minor : "0.0"}.${build ?? "0"}`;
};

/** Apple's names for the data the app collects (ios.privacyManifests). */
const COLLECTED = [
  // The account's name, and a vault address's name, email, phone and postal address agents fill in.
  "NSPrivacyCollectedDataTypeName",
  "NSPrivacyCollectedDataTypeEmailAddress",
  "NSPrivacyCollectedDataTypePhoneNumber",
  "NSPrivacyCollectedDataTypePhysicalAddress",
  // Cards in the vault for agents' checkouts: sealed, but fleetd's servers open them to fill them in.
  "NSPrivacyCollectedDataTypePaymentInfo",
  // Chats with bots and messages between people in a workspace.
  "NSPrivacyCollectedDataTypeEmailsOrTextMessages",
  // What went wrong on a screen: the error's first words and stack, the screen, the build and update, the phone's model
  // and iOS version (appErrors.ts), kept in the workspace's log, on fleetd's servers for a fleetd cloud workspace.
  "NSPrivacyCollectedDataTypeCrashData",
  // Photos sent in a chat, and profile and project pictures.
  "NSPrivacyCollectedDataTypePhotosorVideos",
  // Files, shared text and links, memory, skills, vault logins and notes.
  "NSPrivacyCollectedDataTypeOtherUserContent",
  // The fleetd account and person ids.
  "NSPrivacyCollectedDataTypeUserID",
  // The push token notifications go to, and the phone's name under Devices.
  "NSPrivacyCollectedDataTypeDeviceID",
] as const;

/**
 * What a build that shares usage and errors (src/metricsDevice.ts) sends PostHog, which is analytics too: the screens
 * opened and steps taken, the errors, and the random ids they go under. In the manifest, so in the runtime version: a
 * bundle that sends reaches no build whose manifest doesn't say so.
 */
const ANALYSED = process.env.EXPO_PUBLIC_FLEETD_SHARE_USAGE === "1" ? ["NSPrivacyCollectedDataTypeProductInteraction", "NSPrivacyCollectedDataTypeCrashData", "NSPrivacyCollectedDataTypeUserID"] : [];
const collected = (type: string) => ({
  NSPrivacyCollectedDataType: type,
  NSPrivacyCollectedDataTypeLinked: true,
  NSPrivacyCollectedDataTypeTracking: false,
  NSPrivacyCollectedDataTypePurposes: [
    ...((COLLECTED as readonly string[]).includes(type) ? ["NSPrivacyCollectedDataTypePurposeAppFunctionality"] : []),
    ...(ANALYSED.includes(type) ? ["NSPrivacyCollectedDataTypePurposeAnalytics"] : []),
  ],
});

export default ({ projectRoot }: ConfigContext): ExpoConfig => ({
  name: "fleetd",
  slug: "fleetd",
  scheme: "fleetd",
  version: versionOf(projectRoot),
  orientation: "portrait",
  icon: "./assets/icon.png",
  // Light and dark follow the phone's setting; App.tsx sets the root view's color to match (expo-system-ui).
  userInterfaceStyle: "automatic",
  backgroundColor: "#000000",
  // tsconfig.json's `paths` are for the typechecker alone (the desktop modules find React's types there): Metro
  // resolves React itself (metro.config.js).
  experiments: { tsconfigPaths: false },
  // A bundle runs only on the native build it was made for: the fingerprint changes with any native dependency.
  runtimeVersion: { policy: "fingerprint" },
  updates: updatesCert
    ? {
        enabled: true,
        url: updatesUrl,
        requestHeaders: { "expo-channel-name": channel },
        checkAutomatically: "ON_LOAD",
        fallbackToCacheTimeout: 0,
        // Expo reads it relative to the project.
        codeSigningCertificate: relative(projectRoot, resolve(updatesCert)),
        codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
      }
    : { enabled: false },
  ios: {
    bundleIdentifier: appId,
    // iOS's light, dark and tinted appearances; every icon is rendered from its masters (app/icon/) by `npm run icons`.
    icon: { light: "./assets/icon.png", dark: "./assets/icon-dark.png", tinted: "./assets/icon-tinted.png" },
    ...(build === undefined ? {} : { buildNumber: build }),
    supportsTablet: true,
    ...(appLinks ? { associatedDomains: ["applinks:fleetd.sh"] } : {}),
    infoPlist: {
      // Arbitrary loads alone: NSAllowsLocalNetworking, NSAllowsArbitraryLoadsForMedia or
      // NSAllowsArbitraryLoadsInWebContent would make iOS ignore it, and an exception domain overrides it for its hosts.
      NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
      NSLocalNetworkUsageDescription: "fleetd connects to your workspace on your network.",
      ITSAppUsesNonExemptEncryption: false,
    },
    // What the app sends that fleetd cloud keeps, for the App Store's privacy report; App Store Connect's App Privacy
    // answers say the same (artifact app-store-listing). Each is linked to the person's account, for the app to
    // work (and see ANALYSED), and never for tracking.
    // Expo merges it into the PrivacyInfo.xcprivacy that already lists the API reasons React Native's pods declare.
    privacyManifests: {
      NSPrivacyTracking: false,
      NSPrivacyTrackingDomains: [],
      NSPrivacyCollectedDataTypes: [...new Set<string>([...COLLECTED, ...ANALYSED])].map(collected),
    },
  },
  android: {
    package: appId,
    ...(build === undefined ? {} : { versionCode: Number(build) }),
    adaptiveIcon: {
      backgroundColor: "#f7f3ec",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: false,
    ...(appLinks ? { intentFilters: [{ action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: "fleetd.sh", path: "/phone" }], category: ["BROWSABLE", "DEFAULT"] }] } : {}),
    ...(googleServices === undefined ? {} : { googleServicesFile: relative(projectRoot, resolve(googleServices)) }),
  },
  plugins: [
    "expo-secure-store",
    ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
    // A signed build is a store's (TestFlight, the App Store), whose APNs is production; the relay picks the matching one.
    ["expo-notifications", { mode: "production", icon: "./assets/notification-icon.png", color: "#8E8E93", defaultChannel: "other" }],
    // The mark on a plain ground, white or black as the phone is.
    ["expo-splash-screen", { image: "./assets/splash-icon.png", imageWidth: 112, backgroundColor: "#ffffff", dark: { image: "./assets/splash-icon.png", backgroundColor: "#000000" } }],
    // Scans the hub's pairing QR code (D232); no recording, so no microphone.
    ["expo-camera", { cameraPermission: "fleetd scans the QR code your workspace shows, to pair this phone with it, and takes photos you send in a chat.", microphonePermission: false, recordAudioAndroid: false }],
    // Photos and files sent in a chat go to your hub (attachment_put). No microphone: no video with sound.
    ["expo-image-picker", { photosPermission: "fleetd sends the photos you pick to a chat in your workspace.", cameraPermission: "fleetd takes photos you send in a chat.", microphonePermission: false }],
    // The share extension before the notification one: plugins edit the Xcode project last to first, so the share
    // extension's product joins the embedding phase the notification extension made.
    // The vault's values show and copy only after Face ID (or the phone's passcode).
    ["expo-local-authentication", { faceIDPermission: "fleetd asks for Face ID before it shows or copies a password, card or secret from your vault." }],
    "./plugins/share-extension",
    "./plugins/notification-service",
    // Shortcuts' actions, in the app's own target.
    "./plugins/app-intents",
    "./plugins/android-signing",
  ],
});
