// Runtime validation of every renderer → main request. The renderer is treated as untrusted: main parses each
// argument list here before any handler runs, and refuses anything else.
import { z } from "zod";
import { PAGE_FILE_MAX } from "./artifactLink";
import { LinkHandlerClaim, NotifyRequest } from "./app";
import { HUB_CACHE_MAX_BYTES } from "./cache";
import { HUB_COLORS, HUB_ID, LABEL_MAX } from "./hubs";
import { ENV_VALUE_MAX_BYTES, SECRET_MAX_BYTES } from "./contracts";
import { MENU_COMMANDS } from "./menu";
import { MAC_PANES } from "./macSetup";
import { IPC, type InvokeChannel } from "./channels";
import type { HubError } from "./hub";
import { FLAG_LINE_MAX, VARIABLES_MAX } from "./toolOptions";
import { REPLAY_EVENT_MAX } from "./metricsGrant";

// A call's input as JSON, at most: in hub.ts, which has no zod, so the hub client reads it without these schemas
// (the web's first load would otherwise carry zod for one number).
import { MAX_CALL_INPUT_BYTES } from "./hub";
export { MAX_CALL_INPUT_BYTES };
export const MAX_CALL_INPUT_DEPTH = 64;
export const MAX_CALL_INPUT_NODES = 10_000;

const encoder = new TextEncoder();
/** Bytes of `text` as a JSON string literal (quotes and escapes included). */
const jsonStringBytes = (text: string): number => encoder.encode(JSON.stringify(text)).length;

/**
 * Plain JSON within the size, nesting and node caps, checked in one bounded pass: at most MAX_CALL_INPUT_NODES values
 * are visited and the encoded size is summed as they are, so nothing is serialized before it's known to be small.
 * Iterative, so deep nesting can't overflow the stack. IPC keeps shared references, which JSON can't express and
 * which make a naive walk exponential (`x = [x, x]` sixty times over is a few hundred bytes), so an object or array
 * met twice (shared or cyclic) is refused.
 */
export const isBoundedJson = (value: unknown): boolean => {
  const seen = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const stack: Array<[unknown, number]> = [[value, 1]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [item, depth] = next;
    if (++nodes > MAX_CALL_INPUT_NODES) return false;
    if (item === null) bytes += 4;
    else if (typeof item === "boolean") bytes += item ? 4 : 5;
    else if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      bytes += String(item).length;
    } else if (typeof item === "string") bytes += jsonStringBytes(item);
    else if (typeof item !== "object" || depth > MAX_CALL_INPUT_DEPTH || seen.has(item)) return false;
    else {
      seen.add(item);
      if (Array.isArray(item)) {
        // Brackets and the commas between items.
        bytes += 2 + Math.max(item.length - 1, 0);
        // Checked before pushing, so one huge array can't flood the stack.
        if (nodes + item.length > MAX_CALL_INPUT_NODES) return false;
        for (const child of item) stack.push([child, depth + 1]);
      } else {
        const proto: unknown = Object.getPrototypeOf(item);
        if (proto !== Object.prototype && proto !== null) return false;
        const entries = Object.entries(item);
        if (nodes + entries.length > MAX_CALL_INPUT_NODES) return false;
        // Braces, commas, and a colon per key.
        bytes += 2 + Math.max(entries.length - 1, 0);
        for (const [key, child] of entries) {
          bytes += jsonStringBytes(key) + 1;
          stack.push([child, depth + 1]);
        }
      }
    }
    if (bytes > MAX_CALL_INPUT_BYTES) return false;
  }
  return true;
};

/** MCP tool names: lowercase words joined by underscores. */
const toolName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u);

export const CallRequest = z.strictObject({
  tool: toolName,
  input: z.custom<z.core.util.JSONType>(isBoundedJson, {
    message: `Input must be plain JSON, at most ${MAX_CALL_INPUT_BYTES} bytes and ${MAX_CALL_INPUT_DEPTH} levels deep.`,
  }),
  /** Defaults to 30 s. Long-polls such as events_wait pass their own; the longest, Google's first sign-in on a machine,
   * which may install agy first, waits a little past the hub's 10 minutes (GoogleSignIn.tsx's AGY_SIGN_IN_WAIT_MS). */
  timeoutMs: z.int().min(100).max(610_000).optional(),
  /** The call's request id (data/timings.ts): the hub and fleetd cloud time the call under it. */
  rid: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/u).optional(),
});
export type CallRequest = z.infer<typeof CallRequest>;

/** The chat on screen, for its streamed text. */
export const ChatScope = z.strictObject({
  machineId: z.string().min(1).max(200),
  projectId: z.string().min(1).max(200),
});
export type ChatScope = z.infer<typeof ChatScope>;

/** The order whose lanes stream their text (a WorkstreamId). */
export const OrderFocus = z.string().min(1).max(64);
export type OrderFocus = z.infer<typeof OrderFocus>;

