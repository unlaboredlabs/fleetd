import { isIPv4 } from "node:net";

export const MAC_UNLOCK = "mac_unlock";
export type MacAddress = { host: string; user: string; hostKey: string };
export type UnlockAction =
  | { act: "address" }
  | { act: "pair" | "begin"; address: MacAddress; binding: string }
  | { act: "answer"; key: string; sealed: string; binding: string };

export type UnlockReply =
  | { state: "address"; address: MacAddress }
  | { state: "locked" | "retry"; key: string }
  | { state: "paired" | "unsupported" | "setup" | "unreachable" | "unverified" | "expired" | "accepted" | "unknown" };

export function privateHost(host: string): boolean {
  return isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}

export function validAddress(address: MacAddress): boolean {
  return privateHost(address.host) && /^[a-zA-Z0-9._-]{1,64}$/.test(address.user) && /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(address.hostKey);
}
