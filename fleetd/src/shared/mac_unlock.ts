export const MAC_UNLOCK = "mac_unlock";
export type MacAddress = { host: string; user: string; hostKey: string };
export type UnlockAction =
  | { act: "address" }
  | { act: "pair" | "begin"; address: MacAddress; binding: string }
  | { act: "answer"; key: string; sealed: string; binding: string };

export type UnlockReply =
  | { state: "address"; addresses: MacAddress[] }
  | { state: "locked" | "retry"; key: string }
  | { state: "paired" | "unsupported" | "setup" | "unreachable" | "unverified" | "expired" | "accepted" | "unknown" };

export function privateHost(host: string): boolean {
  if (typeof host !== "string" || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

export function validAddress(address: MacAddress): boolean {
  return privateHost(address.host) && typeof address.user === "string" && typeof address.hostKey === "string" &&
    /^[a-zA-Z0-9._-]{1,64}$/.test(address.user) && /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(address.hostKey);
}