export const HubId = z.string().regex(HUB_ID);

/** An Agent connector request (shared/connector.ts), checked as it crosses into main. */
const ConnectorId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const ConnectorBots = z.array(z.object({ machineId: z.string().min(1).max(200), projectId: z.string().min(1).max(200) }).strict()).max(1000).nullable();
const ConnectorAccess = z.union([z.literal("send"), z.literal("read")]);
const ConnectorRequestSchema = z.union([
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("make"), name: z.string().min(1).max(100), access: ConnectorAccess, bots: ConnectorBots }).strict(),
  z.object({ op: z.literal("change"), id: ConnectorId, access: ConnectorAccess.optional(), bots: ConnectorBots.optional() }).strict(),
  z.object({ op: z.literal("disconnect"), id: ConnectorId }).strict(),
  z.object({ op: z.literal("webhook"), id: ConnectorId, url: z.string().min(1).max(2000).nullable() }).strict(),
  z.object({ op: z.literal("test"), id: ConnectorId }).strict(),
]);
const HubColor = z.enum(HUB_COLORS);
const HubLabel = z.string().min(1).max(LABEL_MAX * 4);
/** Where a pairing goes (shared/hubs.ts PairTarget): a hub already listed, or a new one under a label. */
const PairTarget = z.union([z.strictObject({ hub: HubId }), z.strictObject({ label: HubLabel, color: HubColor.optional() })]);

export const ConnectRequest = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  key: z.string().trim().min(1).max(4096),
  target: PairTarget.optional(),
});
export type ConnectRequest = z.infer<typeof ConnectRequest>;

/** A secret ask's value and the box key of the machine it goes to; main seals it (main/secret.ts). */
export const SecretRequest = z.strictObject({
  /** The secret request item's requestId (ChatRequestId), "Q<n>". */
  requestId: z.string().regex(/^Q[1-9][0-9]*$/u),
  boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u),
  // SECRET_MAX_BYTES UTF-8 bytes at most; main checks the byte length, this only bounds the string (a UTF-16 unit is
  // at least one byte, so no value that fits is cut here).
  value: z.string().min(1).max(SECRET_MAX_BYTES),
  /** A sign-in form's "Save to Vault" (its value is the form's fields as JSON, sealed to the workspace's key). */
  save: z.boolean().optional(),
});
export type SecretRequest = z.infer<typeof SecretRequest>;

/** project_settings.rs EnvVarName. */
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u);
/**
 * A project's environment changes (Settings › Projects): plain values as typed, secret values for main to seal to
 * `boxPubKey`, the project machine's key (main/secret.ts). The hub gets the boxes, never a secret's value.
 */
export const ProjectEnvRequest = z.strictObject({
  machineId: z.string().min(1).max(64),
  projectId: z.string().min(1).max(200),
  /** Required when `set` holds a secret. */
  boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u).optional(),
  set: z
    .array(
      z.discriminatedUnion("kind", [
        // Any number of lines. ENV_VALUE_MAX_BYTES UTF-8 bytes at most: this only bounds the string; the hub and the
        // node check the bytes, and the project's total.
        z.strictObject({ kind: z.literal("plain"), name: EnvName, value: z.string().max(ENV_VALUE_MAX_BYTES) }),
        z.strictObject({ kind: z.literal("secret"), name: EnvName, value: z.string().min(1).max(ENV_VALUE_MAX_BYTES) }),
      ]),
    )
    .max(100),
  remove: z.array(EnvName).max(100),
});
export type ProjectEnvRequest = z.infer<typeof ProjectEnvRequest>;

/** mcp_servers.rs McpValueName: an HTTP token (an env name is also checked as a shell name by the hub). */
const McpValueName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u);
const McpValueRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plain"), name: McpValueName, value: z.string().max(ENV_VALUE_MAX_BYTES) }),
  z.strictObject({ kind: z.literal("secret"), name: McpValueName, value: z.string().min(1).max(ENV_VALUE_MAX_BYTES) }),
  /** The secret saved under this name, as it is. */
  z.strictObject({ kind: z.literal("keep"), name: McpValueName }),
  /** A value pasted in the form: main seals it to the hub's own key, and the hub keeps it in the team vault. */
  z.strictObject({ kind: z.literal("paste"), name: McpValueName, value: z.string().min(1).max(8192), prefix: z.string().max(64).optional() }),
  /** A vault item's value, which the hub seals to the machines itself: the app never holds it. */
  z.strictObject({
    kind: z.literal("vault"),
    name: McpValueName,
    itemId: z.string().min(1).max(64),
    field: z.enum(["password", "value"]).optional(),
    prefix: z.string().max(64).optional(),
  }),
]);
/**
 * An MCP server to save (Connections): main seals each secret value to every box
 * key in `boxes` (a project server's machine; for a global one, every machine) and calls mcp_server_set. The hub gets
 * the boxes, never a secret's value.
 */
