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
    return { message: "Paste the code first.", fix: "It starts with sk-ant-oat." };
  }
  if (/\s/u.test(value) || value.includes("\0")) {
    return { message: "That isn't the code: it has spaces or line breaks in it.", fix: "Paste the code that starts with sk-ant-oat." };
  }
  if (value.startsWith("sk-ant-api")) {
    return { message: "That's an API key, not the code.", fix: "Add it with Use an API key instead, or paste the code that starts with sk-ant-oat." };
  }
  if (!value.startsWith(CLAUDE_TOKEN_PREFIX)) {
    return { message: "That isn't the code Claude gave you.", fix: "Paste the code that starts with sk-ant-oat." };
  }
  return null;
}
