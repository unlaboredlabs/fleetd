import type { ClaudeAccount } from "./contracts.ts";

const personal = /^(p_[a-z2-7]{8})(?:\.[0-9a-f]{32})?$/;

export function accountFromKey(key: string): ClaudeAccount | undefined {
  if (key === "hub") return { kind: "hub" };
  const personId = personal.exec(key)?.[1];
  if (personId === undefined) return undefined;
  return { kind: "person", personId, ...(key !== personId ? { accountId: key } : {}) };
}

export const accountOf = (person: string, key: string) => key !== person && personal.exec(key)?.[1] === person;

export function accountKey(account: ClaudeAccount): string {
  if (account.kind === "hub") return "hub";
  if (account.accountId === undefined) return account.personId;
  if (!accountOf(account.personId, account.accountId)) throw new Error("This account does not belong to this person.");
  return account.accountId;
}

export const modelAccountKey = (provider: string, account: ClaudeAccount) => provider === "claude" ? accountKey(account) : `${provider}:${accountKey(account)}`;
