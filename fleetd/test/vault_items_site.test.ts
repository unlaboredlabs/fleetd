// `vault_items` with a site (hub/vault/calls.ts): a login kept for a host under the site asked about is found, as the
// sign-in page's own host is often a subdomain (accounts.google.com for google.com); one on another site, or on a
// shared host's neighbour, is not.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { M, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t", via: M };

beforeEach(async () => {
  k = vaultHub();
  startVault(k.hub);
  await k.v.load();
});
afterEach(() => k.done());

const login = (label: string, sites: string[]) =>
  k.call(k.ownerDevice, "vault_save", { kind: "login", label, sites, sealed: k.sealToHub({ username: "ada", password: "pw-1f9a" }) });
const labels = async (site: string) => {
  const got = (await leadCalls(k.hub).handler("vault_items")!(lead, { op: "vault_items", site } as never)) as { items: { label: string }[] };
  return got.items.map((i) => i.label).sort();
};

test("a site finds the logins on it, under it and above it, and no other site's", async () => {
  await login("Google", ["accounts.google.com"]);
  await login("Shop", ["shop.example"]);
  await login("Pages", ["ada.github.io"]);
  // On main before this, google.com found nothing: the login is kept for its sign-in page's host.
  expect(await labels("google.com")).toEqual(["Google"]);
  expect(await labels("https://accounts.google.com/v3/signin")).toEqual(["Google"]);
  expect(await labels("mail.google.com")).toEqual([]);
  expect(await labels("www.shop.example")).toEqual(["Shop"]);
  expect(await labels("notgoogle.com")).toEqual([]);
  // A shared host isn't one site: github.io finds no one's pages.
  expect(await labels("github.io")).toEqual([]);
  expect(await labels("ada.github.io")).toEqual(["Pages"]);
});
