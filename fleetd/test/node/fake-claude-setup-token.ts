// A stand-in for `claude setup-token` (node/actions/claude_signin.ts): prints the page to sign in at, then waits for
// the code at its prompt. `good-code` prints a long-lived token, as claude does, and ends well; any other code is
// refused as claude 2.1.358 does, which draws its words with a cursor move between them and shows only the end of what
// is typed: one without a # may be typed again, though it isn't asked for in words, and a whole wrong one waits for an
// Enter that starts another sign-in, at another page. `old-code` is refused as claude did before. It notes where it ran
// (CLAUDE_CONFIG_DIR) and any account it was given.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv[2] !== "setup-token") process.exit(2);
const dir = process.env.CLAUDE_CONFIG_DIR ?? "";
writeFileSync(join(dir, "ran.json"), JSON.stringify({ oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, key: process.env.ANTHROPIC_API_KEY ?? null }));
/** Words as it draws them: each at its column. */
const drawn = (words: string) => [...words.matchAll(/\S+/g)].map((m) => `\x1b[${m.index + 2}G${m[0]}`).join("") + "\r\r\n";
process.stdout.write(`${drawn("Browser didn't open? Use the URL below to sign in")}\r\r\nhttps://claude.ai/oauth/authorize?code=true&client_id=x&state=s\r\r\n\r\r\n${drawn("Paste code here if prompted")}\x1b[2G>\x1b[4G`);
let typed = "";
process.stdin.setRawMode?.(true);
process.stdin.on("data", (chunk) => {
  typed += chunk.toString();
  process.stdout.write(`\r\x1b[3C${typed.trim().slice(0, -6).replace(/./g, "*")}${typed.trim().slice(-6)}`);
  if (!typed.includes("\r") && !typed.includes("\n")) return;
  const code = typed.trim();
  typed = "";
  if (code.includes("#")) {
    process.stdout.write(`${drawn("✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.")}\r\r\n${drawn("Press Enter to retry")}`);
    return;
  }
  if (code !== "good-code" && code !== "old-code") {
    process.stdout.write(`\r\r\n${drawn("✘ That doesn't look like the full code.")}${drawn("  Copy all of it, including the # in the middle.")}\x1b[3C\x1b[3A`);
    return;
  }
  if (code === "old-code") {
    process.stdout.write("\r\nOAuth error: Invalid code. Please make sure the full code was copied\r\nPaste code here if prompted > ");
    return;
  }
  process.stdout.write("\r\n\x1b[32m✓ Long-lived authentication token created successfully!\x1b[39m\r\n\r\nYour OAuth token (valid for 1 year):\r\n\r\nsk-ant-oat01-" + "Ab3_-".repeat(20) + "\r\n\r\nStore this token securely. You won't be able to see it again.\r\n\r\nUse this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\r\n");
  process.exit(0);
});
