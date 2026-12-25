// Open on your phone (fleetd cloud's handoff, contracts ACCOUNTS_PHONE_PATH): the QR code the web and desktop apps
// show is a link to fleetd.sh's phone page with the one-time grant after `#`, which a browser never sends to a server.
// The phone app's scanner reads the grant from it and signs in; the phone's own camera opens the page, which opens
// the app with `fleetd://phone?grant=…`, or leads to the App Store (IPHONE_APP). Parsed by hand: React Native's URL
// has no searchParams. Imports nothing, so the phone, the desktop, the web app and the site's page all read it.

/**
 * Where a stranger gets the phone app, the one place the apps read it from. fleetd.sh's page (site/phone.html) says the
 * same, held to these by site.test.mjs, and so does docs/site's mobile.md.
 */
export const IPHONE_APP = "https://apps.apple.com/us/app/fleetd/id6828359033";
export const ANDROID_APP = "Android: not yet.";

/** fleetd.sh's page a phone's camera opens from the QR code (site/phone.html). */
export const PHONE_PAGE = "https://fleetd.sh/phone";

const GRANT = "fp_[A-Za-z0-9_-]{43}";
const PAGE_LINK = new RegExp(`^https://fleetd\\.sh/phone/?#(${GRANT})$`, "u");
const APP_LINK = new RegExp(`^fleetd://phone/?\\?(?:[^#]*&)?grant=(${GRANT})(?:[&#]|$)`, "iu");

/** The QR code's link for `grant`. */
export const phoneLink = (grant: string): string => `${PHONE_PAGE}#${grant}`;

/** The link the page opens the app with. */
export const appPhoneLink = (grant: string): string => `fleetd://phone?grant=${grant}`;

/** Whether the text is Open on your phone's link at all, whole or not: the page's or the app's. */
export const isPhoneLink = (text: string): boolean => /^(?:https:\/\/fleetd\.sh\/phone\/?#|fleetd:\/\/phone(?:[/?#]|$))/iu.test(text.trim());

/** The grant the link carries; null when it isn't Open on your phone's link, or is damaged. */
export const parsePhoneLink = (text: string): string | null => {
  const t = text.trim();
  return PAGE_LINK.exec(t)?.[1] ?? APP_LINK.exec(t)?.[1] ?? null;
};
