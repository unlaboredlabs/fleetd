// A stand-in for `claude setup-token` (node/actions/claude_signin.ts): prints the page to sign in at, then waits for
// the code at its prompt. `good-code` prints a long-lived token, as claude does, and ends well; any other code is
// refused at the same prompt, as claude does. It notes where it ran (CLAUDE_CONFIG_DIR) and any account it was given.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv[2] !== "setup-token") process.exit(2);
const dir = process.env.CLAUDE_CONFIG_DIR ?? "";
writeFileSync(join(dir, "ran.json"), JSON.stringify({ oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, key: process.env.ANTHROPIC_API_KEY ?? null }));
process.stdout.write("Opening browser to sign in…\r\nBrowser didn't open? Use the url below to sign in:\r\n\r\nhttps://claude.ai/oauth/authorize?code=true&client_id=x&state=s\r\n\r\nPaste code here if prompted > ");
let typed = "";
process.stdin.setRawMode?.(true);
process.stdin.on("data", (chunk) => {
  typed += chunk.toString();
  if (!typed.includes("\r") && !typed.includes("\n")) return;
  const code = typed.trim();
  typed = "";
  if (code !== "good-code") {
    process.stdout.write("\r\nOAuth error: Invalid code. Please make sure the full code was copied\r\nPaste code here if prompted > ");
    return;
  }
  process.stdout.write("\r\n\x1b[32m✓ Long-lived authentication token created successfully!\x1b[39m\r\n\r\nYour OAuth token (valid for 1 year):\r\n\r\nsk-ant-oat01-" + "Ab3_-".repeat(20) + "\r\n\r\nStore this token securely. You won't be able to see it again.\r\n\r\nUse this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\r\n");
  process.exit(0);
});
