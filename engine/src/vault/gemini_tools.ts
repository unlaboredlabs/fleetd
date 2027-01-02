// The team's Gemini API key (the hub's claude_accounts/gemini.ts): gemini_key_set and gemini_key_remove, for an
// owner's or admin's device, kept the way the OpenAI key is, by the same code (./openai_tools.ts `keyTools`). The app seals the key to each
// machine's box key; the service relays each box to its node (`gemini_key`) and records the fingerprint it answers in
// `claude_accounts`' `gemini` row, never the key. fleetd's computers keep it sealed under the team's key and give it to
// an agent's agy there when the workspace runs on it; antigravity_status (src/machines/antigravity.ts) says where it is
// held. gemini_key_test asks the first machine online that holds it whether Google takes it (one model list, no model
// run), kept as the key's `lastTest`: Get started's model step ticks a Gemini key only once one worked.
import { CAP_GEMINI_KEY, CAP_GEMINI_KEY_TEST } from "fleetd/shared/node_link";
import { type Area, outside } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import * as accounts from "./claude_accounts.ts";
import { keyTools } from "./openai_tools.ts";

const gemini = keyTools({
  provider: "google",
  name: "Gemini",
  platform: "Google AI Studio",
  op: "gemini_key",
  row: accounts.GEMINI,
  cap: CAP_GEMINI_KEY,
  testCaps: [CAP_GEMINI_KEY_TEST],
  read: accounts.geminiKey,
  put: accounts.putGeminiKey,
  remove: accounts.removeGeminiKey,
  saved: "Agents on Google started from now on run on it; a running agent keeps what it started on.",
  removed: "Agents on Google run on a person's or the machine's Google sign-in from their next start.",
});

export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["gemini_key_remove"], {
  gemini_key_set: outside<"gemini_key_set">(async (out, input) => {
    const { key, ...result } = await gemini.save(out, input);
    return { geminiKey: key, ...result };
  }),
  gemini_key_test: outside<"gemini_key_test">(gemini.test),
  gemini_key_remove: outside<"gemini_key_remove">(gemini.clear),
});
