export function usageTags(botId: string, sessionId: string): string {
  return `fleetd-bot/${encodeURIComponent(botId)} fleetd-session/${encodeURIComponent(sessionId)}`;
}

export function tagUserAgent(headers: Headers, tags?: string): void {
  if (!tags) return;
  const agent = headers.get("user-agent");
  headers.set("user-agent", agent ? `${agent} ${tags}` : tags);
}