export const McpServerRequest = z.strictObject({
  scope: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("global") }),
    z.strictObject({ kind: z.literal("project"), machineId: z.string().min(1).max(64), projectId: z.string().min(1).max(200) }),
  ]),
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  enabled: z.boolean(),
  roles: z.strictObject({ lead: z.boolean(), writers: z.boolean(), reviewers: z.boolean() }),
  transport: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("stdio"), command: z.string().min(1).max(4096), args: z.array(z.string().max(4096)).max(100) }),
    z.strictObject({ type: z.literal("http"), url: z.string().min(1).max(2048) }),
    z.strictObject({ type: z.literal("sse"), url: z.string().min(1).max(2048) }),
  ]),
  env: z.array(McpValueRequest).max(50),
  headers: z.array(McpValueRequest).max(50),
  /** A global server's bots; absent, every bot's. */
  projects: z.array(z.strictObject({ machineId: z.string().min(1).max(64), projectId: z.string().min(1).max(200) })).max(500).optional(),
  boxes: z.array(z.strictObject({ machineId: z.string().min(1).max(64), boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u) })).max(500),
  /** A project's integration: what the hub's tool policy reads its tools as. */
  integration: z
    .strictObject({
      readTools: z
        .array(z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/u))
        .max(200)
        .optional(),
    })
    .optional(),
});
export type McpServerRequest = z.infer<typeof McpServerRequest>;
/**
 * The person's own OAuth client for an MCP server whose service lets no app register itself (a project's Integrations):
 * main seals `clientSecret` to `boxPubKey`, the hub's own key from mcp_oauth_start's needsClient, and calls
 * mcp_oauth_start with the client. The hub gets the box, never the secret. No secret: a public client.
 */
export const McpOauthClientRequest = z.strictObject({
  // A bot's server, or the team's (D592), which every bot's agents get.
  scope: z.union([
    z.strictObject({ kind: z.literal("project"), machineId: z.string().min(1).max(64), projectId: z.string().min(1).max(200) }),
    z.strictObject({ kind: z.literal("global") }),
  ]),
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  hubUrl: z.string().trim().min(1).max(2048).optional(),
  // This app's own address for the sign-in's browser to end on (main/signInReturn.ts).
  returnTo: z.string().min(1).max(200).optional(),
  boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().max(4096),
});
export type McpOauthClientRequest = z.infer<typeof McpOauthClientRequest>;

/**
 * A self-hosted workspace's own Composio key, which its Google connection runs on (Connections, Google): main seals
 * `key` to the hub's own key (vault_status) and calls google_key_set. `authConfigId`: its own Google app there.
 */
export const GoogleKeyRequest = z.strictObject({
  key: z.string().min(1).max(4096),
  authConfigId: z.string().trim().max(64).optional(),
});
export type GoogleKeyRequest = z.infer<typeof GoogleKeyRequest>;

/**
 * The private key of a self-hosted workspace's own app on GitCafe or Origin (Connections): main seals `key`, the whole
 * PEM file, to the hub's own key (vault_status) and calls host_app_key_set with the app's ids. Nothing returns the key.
 */
export const HostAppKeyRequest = z.strictObject({
  host: z.enum(["gitcafe", "origin"]),
  appId: z.string().trim().min(1).max(128),
  keyId: z.string().trim().min(1).max(64).optional(),
  slug: z.string().trim().min(1).max(63).optional(),
  redirect: z.string().min(1).max(2048).optional(),
  key: z.string().min(1).max(16_384),
});
export type HostAppKeyRequest = z.infer<typeof HostAppKeyRequest>;

/**
 * The team's own key at a hosted sandbox provider (Settings › Hub › Machines › Providers): main seals `key` to
 * `boxPubKey`, the hub's own key from sandbox_get, and calls sandbox_connect with `provider`.
 * The hub gets the box, never the key, and nothing returns it.
 */
export const SandboxKeyRequest = z.strictObject({
  boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u),
  provider: z.string().regex(/^[a-z0-9]{1,32}$/u),
  key: z.string().trim().min(1).max(SECRET_MAX_BYTES),
});
export type SandboxKeyRequest = z.infer<typeof SandboxKeyRequest>;

/**
 * "Your own proxy" for the workspace's browsers (Settings › Workspace › Machines › Route browser traffic): main checks `url`, seals it to
 * `boxPubKey`, the hub's own key from browser_egress_get, and calls browser_egress_set. Nothing returns the URL.
 */
export const BrowserProxyRequest = z.strictObject({
  boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u),
  url: z.string().trim().min(1).max(2048),
});
export type BrowserProxyRequest = z.infer<typeof BrowserProxyRequest>;

/**
 * Create the hub's own GitHub App (Settings › Hub › GitHub): main asks the hub for its manifest, posts it to GitHub from
 * a loopback page, catches GitHub's code there and calls github_app_create itself; the App's keys go to the hub only.
 */
