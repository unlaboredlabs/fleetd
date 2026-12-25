// Anthropic on the phone (admins, from the chats list's first run), as the desktop's Settings › Hub › Providers › Anthropic has it: the hub's API
// key, sealed here to each machine's box key before it leaves the phone (as the desktop seals it on its own device),
// and its endpoint, Anthropic's own prefilled; one on the tailnet says so while Tailscale isn't connected, with Connect.
// In words the screen shows; pure, so it is tested on its own (the random one-time key comes from the screen).
import type { ClaudeHubApi, GeminiKey, Machine } from "../../desktop/src/shared/contracts";
import { fromBase64, toBase64, utf8Encode } from "./bytes";
import { machineLabel } from "./desktop";
import { keyPairOf, seal } from "./seal";

export { ANTHROPIC_ENDPOINT, endpointShown, endpointToSave, tailnetLine } from "../../desktop/src/shared/claudeEndpoint";

/** Every machine a Claude secret is sealed to: each whose node has a box key, never the agents' Mac. */
export const boxesOf = (machines: ReadonlyArray<Pick<Machine, "machineId" | "boxPubKey" | "agentsMac">>): { machineId: string; boxPubKey: string }[] =>
  machines
    .flatMap((m) => (typeof m.boxPubKey === "string" && m.agentsMac !== true && fromBase64(m.boxPubKey)?.length === 32 ? [{ machineId: m.machineId, boxPubKey: m.boxPubKey }] : []))
    .sort((a, b) => a.machineId.localeCompare(b.machineId));

/** The key a secret typed here is sealed to: the workspace's when the request names it, else its machine's, as the desktop seals it. */
export const sealKey = (secret: { readonly sink: string; readonly sealTo?: string | undefined }, machines: Parameters<typeof boxesOf>[0]): string | undefined =>
  secret.sealTo ?? boxesOf(machines).find((box) => box.machineId === secret.sink.split(":")[1])?.boxPubKey;

/** What the key field keeps: one line, no spaces or quotes; null when it isn't a key. */
export const keyOf = (typed: string): string | null => {
  const v = typed.trim().replace(/^["']|["']$/gu, "");
  return v === "" || /\s/u.test(v) ? null : v;
};

/** An endpoint the hub takes: http or https, no spaces. */
export const endpointOk = (typed: string): boolean => typed.trim() === "" || /^https?:\/\/\S{1,500}$/u.test(typed.trim());

/** `key` sealed to each box, as claude_hub_api_set takes it; `random(32)` makes each one-time key. */
export const sealEach = (key: string, boxes: ReadonlyArray<{ machineId: string; boxPubKey: string }>, random: (n: number) => Uint8Array): { machineId: string; sealed: string }[] =>
  boxes.map((b) => ({ machineId: b.machineId, sealed: toBase64(seal(utf8Encode(key), fromBase64(b.boxPubKey) as Uint8Array, keyPairOf(random(32)))) }));

/** A key pasted while fleetd's computers can't take it, on a team with no machine of its own. */
export const KEY_LATER = "fleetd's computers can't take the key right now. Try again in a few minutes.";

const sealedWords = (sealedOn: readonly { readonly machineId: string }[], ours: boolean): string => {
  const on = sealedOn.map((s) => machineLabel({}, s.machineId));
  return on.length === 0 ? (ours ? "Not stored yet." : "Not on any machine yet.") : `Stored encrypted on ${on.join(", ")}.`;
};

/** The row's value on Settings, and the section's footer here: where the key is, through what. */
export const keyWords = (api: ClaudeHubApi | undefined, ours = false): { value: string; footer?: string } => {
  if (api === undefined) return { value: "Not Set" };
  const sealed = sealedWords(api.sealedOn, ours);
  return { value: api.lastTest?.ok === false ? "Failed" : "Set", footer: api.endpoint === undefined ? sealed : `${sealed} Sent through ${api.endpoint}.` };
};

/** Why the saved key doesn't work, as its last try or Test found: the provider refused it, or it has no credit left. */
export const keyFailed = (key: { readonly lastTest?: ClaudeHubApi["lastTest"] } | undefined): string | undefined =>
  key?.lastTest?.ok === false ? `Not working: ${key.lastTest.error ?? "the provider gave no reason"}` : undefined;

/** The team's Gemini key's value and footer on Google's page, as keyWords: where it is sealed, through what. */
export const geminiKeyWords = (key: GeminiKey | undefined, ours = false): { value: string; footer?: string } => {
  if (key === undefined) return { value: "Not Set" };
  const sealed = sealedWords(key.sealedOn, ours);
  return { value: key.lastTest?.ok === false ? "Failed" : "Set", footer: key.endpoint === undefined ? sealed : `${sealed} Sent through ${key.endpoint}.` };
};
