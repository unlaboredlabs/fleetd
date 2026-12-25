// Where the workspace key is kept, in words. Its own file: only screens loaded later say it, so the web's first load
// goes without it.
import type { KeyStore } from "./pairing";

/** One line for the connect form and Settings. */
export const keyStoreLine = (store: KeyStore): string =>
  store.kind === "os"
    ? `The key is kept encrypted in ${store.where}.`
    : store.kind === "env"
      ? "The key comes from FLEETD_AGENT_KEY for this run and is saved nowhere."
      : `The key is kept in a file only you can read (${store.path}), not encrypted. ${store.why} ${store.fix}`;
