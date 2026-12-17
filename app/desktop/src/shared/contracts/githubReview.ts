import type { PrReviewEntry } from "./contracts";

export function githubReview(entries: readonly Pick<PrReviewEntry, "login" | "verdict" | "at">[]) {
  const latest = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) {
    if (entry.verdict !== "approved" && entry.verdict !== "changes_requested" && entry.verdict !== "dismissed") continue;
    const login = entry.login ?? "";
    const prior = latest.get(login);
    if (!prior || prior.at < entry.at) latest.set(login, entry);
  }
  const votes = new Set(Array.from(latest.values(), (entry) => entry.verdict));
  if (votes.has("changes_requested")) return "changes_requested";
  if (votes.has("approved")) return "approved";
  if (votes.has("dismissed")) return "dismissed";
  return undefined;
}