export const GithubAppRequest = z.strictObject({
  name: z.string().regex(/^[^\r\n]{1,34}$/u),
  organization: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u)
    .optional(),
});
export type GithubAppRequest = z.infer<typeof GithubAppRequest>;

const Boxes = z.array(z.strictObject({ machineId: z.string().min(1).max(64), boxPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u) })).max(500);
/**
 * A Claude account's secret (Settings › AI's Claude row): main seals it to every machine in `boxes`
 * and calls claude_hub_api_set (the hub's key, with its endpoint; no key keeps the saved one) or
 * claude_subscription_set (the person's own `claude setup-token` token). The team's Gemini key (Settings › Hub ›
 * Providers › Google) goes the same way to gemini_key_set, and the workspace's OpenAI key to openai_key_set. The hub gets the boxes, never the value.
 */
export const ClaudeAccountRequest = z.discriminatedUnion("account", [
  z.strictObject({
    account: z.literal("hub_api"),
    key: z.string().min(1).max(SECRET_MAX_BYTES).optional(),
    endpoint: z.string().trim().min(1).max(500).optional(),
    boxes: Boxes,
  }),
  z.strictObject({ account: z.literal("mine"), token: z.string().min(1).max(SECRET_MAX_BYTES), boxes: Boxes }),
  z.strictObject({
    account: z.literal("gemini"),
    key: z.string().min(1).max(SECRET_MAX_BYTES).optional(),
    endpoint: z.string().trim().min(1).max(500).optional(),
    boxes: Boxes,
  }),
  z.strictObject({
    account: z.enum(["openai", "xai"]),
    key: z.string().min(1).max(SECRET_MAX_BYTES).optional(),
    endpoint: z.string().trim().min(1).max(500).optional(),
    boxes: Boxes,
  }),
]);
export type ClaudeAccountRequest = z.infer<typeof ClaudeAccountRequest>;

/**
 * An endpoint to add (no `id`) or change (Settings › AI & models): main seals the key to every machine in `boxes` and
 * calls ai_connection_add or ai_connection_set. No `key`: a new one takes none, a saved one keeps its own
 * unless `noKey` forgets it. The hub gets the boxes, never the value.
 */
export const ConnectionRequest = z.strictObject({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(200),
  address: z.string().trim().min(1).max(500),
  key: z.string().min(1).max(SECRET_MAX_BYTES).optional(),
  noKey: z.literal(true).optional(),
  model: z.strictObject({ id: z.string().trim().min(1).max(200), context: z.number().int().positive() }).optional(),
  boxes: Boxes,
});
export type ConnectionRequest = z.infer<typeof ConnectionRequest>;

/**
 * A coding tool's own flags and variables (Settings › AI & models › Flags and variables): main seals each typed value to
 * every machine in `boxes`, then calls tool_options_set. No `value`: the saved one stays. The hub gets the boxes, never
 * a value.
 */
export const ToolOptionsRequest = z.strictObject({
  tool: z.string().min(1).max(40),
  flags: z.string().max(FLAG_LINE_MAX),
  variables: z.array(z.strictObject({ name: z.string().min(1).max(200), value: z.string().min(1).max(SECRET_MAX_BYTES).optional() })).max(VARIABLES_MAX),
  boxes: Boxes,
});
export type ToolOptionsRequest = z.infer<typeof ToolOptionsRequest>;

/**
 * A person's 1Password service account token (Settings › Account › 1Password): main seals it to every machine in
 * `boxes` and calls onepassword_set. The hub gets the boxes, never the value.
 */
export const OnePasswordRequest = z.strictObject({ token: z.string().min(1).max(SECRET_MAX_BYTES), boxes: Boxes });
export type OnePasswordRequest = z.infer<typeof OnePasswordRequest>;

const VaultId = z.string().regex(/^V[0-9a-f]{32}$/u);
/** A field's name as a kind has it: `password`, `number`, `postalCode`. */
const VaultField = z.string().regex(/^[a-zA-Z0-9]{1,32}$/u);
/** What an item is called in the computer's own check (main/vault.ts proveHere): "Amazon's password", its label and a field's name. */
const VaultLabel = z.string().min(1).max(200);
/** The hub's longest item label (vault fields.ts LABEL_MAX). */
const VAULT_LABEL_MAX = 120;

/**
 * A vault item to save (Settings › Vault): its readable part as vault_save takes it, and the fields as typed, which
 * main seals to the hub's own key (main/vault.ts). An edit sends only the fields typed; the hub merges them. A new
 * login, card or address names no scope: the team vault takes it (D492); only a variable names its project or order.
 */
