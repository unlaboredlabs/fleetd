// The secrets a workspace's agents think with, sealed on the person's own device and handed to the hub's tools: Claude's,
// OpenAI's, xAI's and Google's keys, a person's Claude token, and an added endpoint's key. The desktop's main, the web
// app and `fleetd init` (fleetd/src/cli/setup/connect_steps.ts) all go through here, each with its own sealing of the
// same crypto_box_seal, so a key is checked, sealed and sent the same way wherever it is typed. Never logged.
import { claudeTokenProblem } from "./claudeToken";
import type { ToolInput } from "./contracts";
import type { CallOutcome, HubError } from "./hub";
import { settingsPath } from "./settingsPages";

/** The machines a key is sealed to, each by its box key (standard base64 of 32 bytes). */
export type Boxes = ReadonlyArray<{ readonly machineId: string; readonly boxPubKey: string }>;

type KeyFor<A extends string> = { account: A; key?: string | undefined; endpoint?: string | undefined; boxes: Boxes };
/** A key to save (none keeps the saved one, with `endpoint` as it is now), or the person's own Claude token. */
export type ClaudeAccountRequest = KeyFor<"hub_api"> | KeyFor<"gemini"> | KeyFor<"openai" | "xai"> | { account: "mine"; token: string; boxes: Boxes };
/** An endpoint to add (no `id`) or change. */
export type ConnectionRequest = {
  id?: string | undefined;
  name: string;
  address: string;
  key?: string | undefined;
  noKey?: true | undefined;
  model?: { id: string; context: number } | undefined;
  boxes: Boxes;
};

type Refused = { ok: false; error: HubError };
/** crypto_box_seal(value) to `boxPubKey`, in standard base64, or why not. */
export type Seal = (boxPubKey: string, value: string) => Promise<{ ok: true; sealed: string } | Refused>;

const refused = (message: string, fix?: string): Refused => ({
  ok: false,
  error: { code: "invalid", message, ...(fix === undefined ? {} : { fix }) },
});

/** The hub's test may wait on a slow address, and asks a model on up to three paths. */
export const CONNECTION_TEST_TIMEOUT_MS = 120_000;

/** The saves, with `seal` as this device does it. */
export const accountKeys = (seal: Seal) => {
  /** One value sealed to each machine in `boxes`, as the Claude account tools take it. */
  const sealEach = async (
    boxes: ClaudeAccountRequest["boxes"],
    value: string,
  ): Promise<{ ok: true; sealed: Array<{ machineId: string; sealed: string }> } | { ok: false; error: HubError }> => {
    if (boxes.length === 0) return refused("No machine can keep the key yet.", `Connect a computer in ${settingsPath(false, "Machines")}, then save it again.`);
    const sealed: Array<{ machineId: string; sealed: string }> = [];
    for (const box of boxes) {
      const one = await seal(box.boxPubKey, value);
      if (!one.ok) return { ok: false, error: { ...one.error, message: `${box.machineId}: ${one.error.message}` } };
      sealed.push({ machineId: box.machineId, sealed: one.sealed });
    }
    return { ok: true, sealed };
  };

  /**
   * A Claude account's secret: the hub's API key (with its endpoint; no key keeps the saved one) or the person's own
   * `claude setup-token` token, sealed to every machine agents run on, then claude_hub_api_set or
   * claude_subscription_set; or the team's Gemini key (with its endpoint), then gemini_key_set; or the workspace's OpenAI key (with its endpoint), then openai_key_set. One line, no spaces: a value pasted with its line break or quotes is trimmed, anything
   * else refused here. The hub's answer has where it is sealed, by fingerprint, never the value.
   */
  const submitClaudeAccount = async (
    request: ClaudeAccountRequest,
    call: <T extends "claude_hub_api_set" | "claude_subscription_set" | "gemini_key_set" | "openai_key_set" | "xai_key_set">(tool: T, input: ToolInput<T>) => Promise<CallOutcome>,
  ): Promise<CallOutcome> => {
    if (request.account === "mine") {
      const bad = claudeTokenProblem(request.token);
      if (bad !== null) return refused(bad.message, bad.fix);
      const token = request.token.trim().replace(/^["']|["']$/gu, "");
      const sealed = await sealEach(request.boxes, token);
      if (!sealed.ok) return sealed;
      return call("claude_subscription_set", { sealed: sealed.sealed });
    }
    const value = request.key?.trim().replace(/^["']|["']$/gu, "");
    if (value !== undefined && (value === "" || /\s/u.test(value) || value.includes("\0"))) {
      return request.account === "hub_api"
        ? refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again from the Claude Console and paste only the key.")
        : request.account === "gemini"
          ? refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again from Google AI Studio and paste only the key.")
          : refused("That isn't an API key: it has spaces or line breaks in it.", `Copy the key again from ${request.account === "xai" ? "console.x.ai" : "platform.openai.com"} and paste only the key.`);
    }
    const endpoint = request.endpoint === undefined ? {} : { endpoint: request.endpoint.replace(/\/+$/u, "") };
    if (endpoint.endpoint !== undefined && !/^https?:\/\/\S{1,500}$/u.test(endpoint.endpoint)) {
      return refused(
        "The endpoint isn't an http:// or https:// URL.",
        `Paste the gateway's base URL, such as https://gateway.example.com, or leave it empty for ${request.account === "gemini" ? "Google" : request.account === "openai" ? "OpenAI" : request.account === "xai" ? "xAI" : "Anthropic"}'s own.`,
      );
    }
    const tool = request.account === "hub_api" ? "claude_hub_api_set" : `${request.account}_key_set` as const;
    if (value === undefined) return call(tool, { sealed: [], ...endpoint });
    const sealed = await sealEach(request.boxes, value);
    if (!sealed.ok) return sealed;
    return call(tool, { sealed: sealed.sealed, ...endpoint });
  };

  /** An endpoint to add or change: its key trimmed and sealed to every machine agents run on, then the hub's one call,
   * which tests it before it saves. The answer never holds the key. */
  const submitConnection = async (
    request: ConnectionRequest,
    call: <T extends "ai_connection_add" | "ai_connection_set">(tool: T, input: ToolInput<T>, timeoutMs?: number) => Promise<CallOutcome>,
  ): Promise<CallOutcome> => {
    const { id, name, address, model, noKey } = request;
    const key = request.key?.trim().replace(/^["']|["']$/gu, "");
    if (key !== undefined && (key === "" || /\s/u.test(key) || key.includes("\0"))) return refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again and paste only the key.");
    const sealed = key === undefined ? undefined : await sealEach(request.boxes, key);
    if (sealed?.ok === false) return sealed;
    const input = { name, address, ...(model === undefined ? {} : { model }), ...(sealed === undefined ? {} : { sealed: sealed.sealed }) };
    return id === undefined ? call("ai_connection_add", input, CONNECTION_TEST_TIMEOUT_MS) : call("ai_connection_set", { connectionId: id, ...input, ...(noKey === true && key === undefined ? { noKey } : {}) }, CONNECTION_TEST_TIMEOUT_MS);
  };

  return { sealEach, submitClaudeAccount, submitConnection };
};
