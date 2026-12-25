// What a self-hosted hub keeps of the workspace's Google accounts besides the team servers the apps show: the
// service's own ids for each and the workspace's key, sealed to the hub's box key. None of it goes to an app or an
// agent.
import { randomBytes } from "node:crypto";
import type { Hub } from "../api/hub.ts";

export type GoogleKept = {
  accountId: string;
  userId: string;
  /** Google's own id of the account: two connections of one account share its access at Google. */
  googleId: string;
  /** What it signed in through; its calls go on naming it when the setting changes. */
  authConfigId: string;
  session?: string;
};
export type GooglePending = {
  state: string;
  accountId: string;
  userId: string;
  authConfigId: string;
  startedMs: number;
  personId: string;
  /** The device key that started it: only that device finishes it. */
  keyId?: string;
  /** Where the return page sends the browser on: the starting app's own address on its computer. */
  returnTo?: string;
  /** The app that started it named the account or asked to add one. Without: only an address that is here is signed in. */
  asked?: true;
  /** When the browser first came back from Google's page. */
  returnedMs?: number;
};
/** One Google account's connection, as its server is named. */
export type GoogleRow = {
  account?: GoogleKept;
  pending?: GooglePending;
  /** Google's own id of the account it last was, kept when that sign-in ends: signed in again, it is this row's. */
  was?: string;
};
export type GoogleRecord = {
  /** This workspace, as the service is told of it: random, and nothing else's name. */
  workspace: string;
  authConfigId?: string;
  /** The service turned the key away since it was saved. */
  keyBad?: true;
  /** By the server's name. */
  rows: Record<string, GoogleRow>;
  /** Where the service posts new mail and, sealed, what it signs with: its own answer for `url`, asked once. */
  mail?: { url: string; secret: string };
  /** Connections still to end at the service; `googleId` when its sign-in finished here. */
  leaving?: { accountId: string; googleId?: string }[];
};

type Row = { data: string; sealed_key: Uint8Array | null };
const row = (hub: Hub) => hub.db.conn.query<Row, []>("SELECT data, sealed_key FROM google_connection WHERE id = 1").get();

/** One saved before a workspace could have several accounts holds its one beside the rest: the server `google`'s. */
type Saved = Omit<GoogleRecord, "rows"> & { rows?: Record<string, GoogleRow>; account?: GoogleKept; pending?: GooglePending };

export function googleRecord(hub: Hub): GoogleRecord {
  const r = row(hub);
  if (!r) return { workspace: randomBytes(16).toString("hex"), rows: {} };
  const { account, pending, rows, ...rest } = JSON.parse(r.data) as Saved;
  return { ...rest, rows: rows ?? { google: { ...(account ? { account } : {}), ...(pending ? { pending } : {}) } } };
}

export function sealedKey(hub: Hub): Uint8Array | undefined {
  const key = row(hub)?.sealed_key;
  return key ? new Uint8Array(key) : undefined;
}

/** Changes the record in one step, so nothing saved meanwhile is lost; the record as it is now. */
export function changeGoogle(hub: Hub, change: (r: GoogleRecord) => void, sealed?: Uint8Array): GoogleRecord {
  return hub.db.transaction(() => {
    const r = googleRecord(hub);
    change(r);
    hub.db.conn
      .query("INSERT INTO google_connection (id, data, sealed_key) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, sealed_key = coalesce(excluded.sealed_key, sealed_key)")
      .run(JSON.stringify(r), sealed ?? null);
    return r;
  });
}