export const VaultSaveRequest = z.strictObject({
  itemId: VaultId.optional(),
  kind: z.enum(["login", "card", "address", "env"]).optional(),
  scope: z.enum(["project", "order"]).optional(),
  machineId: z.string().min(1).max(64).optional(),
  projectId: z.string().min(1).max(200).optional(),
  workstreamId: z.string().min(1).max(64).optional(),
  label: z.string().max(VAULT_LABEL_MAX).optional(),
  sites: z.array(z.string().min(1).max(253)).max(20).optional(),
  envName: EnvName.optional(),
  secret: z.boolean().optional(),
  reach: z.enum(["all", "orders"]).optional(),
  billingAddress: VaultId.optional(),
  // ENV_VALUE_MAX_BYTES UTF-8 bytes at most for a variable's value; the hub checks each kind's bytes.
  fields: z.record(VaultField, z.string().max(ENV_VALUE_MAX_BYTES)).optional(),
});
export type VaultSaveRequest = z.infer<typeof VaultSaveRequest>;

/** Some of an item's fields to show, after the computer's own check, which names `label`. */
export const VaultRevealRequest = z.strictObject({ itemId: VaultId, label: VaultLabel, fields: z.array(VaultField).min(1).max(12) });
export type VaultRevealRequest = z.infer<typeof VaultRevealRequest>;
export type VaultRevealOutcome = { readonly ok: true; readonly fields: Record<string, string> } | { readonly ok: false; readonly error: HubError };

/** One field to copy, main keeping it from the page: a card's `expiry` copies as MM/YY. */
export const VaultCopyRequest = z.strictObject({ itemId: VaultId, label: VaultLabel, field: VaultField });
export type VaultCopyRequest = z.infer<typeof VaultCopyRequest>;

/** The passphrase of a hub whose vault key is in passphrase mode, after a restart. */
export const VaultUnlockRequest = z.strictObject({ passphrase: z.string().min(1).max(1024) });
export type VaultUnlockRequest = z.infer<typeof VaultUnlockRequest>;

/** An error the page caught, for the app log: what failed, the error's own text and the route. Main scrubs it. */
export const ErrorReport = z.strictObject({
  /** The part whose card is up ("the conversation"), or "uncaught error" / "unhandled rejection". */
  what: z.string().min(1).max(200),
  name: z.string().max(200).optional(),
  message: z.string().max(4000),
  stack: z.string().max(20_000).optional(),
  route: z.string().max(4096),
});
export type ErrorReport = z.infer<typeof ErrorReport>;

/** An absolute path the renderer got from a drop (webUtils.getPathForFile). */
export const DropPath = z.string().min(2).max(4096).refine((p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(p), "an absolute path");

// Defined here rather than beside their types (shared/pairing.ts, shared/menu.ts), which the renderer imports: zod
// stays in main's bundle and out of the renderer's startup.
const PairRequest = z.strictObject({
  hub: z.string().trim().min(1).max(2048),
  code: z.string().trim().min(1).max(64),
  target: PairTarget.optional(),
});
/** A hub's new label and colour (null: none). Main trims the label and checks its length. */
const HubChange = z.strictObject({ label: HubLabel, color: HubColor.nullable() });
const ProbeRequest = z.string().trim().min(1).max(2048);
/** The enabled commands; any menu command left out is disabled. */
const MenuState = z.array(z.enum(MENU_COMMANDS)).max(MENU_COMMANDS.length);

/** A browser session's id, as the node mints it. */
export const BrowserSessionId = z.string().regex(/^B[0-9a-f]{32}$/u);
/** A screen peer's id, the window's own (renderer/screens/sessions/rtc.ts). */
const RtcPeer = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);

const coord = z.number().min(-100_000).max(100_000);
const modifiers = z.int().min(0).max(15);
/** A person's input to a page they took over (contracts BrowserInput), in the last frame's pixels. */
export const BrowserInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("mouse"),
    action: z.enum(["pressed", "released", "moved", "wheel"]),
    x: coord,
    y: coord,
    button: z.enum(["none", "left", "middle", "right"]).optional(),
    clickCount: z.int().min(0).max(3).optional(),
    deltaX: coord.optional(),
    deltaY: coord.optional(),
    modifiers: modifiers.optional(),
  }),
  z.strictObject({
    kind: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().min(1).max(32),
    code: z.string().max(32).optional(),
    text: z.string().max(8).optional(),
    modifiers: modifiers.optional(),
  }),
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(10_000) }),
  // The address bar's: the node goes only to an http or https URL.
  z.strictObject({ kind: z.literal("navigate"), url: z.string().min(1).max(2048) }),
  z.strictObject({ kind: z.literal("back") }),
  z.strictObject({ kind: z.literal("forward") }),
  z.strictObject({ kind: z.literal("reload") }),
]);

