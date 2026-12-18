import type { Key } from "../../projectKey";

export const returnToChat = (key: Key, target: { requestId: string } | { messageId: string }) =>
  ["Chat", { key, ...target, tap: Date.now() }, { pop: true }] as const;
