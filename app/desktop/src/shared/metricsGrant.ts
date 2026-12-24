import type { AppAnalytics } from "./contracts";
import type { HubState } from "./hub";

export type MetricsAction = { key: string; screen: string } | "account_connected" | "approval_answered" | null;

// Never persisted. Ties a screen and any delayed batch to the live account and workspace.
export const analyticsKey = (a: AppAnalytics): string => `${a.distinctId}.${a.workspaceId}`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const liveGrant = (cloud: boolean, state: HubState | undefined): AppAnalytics | undefined => {
  const grant = cloud && state?.phase === "live" ? state.analytics : undefined;
  if (grant?.host !== "https://eu.i.posthog.com" || typeof grant.token !== "string" || !/^phc_[a-zA-Z0-9]{16,100}$/u.test(grant.token)) return undefined;
  if (typeof grant.distinctId !== "string" || !uuid.test(grant.distinctId) || typeof grant.workspaceId !== "string" || !uuid.test(grant.workspaceId)) return undefined;
  return grant;
};