/** A session to open in a window of its own; main builds the route from these, never from a URL the page sends. */
const Segment = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/u);
/** `hub`: the session's hub, when it isn't the app's first (the route's `?hub=`). */
/** A file transfer's name, which the page makes up. */
export const TRANSFER_ID = /^[A-Za-z0-9_-]{1,64}$/u;
/** A chat's file, to open or save: the project whose chat shows it, and its id. */
export const FileRequest = z.strictObject({
  projectRef: z.strictObject({ machineId: z.string().min(1).max(64), projectId: z.string().min(1).max(200) }),
  attachmentId: z.string().regex(/^F[1-9][0-9]{0,18}$/u),
  /** The page's name for this transfer: main sends its progress under it (fileProgress), and fileCancel stops it. */
  transfer: z.string().regex(TRANSFER_ID).optional(),
});
export type FileRequest = z.infer<typeof FileRequest>;
/** A report to save as a file: its title, and one page of HTML that needs nothing else. */
export const ReportRequest = z.strictObject({
  title: z.string().max(500),
  html: z.string().min(1).max(64_000_000),
  /** What the page is: a report drawn from its Markdown (`document`), or an HTML report as its bot wrote it (`page`). */
  kind: z.enum(["document", "page"]),
});
export type ReportRequest = z.infer<typeof ReportRequest>;
/** A file a bot's page made, to save under the page's name for it. */
export const PageFileRequest = z.strictObject({ name: z.string().min(1).max(500), bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= PAGE_FILE_MAX) });
export type PageFileRequest = z.infer<typeof PageFileRequest>;
export const SessionWindowRequest = z.strictObject({ machineId: Segment, projectId: Segment, session: Segment, hub: z.string().regex(HUB_ID).optional() });
export type SessionWindowRequest = z.infer<typeof SessionWindowRequest>;

const none = z.tuple([]);

