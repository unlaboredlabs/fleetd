// What a pasted Claude plan token looks like: one line, no spaces, starting with sk-ant-oat. Shared between the
// renderer form (so an obviously malformed paste is refused at once) and main's secret sealing (so nothing malformed
// is sealed or sent to the hub).

export const CLAUDE_TOKEN_PREFIX = "sk-ant-oat";

export interface TokenRefusal {
  readonly message: string;
  readonly fix: string;
}

/** Trims surrounding spaces and quotes, then checks the pasted value's shape. Null when it looks like a Claude token. */
export function claudeTokenProblem(raw: string | undefined): TokenRefusal | null {
  const value = raw?.trim().replace(/^["']|["']$/gu, "");
  if (value === undefined || value === "") {
    return { message: "Paste a token first.", fix: "Sign in with Claude instead, or paste a token starting with sk-ant-oat." };
  }
  if (/\s/u.test(value) || value.includes("\0")) {
    return { message: "That isn't a Claude token: it has spaces or line breaks in it.", fix: "Sign in with Claude instead, or paste a token starting with sk-ant-oat." };
  }
  if (value.startsWith("sk-ant-api")) {
    return { message: "That's an API key, not a Claude plan token.", fix: "Add it as a workspace key instead, or paste a token starting with sk-ant-oat." };
  }
  if (!value.startsWith(CLAUDE_TOKEN_PREFIX)) {
    return { message: "That doesn't look like a Claude token: it should start with sk-ant-oat.", fix: "Sign in with Claude instead, or paste a token starting with sk-ant-oat." };
  }
  return null;
}
