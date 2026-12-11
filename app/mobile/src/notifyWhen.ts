// When the phone first asks about notifications (NotifyAsk.tsx): once there is something they would have brought, a
// request open for the person (a question or an approval) or a lead's reply that came after the app opened. Never
// right after sign-in or pairing, before anything happened: then the question means nothing yet.
import type { ChatMessage, HumanRequest } from "./desktop";

export interface Worth {
  readonly requests: readonly HumanRequest[] | undefined;
  readonly latest: Readonly<Record<string, readonly ChatMessage[]>>;
}

/** Whether something worth a notification is here: an open request, or a lead message newer than `since` (ms). */
export const worthNotifying = (state: Worth, since: number): boolean => {
  if ((state.requests?.length ?? 0) > 0) return true;
  for (const messages of Object.values(state.latest)) for (const m of messages) if (m.author === "lead" && Date.parse(m.createdAt) > since) return true;
  return false;
};