/** The argument list each invoke channel accepts. */
export const REQUESTS = {
  [IPC.hubsList]: none,
  [IPC.hubsUpdate]: z.tuple([HubId, HubChange]),
  [IPC.hubSubscribe]: z.tuple([HubId]),
  [IPC.hubUnsubscribe]: z.tuple([HubId]),
  [IPC.hubCall]: z.tuple([HubId, CallRequest]),
  [IPC.hubChat]: z.tuple([HubId, ChatScope.nullable()]),
  [IPC.hubFocus]: z.tuple([HubId, OrderFocus.nullable()]),
  [IPC.hubWatch]: z.tuple([HubId, BrowserSessionId.nullable(), z.boolean().optional()]),
  [IPC.hubInput]: z.tuple([HubId, BrowserSessionId, BrowserInput]),
  [IPC.hubRtc]: z.tuple([HubId, BrowserSessionId, RtcPeer, z.string().max(32_768).nullable()]),
  [IPC.hubRtcWatch]: z.tuple([HubId, BrowserSessionId, RtcPeer.nullable()]),
  [IPC.hubThumbs]: z.tuple([HubId, z.boolean()]),
  [IPC.hubResync]: z.tuple([HubId]),
  [IPC.hubRetryNow]: z.tuple([HubId]),
  [IPC.hubCacheRead]: z.tuple([HubId]),
  // A string's UTF-16 length never exceeds its UTF-8 size, so this is a loose bound; main checks the bytes and the
  // envelope (main/hub/cache.ts).
  [IPC.hubCacheWrite]: z.tuple([HubId, z.string().max(HUB_CACHE_MAX_BYTES)]),
  [IPC.hubConnect]: z.tuple([ConnectRequest]),
  [IPC.hubForget]: z.tuple([HubId]),
  [IPC.pairStart]: none,
  [IPC.pairProbe]: z.tuple([ProbeRequest]),
  [IPC.pairRedeem]: z.tuple([PairRequest]),
  [IPC.pairLook]: z.tuple([PairRequest]),
  [IPC.pairAuto]: none,
  [IPC.pairStore]: none,
  [IPC.pairSetup]: none,
  [IPC.cloudState]: none,
  [IPC.cloudSignIn]: z.union([z.tuple([]), z.tuple([z.object({ move: z.literal(true) }).strict()])]),
  [IPC.cloudFinish]: z.union([z.tuple([z.array(z.number().int().min(0).max(49)).max(50)]), z.tuple([z.array(z.number().int().min(0).max(49)).max(50), z.boolean()])]),
  [IPC.cloudNotMe]: none,
  [IPC.cloudCancel]: none,
  [IPC.cloudReopen]: none,
  [IPC.cloudLink]: none,
  [IPC.cloudSignOut]: none,
  [IPC.cloudConnectComputer]: z.tuple([HubId]),
  [IPC.cloudMoveTargets]: none,
  [IPC.cloudWorkspaces]: none,
  [IPC.cloudMove]: z.tuple([HubId, HubId]),
  [IPC.cloudInvites]: z.tuple([HubId]),
  [IPC.cloudInvite]: z.tuple([HubId, z.object({ email: z.string().max(320), role: z.enum(["member", "admin"]) }).strict()]),
  [IPC.cloudRevokeInvite]: z.tuple([HubId, z.string().regex(/^inv_[0-9a-f]{10}$/u)]),
  [IPC.cloudDeleteTeam]: z.tuple([HubId, z.string().max(200)]),
  [IPC.cloudNewWorkspace]: z.tuple([HubId, z.string().max(200)]),
  [IPC.cloudDeleteAccount]: z.tuple([z.string().max(320)]),
  [IPC.cloudAccountPreview]: none,
  [IPC.cloudInstallGithub]: z.tuple([HubId]),
  [IPC.cloudInstallHost]: z.tuple([HubId, HostAppKeyRequest.shape.host]),
  [IPC.cloudPhoneLink]: z.tuple([HubId]),
  [IPC.cloudGithubRepos]: z.tuple([HubId]),
  [IPC.cloudStartLater]: z.tuple([HubId]),
  [IPC.cloudBilling]: z.tuple([HubId]),
  [IPC.cloudBillingOpen]: z.tuple([
    HubId,
    z.union([
      z.literal("portal"),
      z.object({ plan: z.string().min(1).max(32), return: z.string().min(1).max(200).optional(), business: z.literal(true).optional() }).strict(),
      z.object({ topUp: z.string().min(1).max(32), return: z.string().min(1).max(200).optional(), business: z.literal(true).optional() }).strict(),
    ]),
  ]),
  [IPC.cloudBillingCap]: z.tuple([HubId, z.number().int().min(0).max(100_000_000).nullable()]),
  [IPC.cloudBillingLimit]: z.tuple([
    HubId,
    z.union([z.object({ personId: z.string().min(1).max(200) }).strict(), z.object({ projectId: z.string().min(1).max(200) }).strict()]),
    z.number().int().min(0).max(100_000_000).nullable(),
  ]),
  [IPC.cloudBillingWarnings]: z.tuple([HubId, z.boolean()]),
  [IPC.cloudSignin]: z.tuple([HubId]),
  [IPC.cloudSigninSet]: z.tuple([HubId, z.object({ require: z.enum(["google", "company"]).nullable().optional(), domainJoin: z.boolean().optional() }).strict()]),
  [IPC.cloudSigninDomain]: z.tuple([HubId]),
  [IPC.cloudSigninCompany]: z.tuple([HubId, z.enum(["setup", "test"])]),
  [IPC.cloudConnector]: z.tuple([HubId, ConnectorRequestSchema]),
  [IPC.secretSubmit]: z.tuple([HubId, SecretRequest]),
  [IPC.projectEnvSubmit]: z.tuple([HubId, ProjectEnvRequest]),
  [IPC.mcpServerSubmit]: z.tuple([HubId, McpServerRequest]),
  [IPC.sandboxKeySubmit]: z.tuple([HubId, SandboxKeyRequest]),
  [IPC.browserProxySubmit]: z.tuple([HubId, BrowserProxyRequest]),
  [IPC.mcpOauthClientSubmit]: z.tuple([HubId, McpOauthClientRequest]),
  [IPC.googleKeySubmit]: z.tuple([HubId, GoogleKeyRequest]),
  [IPC.hostAppKeySubmit]: z.tuple([HubId, HostAppKeyRequest]),
  [IPC.githubAppCreate]: z.tuple([HubId, GithubAppRequest]),
  [IPC.githubAppCancel]: none,
  [IPC.githubConnect]: z.tuple([HubId]),
  [IPC.signInReturn]: z.tuple([HubId]),
  [IPC.signInOpen]: z.tuple([z.string().min(1).max(200).nullable(), z.string().max(8192)]),
  [IPC.claudeAccountSubmit]: z.tuple([HubId, ClaudeAccountRequest]),
  [IPC.connectionSubmit]: z.tuple([HubId, ConnectionRequest]),
  [IPC.toolOptionsSubmit]: z.tuple([HubId, ToolOptionsRequest]),
  [IPC.onePasswordSubmit]: z.tuple([HubId, OnePasswordRequest]),
  [IPC.vaultSave]: z.tuple([HubId, VaultSaveRequest]),
  [IPC.vaultReveal]: z.tuple([HubId, VaultRevealRequest]),
  [IPC.vaultCopy]: z.tuple([HubId, VaultCopyRequest]),
  [IPC.vaultUnlock]: z.tuple([HubId, VaultUnlockRequest]),
  [IPC.systemHostName]: none,
  [IPC.machinesJoinHere]: z.tuple([HubId, z.string().regex(/^[a-z0-9-]{1,32}$/u)]),
  [IPC.machinesJoinHereState]: z.tuple([HubId]),
  [IPC.machinesThisComputer]: none,
  [IPC.macSetupOpen]: none,
  [IPC.macSetupRedeem]: z.tuple([z.object({ code: z.string().max(32), hub: z.string().max(2048).optional() }).strict()]),
  [IPC.macSetupJoin]: none,
  [IPC.macSetupHealth]: z.tuple([z.string().max(2048).nullable()]),
  [IPC.macSetupPane]: z.tuple([z.enum(MAC_PANES)]),
  [IPC.macSetupRestart]: none,
  [IPC.macSetupStatus]: none,
  [IPC.macSetupCancel]: none,
  [IPC.macSetupUpdateHub]: z.tuple([z.string().max(2048)]),
  [IPC.macSetupLeave]: none,
  [IPC.macSetupExit]: none,
  [IPC.macPersonalPermissions]: none,
  [IPC.macPersonalTakePrompt]: none,
  [IPC.macPersonalRequest]: z.tuple([z.enum(["accessibility", "screen_recording"])]),
  [IPC.macPersonalOpenPane]: z.tuple([z.enum(["accessibility", "screen_recording"])]),
  [IPC.menuBarRead]: none,
  [IPC.menuBarFit]: z.tuple([z.number().int().min(80).max(4000)]),
  [IPC.menuBarHide]: none,
  [IPC.menuBarMenu]: none,
  [IPC.personalComputerState]: z.tuple([HubId]),
  [IPC.personalComputerEnable]: z.tuple([HubId]),
  [IPC.personalComputerDisable]: z.tuple([HubId]),
  [IPC.personalComputerStop]: z.tuple([HubId, z.string().min(1).max(1024)]),
  [IPC.personalComputerActive]: none,
  [IPC.projectsPickFolder]: none,
  [IPC.projectsReadDrop]: z.tuple([DropPath]),
  [IPC.softwareCompositing]: none,
  [IPC.copy]: z.tuple([z.string().max(1_000_000)]),
  // An artifact's whole page: ARTIFACT_TEXT_CAP characters.
  [IPC.artifactFrame]: z.tuple([z.string().max(2_000_000)]),
  [IPC.appReady]: none,
  [IPC.appNotify]: z.tuple([NotifyRequest]),
  [IPC.appBadge]: z.tuple([z.number().int().min(0).max(9999)]),
  [IPC.appTheme]: z.tuple([z.enum(["system", "light", "dark"])]),
  [IPC.appMenuState]: z.tuple([MenuState]),
  [IPC.appLinkHandler]: z.tuple([LinkHandlerClaim.nullable()]),
  [IPC.appMetrics]: z.tuple([HubId, z.union([
    z.null(), z.enum(["account_connected", "approval_answered"]),
    z.strictObject({ key: z.string().max(128), screen: z.string().max(32) }),
  ])]),
  [IPC.appReplay]: z.tuple([HubId, z.strictObject({
    key: z.string().max(128), session: z.uuid(), window: z.uuid(), events: z.array(z.string().max(REPLAY_EVENT_MAX)).max(5000),
  }).nullable()]),
  [IPC.appPresence]: z.tuple([z.boolean().nullable()]),
  [IPC.appLog]: z.tuple([ErrorReport]),
  [IPC.appReportProblem]: z.tuple([z.string().max(20_000).nullable()]),
  [IPC.appSessionWindow]: z.tuple([SessionWindowRequest]),
  [IPC.updatesState]: none,
  [IPC.updatesCheck]: none,
  [IPC.updatesInstall]: none,
  // The URL rules live in main (main/external.ts), which answers with the reason; this only bounds the size.
  [IPC.openExternal]: z.tuple([z.string().max(8192)]),
  [IPC.fileOpen]: z.tuple([HubId, FileRequest]),
  [IPC.fileSave]: z.tuple([HubId, FileRequest]),
  [IPC.fileDownload]: z.tuple([HubId, FileRequest]),
  // Which paths it shows is main's to say (main/files.ts: only what it saved); this only bounds the size.
  [IPC.fileShow]: z.tuple([z.string().min(1).max(4096)]),
  [IPC.fileCopyImage]: z.tuple([HubId, FileRequest]),
  [IPC.reportSave]: z.tuple([ReportRequest]),
  [IPC.pageFileSave]: z.tuple([PageFileRequest]),
  [IPC.pageImageMenu]: z.tuple([]),
  [IPC.pageImageCopy]: z.tuple([PageFileRequest.shape.bytes]),
  [IPC.fileCancel]: z.tuple([z.string().regex(TRANSFER_ID)]),
} as const satisfies Record<InvokeChannel, z.ZodType>;

export type RequestArgs<C extends InvokeChannel> = z.infer<(typeof REQUESTS)[C]>;

export type Parsed<C extends InvokeChannel> = { ok: true; args: RequestArgs<C> } | { ok: false; reason: string };

export const parseRequest = <C extends InvokeChannel>(channel: C, args: ReadonlyArray<unknown>): Parsed<C> => {
  const result = REQUESTS[channel].safeParse(args);
  return result.success
    ? { ok: true, args: result.data as RequestArgs<C> }
    : { ok: false, reason: z.prettifyError(result.error) };
};
