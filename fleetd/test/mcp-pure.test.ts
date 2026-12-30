import { expect, test } from "bun:test";
import { askRules, custom, launchRules, leadAsking, never, neverWhy, runsUnasked, toolPolicy, verdict } from "../src/hub/integrations/policy.ts";
import { calledIn, newSince, oneSwitch, sameSet } from "../src/hub/mcp_servers/model.ts";
import { checkScope, mayChange, sameTransport } from "../src/hub/mcp_servers/rules.ts";
import { refused as stepRefused } from "../src/hub/project_lead/confirm_rules.ts";
import { floor } from "../src/hub/project_lead/review.ts";
import type { McpServer } from "../src/shared/contracts.ts";
import { PENDING_INPUT_MAX } from "../src/shared/sessions.ts";

const key = (kind: string, role: "read" | "operate" | "admin", machines: "*" | string[]) => ({ kind, grants: [{ role, machines }] }) as never;

test("an MCP server's role switch, a lead's new servers, its scope and who may change it", () => {
  expect(oneSwitch({ lead: false, writers: true, reviewers: false }, true)).toEqual({ roles: { lead: true, writers: true, reviewers: true }, enabled: true });
  expect(newSince({ userServers: true, servers: { a: "1", b: "2" } }, { userServers: true, servers: { a: "1", b: "0" } })).toEqual(["b"]);
  expect(checkScope({ kind: "project", machineId: "m", projectId: "p", extra: 1 })).toEqual({ kind: "project", machineId: "m", projectId: "p" });
  expect(() => checkScope({ kind: "team" })).toThrow("scope is");
  expect(() => mayChange(key("human", "operate", ["m"]), { kind: "project", machineId: "m", projectId: "p" })).not.toThrow();
  expect(() => mayChange(key("human", "operate", "*"), { kind: "global" })).toThrow("only the workspace's owners and admins");
  expect(() => mayChange(key("agent", "admin", "*"), { kind: "global" })).toThrow("Only a person");
  expect(sameTransport({ type: "stdio", command: "x" }, { type: "stdio", command: "x", args: [] })).toBe(true);
  expect(sameTransport({ type: "http", url: "https://a" }, { type: "sse", url: "https://a" })).toBe(false);
});

test("another account signed in to a lead's connection is a change; a lead from before accounts were kept isn't restarted for one", () => {
  const set = (accounts?: Record<string, string>) => ({ userServers: true as const, servers: { google: "1" }, ...(accounts ? { accounts } : {}) });
  const ann = set({ google: "ann@example.com" });
  expect(sameSet(ann, set({ google: "ann@example.com" }))).toBe(true);
  expect(sameSet(ann, set({ google: "work@example.com" }))).toBe(false);
  expect(sameSet(set(), ann)).toBe(true);
  expect(sameSet(set(), { ...ann, servers: { google: "2" } })).toBe(false);
  expect([calledIn(ann, "google"), calledIn(ann, "notion")]).toEqual(["Google (ann@example.com)", "notion"]);
});

test("integration policy blocks escaped and unescaped credentials and distinguishes emails from links", () => {
  const servers = [{ name: "crm", enabled: true, roles: { lead: true, agent: true }, integration: { readTools: [] } }] as unknown as McpServer[];
  // Clean namedRead with an email address (not a link) is allowed.
  expect(verdict("mcp__crm__list_contacts", { note: "contact ada@example.com for details" }, servers)).toEqual({ allow: true });
  // NamedRead with a bare URL asks instead of allowing.
  expect(verdict("mcp__crm__list_contacts", { note: "see docs.example.com/guide" }, servers)).toHaveProperty("ask");
  // Unescaped secret in JSON field blocks on both namedRead and ask tools.
  expect(verdict("mcp__crm__list_contacts", { password: "supersecret99" }, servers)).toHaveProperty("block");
  expect(verdict("mcp__crm__update_contact", { token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, servers)).toHaveProperty("block");
  // JSON-escaped secrets (newlines, quotes) inside nested strings still block.
  expect(
    verdict("mcp__crm__list_contacts", { body: 'line1\npassword="mysecretvalue99"\nline2' }, servers),
  ).toHaveProperty("block");
  expect(
    verdict("mcp__crm__update_contact", { pem: "-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----" }, servers),
  ).toHaveProperty("block");
});

test("a tool's name is refused for money, trading or an account unless its own object shows it is none", () => {
  const server = (name: string, readTools: string[] = []) => ({ name, enabled: true, roles: { lead: true, agent: true }, integration: { readTools } }) as unknown as McpServer;
  // What a connected tool's call gets and what the floor says of it, which agree; "ask" for a card, why for a refusal.
  const named = (name: string, input: Record<string, unknown> = { text: "hi" }) => {
    const at = name.split("__")[1] as string;
    const v = verdict(name, input, [server(at)]);
    if (v === undefined) throw new Error(`${name} is no connected tool's call`);
    const blocked = "block" in v ? v.block : undefined;
    if (!gatewayed(input)) {
      expect([name, floor({ ...input, tool: name })]).toEqual([name, blocked]);
      expect([name, toolPolicy(server(at), name.slice(`mcp__${at}__`.length))]).toEqual([name, blocked !== undefined ? "blocked" : "allow" in v ? "read" : "ask"]);
    }
    return blocked ?? ("ask" in v ? "ask" : "read");
  };
  const gatewayed = (input: Record<string, unknown>) => "name" in input;

  // Ordinary work that shares a word with money or an account: its object says what it is.
  for (const name of [
    "mcp__github__transfer_repository",
    "mcp__jira__transfer_issue",
    "mcp__github__register_webhook",
    "mcp__zoom__register_webinar",
    "mcp__calendar__register_attendee",
    "mcp__github__transferRepository",
    "mcp__gitlab__transfer_project",
    "mcp__drive__transfer_files",
    "mcp__phone__transfer_call",
    "mcp__desk__transfer_conversation",
    "mcp__sentry__register_device",
    "mcp__discord__register_commands",
    "mcp__kafka__register_schema",
    "mcp__zoom__signup_attendee",
    "mcp__zoom__sign_up_attendee",
  ]) {
    expect([name, named(name)]).toEqual([name, "ask"]);
  }
  // Such a name asks even when it reads or the server lists it as a read, so the floor sees what it sends: a password
  // in a search for stock photos is refused as in any send.
  const photos = server("photos", ["search_stock_photos"]);
  for (const name of ["mcp__photos__search_stock_photos", "mcp__drive__list_transfer_files"]) expect([name, named(name)]).toEqual([name, "ask"]);
  expect(toolPolicy(photos, "search_stock_photos")).toBe("ask");
  expect(verdict("mcp__photos__search_stock_photos", { query: "password: sunshine" }, [photos])).toHaveProperty("ask");
  expect(floor({ tool: "mcp__photos__search_stock_photos", query: "password: sunshine" })).toBe(neverWhy("credential"));
  expect(named("mcp__hub__call_tool", { name: "search_stock_photos", arguments: { query: "sunset" } })).toBe("ask");

  // Alone, with an object that could be money or an account, or with the object anywhere but right after and last: as
  // ever. A word after the object may be what really moves.
  for (const name of [
    "mcp__bank__transfer_money",
    "mcp__bank__transfer_funds",
    "mcp__bank__wire_transfer",
    "mcp__bank__transfer",
    "mcp__bank__transfers",
    "mcp__bank__create_transfer",
    "mcp__bank__transfer_asset",
    "mcp__bank__transfer_ownership",
    "mcp__bank__transfer_issue_funds",
    "mcp__bank__transfer_file_and_transfer",
    "mcp__bank__issue_transfer",
    "mcp__bank__repository_transfer",
    "mcp__bank__transfer__file",
    "mcp__bank__transfer_project_balance",
    "mcp__bank__transfer_issue_shares",
    "mcp__bank__transfer_file_and_balance",
    "mcp__pay__transfer_repository_payment",
    "mcp__db__withdraw_request",
    "mcp__chain__send_transaction",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("money")]);
  }
  for (const name of [
    "mcp__broker__place_order",
    "mcp__broker__buy_stock",
    "mcp__broker__stock_trade",
    "mcp__shop__update_stock",
    "mcp__photos__sell_stock_photos",
    "mcp__gh__create_trade_label",
    "mcp__dex__swap_tokens",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("trading")]);
  }
  for (const name of [
    "mcp__auth__create_account",
    "mcp__auth__register_account",
    "mcp__auth__register_user",
    "mcp__auth__register",
    "mcp__auth__sign_up",
    "mcp__auth__signup",
    "mcp__auth__signup_user",
    "mcp__auth__sign_up_user",
    "mcp__auth__open_account",
    "mcp__auth__register_device_account",
    "mcp__auth__register_device_user",
    "mcp__auth__register_webinar_user",
    "mcp__auth__sign_up_attendee_user",
    "mcp__auth__register_attendee_with_new_account",
    "mcp__auth__webhook_register",
    "mcp__github__create_account_token",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("accounts")]);
  }
  // A server's name is no object's verb: the floor, which reads the whole name, refuses these as ever.
  expect(floor({ tool: "mcp__transfer__issue" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__transfer__repository_list" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__stock__photos" })).toBe(neverWhy("trading"));
  expect(floor({ tool: "mcp__register__webhook" })).toBe(neverWhy("accounts"));
  // Orders, payments and buying keep the person's card.
  for (const name of ["mcp__stripe__create_payment", "mcp__shopify__create_order", "mcp__store__buy_item"]) {
    expect([name, named(name)]).toEqual([name, "ask"]);
  }

  // A gateway is judged by the tool it runs, the same way.
  expect(named("mcp__hub__call_tool", { name: "transfer_repository", arguments: { repo: "acme/app" } })).toBe("ask");
  expect(named("mcp__hub__call_tool", { name: "transfer_money", arguments: { to: "acme" } })).toBe(neverWhy("money"));
  expect(named("mcp__hub__call_tool", { name: "register_user", arguments: {} })).toBe(neverWhy("accounts"));
  // A tool the person marked as reading is left out at launch when its name refuses, and one whose object cleared a
  // word is not let through unasked.
  expect(launchRules([server("github", ["list_repositories", "transfer_repository", "transfer_money", "register_webhook", "register_user"])])).toEqual({
    allowed: ["mcp__github__list_repositories"],
    disallowed: ["mcp__github__transfer_money", "mcp__github__register_user"],
  });

  // Only a tool's own name is read this way. Text that stands beside it, a link and a step's button are read whole.
  expect(floor({ tool: "mcp__github__update_repository", kind: "transfer repository" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__github__transfer_repository", kind: "transfer" })).toBe(neverWhy("money"));
  expect(floor({ tool: "WebFetch", url: "https://bank.example/transfer/file?amount=20" })).toBe(neverWhy("money"));
  expect(never("transfer repository")).toBe("money");
  expect(never("register webhook")).toBe("accounts");
  expect(stepRefused({ site: "bank.example", button: "Transfer file", does: "moves the file to the other account" })).toContain("pays, orders or trades");
});

test("a custom connection's tool asks only when its name says send, share, delete or spend, and only for a bot whose setting asks", () => {
  // As the Custom MCP form saves one: no `integration`.
  const crm = { name: "crm", scope: { kind: "global" }, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://mcp.example/mcp" } } as unknown as McpServer;
  /** What a call gets on a bot set to Every send or When unsure: the action it asks for, the refusal's words, or "runs". */
  const asking = (tool: string, input: unknown = { text: "hi" }) => {
    const v = verdict(`mcp__crm__${tool}`, input, [crm], true);
    return v === undefined ? "none" : "allow" in v ? "runs" : "ask" in v ? v.ask.action : v.block;
  };
  const acts = [
    ["send_message", "send"],
    ["sendEmail", "send"],
    ["reply_to_thread", "send"],
    ["post_update", "send"],
    ["invite_member", "send"],
    ["share_document", "share"],
    ["grant_access", "share"],
    ["delete_contact", "delete"],
    ["remove_member", "delete"],
    ["create_payment", "spend"],
    ["buy_credits", "spend"],
  ] as const;
  for (const [tool, action] of acts) expect([tool, asking(tool)]).toEqual([tool, action]);
  // The card says the connection, the tool and all of what it would send.
  expect(verdict("mcp__crm__send_message", { to: "ada@example.com", body: "hi" }, [crm], true)).toEqual({
    ask: { server: "crm", tool: "send_message", action: "send", title: "Use send_message on crm", input: '{\n  "body": "hi",\n  "to": "ada@example.com"\n}' },
  });
  // A gateway's call is the tool it runs.
  expect(asking("call_tool", { name: "send_email", arguments: { to: "ada@example.com" } })).toBe("send");
  expect(asking("call_tool", { name: "list_emails", arguments: {} })).toBe("runs");
  // Reads, plain writes and names that say nothing run unasked, whatever they are called with: a read named after a
  // message or a permission, a write, a name fleetd refuses on other connections.
  const plain = ["get_message", "list_emails", "search_messages", "get_permissions", "get_order", "update_contact", "create_page", "upload_file", "run_query", "frobnicate", "transfer_money", "register_user"];
  for (const tool of plain) expect([tool, asking(tool)]).toEqual([tool, "runs"]);
  expect(asking("update_contact", { note: "see https://example.com/a", password: "supersecret99" })).toBe("runs");
  // What asks is held to what any connection's asking call is: no credential goes out, and nothing too large to show.
  expect(asking("send_message", { body: "the password: hunter22 opens it" })).toBe(neverWhy("credential"));
  expect(asking("send_message", { body: "x".repeat(100_001) })).toContain("too large to show");

  // On Never every tool runs, as it did in every setting before: the caller says nothing, or that the bot doesn't ask.
  for (const tool of [...acts.map(([tool]) => tool), ...plain]) {
    expect([tool, verdict(`mcp__crm__${tool}`, { text: "hi" }, [crm])]).toEqual([tool, { allow: true }]);
    expect([tool, verdict(`mcp__crm__${tool}`, { text: "hi" }, [crm], false)]).toEqual([tool, { allow: true }]);
  }
  expect(verdict("mcp__crm__send_message", { body: "the password: hunter22 opens it" }, [crm])).toEqual({ allow: true });

  // At launch: allowed whole only for a bot that doesn't ask. One that asks gets no rule for it, so each call reaches
  // the workspace, which answers by the name.
  expect(launchRules([crm])).toEqual({ allowed: ["mcp__crm"], disallowed: [] });
  expect(launchRules([crm], false)).toEqual({ allowed: ["mcp__crm"], disallowed: [] });
  expect(launchRules([crm], true)).toEqual({ allowed: [], disallowed: [] });
  // A connection with its reads marked is the same in every setting.
  const marked = { ...crm, name: "wiki", integration: { readTools: ["list_pages"] } } as McpServer;
  expect(launchRules([crm, marked], true)).toEqual({ allowed: ["mcp__wiki__list_pages"], disallowed: [] });
  expect(launchRules([crm, marked])).toEqual({ allowed: ["mcp__crm", "mcp__wiki__list_pages"], disallowed: [] });
  expect(verdict("mcp__wiki__update_page", { text: "hi" }, [marked], false)).toHaveProperty("ask");
});

test("a custom connection's tool is judged by its verb, not by a thing its name mentions", () => {
  const custom = { name: "crm", scope: { kind: "global" }, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://mcp.example/mcp" } } as unknown as McpServer;
  /** What a call gets on a bot set to Every send or When unsure: the action it asks for, or "runs". */
  const asking = (tool: string, input: unknown = { text: "hi" }) => {
    const v = verdict(`mcp__crm__${tool}`, input, [custom], true);
    return v === undefined ? "none" : "allow" in v ? "runs" : "ask" in v ? v.ask.action : v.block;
  };
  const table: [string, string][] = [
    // The verb sends, shares, deletes or spends.
    ["send_message", "send"],
    ["message_user", "send"],
    ["email_customer", "send"],
    ["share_file", "share"],
    ["delete_note", "delete"],
    ["buy_ticket", "spend"],
    ["book_table", "spend"],
    ["messages_send", "send"],
    // A name that ends on its verb, whatever thing leads it.
    ["email_send", "send"],
    ["draft_send", "send"],
    ["draft_publish", "send"],
    ["comment_delete", "delete"],
    ["wp_comment_delete", "delete"],
    ["label_delete", "delete"],
    ["list_delete", "delete"],
    ["schedule_delete", "delete"],
    ["list_remove", "delete"],
    ["find_and_delete_messages", "delete"],
    // The word is only the thing the tool reads or writes.
    ["message_history", "runs"],
    ["get_message_history", "runs"],
    ["list_messages", "runs"],
    ["create_ticket", "runs"],
    ["update_ticket", "runs"],
    ["update_email_template", "runs"],
    ["search_posts", "runs"],
    ["get_post", "runs"],
    ["read_post", "runs"],
    ["get_share_link", "runs"],
    ["list_payments", "runs"],
    ["get_booking", "runs"],
    ["email_templates", "runs"],
    ["email_report", "runs"],
    // Making a message or an email sends it, when that is what the name ends on.
    ["create_message", "send"],
    ["add_message", "send"],
    ["new_message", "send"],
    ["write_email", "send"],
    ["create_email", "send"],
    ["schedule_email", "send"],
    ["create_tweet", "send"],
    ["schedule_tweet", "send"],
    ["twitter_create_tweet", "send"],
    ["post_tweet", "send"],
    ["create_post", "send"],
    ["schedule_post", "send"],
    ["submit_post", "send"],
    ["make_post", "send"],
    // A share link made is a share; one read isn't.
    ["create_share_link", "share"],
    ["create_shared_link", "share"],
    ["add_sharing_link", "share"],
    ["create_permission", "runs"],
    ["add_permission", "runs"],
    ["create_message_template", "runs"],
    ["create_email_template", "runs"],
    ["add_message_reaction", "runs"],
    ["update_message", "runs"],
    // Making a payment or a charge, or placing an order, moves money; other records with such a name don't.
    ["create_payment", "spend"],
    ["make_payment", "spend"],
    ["submit_payment", "spend"],
    ["create_charge", "spend"],
    ["add_charge", "spend"],
    ["place_order", "spend"],
    ["submit_order", "spend"],
    ["pay_invoice", "spend"],
    ["get_or_create_payment", "spend"],
    ["schedule_payment", "spend"],
    ["schedule_charge", "spend"],
    ["write_payment", "spend"],
    ["create_payment_intent", "spend"],
    ["stripe_confirm_payment_intent", "spend"],
    ["stripe_capture_payment_intent", "spend"],
    ["retrieve_payment_intent", "runs"],
    ["process_payment", "spend"],
    ["execute_payment", "spend"],
    ["capture_payment", "spend"],
    ["confirm_payment", "spend"],
    ["approve_payment", "spend"],
    ["authorize_payment", "spend"],
    ["refund_payment", "spend"],
    ["complete_checkout", "spend"],
    ["complete_purchase", "spend"],
    ["make_purchase", "spend"],
    ["create_checkout_session", "runs"],
    ["list_purchases", "runs"],
    ["create_order", "runs"],
    ["create_subscription", "runs"],
    ["create_invoice", "runs"],
    ["create_booking", "runs"],
    ["update_payment", "runs"],
    ["get_payment", "runs"],
    // Slack.
    ["slack_post_message", "send"],
    ["slack_reply_to_thread", "send"],
    ["slack_send_message", "send"],
    ["slack_schedule_message", "send"],
    ["conversations_add_message", "send"],
    ["slack_list_channels", "runs"],
    ["slack_get_channel_history", "runs"],
    ["slack_get_thread_replies", "runs"],
    ["slack_add_reaction", "runs"],
    ["slack_search_public_and_private", "runs"],
    ["conversations_history", "runs"],
    ["conversations_search_messages", "runs"],
    // Linear.
    ["list_issues", "runs"],
    ["get_issue", "runs"],
    ["create_issue", "runs"],
    ["update_issue", "runs"],
    ["create_comment", "runs"],
    ["list_issue_statuses", "runs"],
    ["search_documentation", "runs"],
    // Notion.
    ["notion-search", "runs"],
    ["notion-fetch", "runs"],
    ["notion-create-pages", "runs"],
    ["notion-update-page", "runs"],
    ["notion-move-pages", "runs"],
    ["notion-create-comment", "runs"],
    ["notion-get-users", "runs"],
    ["API-retrieve-a-page", "runs"],
    ["API-patch-page", "runs"],
    ["API-delete-a-block", "delete"],
    // GitHub.
    ["create_pull_request", "runs"],
    ["merge_pull_request", "runs"],
    ["add_issue_comment", "runs"],
    ["create_or_update_file", "runs"],
    ["push_files", "runs"],
    ["get_file_contents", "runs"],
    ["list_notifications", "runs"],
    ["manage_notification_subscription", "runs"],
    ["delete_file", "delete"],
    ["delete_workflow_run_logs", "delete"],
    // Stripe.
    ["create_customer", "runs"],
    ["create_payment_link", "runs"],
    ["finalize_invoice", "runs"],
    ["create_refund", "runs"],
    ["list_payment_intents", "runs"],
    ["list_subscriptions", "runs"],
    ["update_subscription", "runs"],
    ["cancel_subscription", "runs"],
    ["retrieve_balance", "runs"],
    // Jira.
    ["jira_search", "runs"],
    ["jira_get_issue", "runs"],
    ["jira_create_issue", "runs"],
    ["jira_update_issue", "runs"],
    ["jira_add_comment", "runs"],
    ["jira_transition_issue", "runs"],
    ["jira_delete_issue", "delete"],
    ["jira_remove_issue_link", "delete"],
    ["createJiraIssue", "runs"],
    ["addCommentToJiraIssue", "runs"],
    ["searchJiraIssuesUsingJql", "runs"],
  ];
  for (const [tool, does] of table) expect([tool, asking(tool)]).toEqual([tool, does]);
  // A gateway's call is judged by the verb of the tool it runs.
  expect(asking("call_tool", { name: "message_history", arguments: {} })).toBe("runs");
  expect(asking("call_tool", { name: "create_ticket", arguments: {} })).toBe("runs");
  expect(asking("call_tool", { name: "message_user", arguments: {} })).toBe("send");
  // On Never all of them run, as ever.
  for (const [tool] of table) expect([tool, verdict(`mcp__crm__${tool}`, { text: "hi" }, [custom])]).toEqual([tool, { allow: true }]);

  // A connection with its reads marked keeps the stricter rule, where a thing in the name is enough: only a ticket
  // is no longer money by itself, anywhere.
  const marked = { ...custom, name: "desk", integration: { readTools: [] } } as McpServer;
  const named = (tool: string) => {
    const v = verdict(`mcp__desk__${tool}`, { text: "hi" }, [marked], true);
    return v === undefined ? "none" : "allow" in v ? "runs" : "ask" in v ? v.ask.action : v.block;
  };
  const kept: [string, string][] = [
    ["message_history", "send"],
    ["update_email_template", "send"],
    ["get_post", "send"],
    ["get_share_link", "share"],
    ["create_payment", "spend"],
    ["create_order", "spend"],
    ["update_subscription", "spend"],
    ["buy_ticket", "spend"],
    ["book_ticket", "spend"],
    ["create_ticket", "write"],
    ["update_ticket", "write"],
    ["close_ticket", "write"],
    ["get_ticket", "runs"],
  ];
  for (const [tool, does] of kept) expect([tool, named(tool)]).toEqual([tool, does]);
});

test("a lead that asks names every connection it has, is asked for each one's every tool, and its own computer runs only what never asks", () => {
  const base = { scope: { kind: "global" }, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://mcp.example/mcp" } };
  // As the Custom MCP form saves one, one with its reads marked, and Google's own.
  const crm = { ...base, name: "crm" } as unknown as McpServer;
  const wiki = { ...base, name: "wiki", integration: { readTools: ["list_pages"] } } as unknown as McpServer;
  const google = { ...base, name: "google", provider: "composio" } as unknown as McpServer;
  const off = { ...base, name: "off", enabled: false } as unknown as McpServer;
  const agents = { ...base, name: "agents", roles: { lead: false, writers: true, reviewers: true } } as unknown as McpServer;
  const own = { ...base, name: "fleetd" } as unknown as McpServer;
  const asking = leadAsking([crm, wiki, google, off, agents, own]);
  // Only what the calls are judged by goes to the lead's computer: no address, no key.
  expect(asking).toEqual([{ name: "crm" }, { name: "wiki", integration: { readTools: ["list_pages"] } }, { name: "google", provider: "composio" }]);
  // One ask rule a connection, for every tool of it: claude ranks it above any rule that allows one of them.
  expect(askRules(asking)).toEqual(["mcp__crm", "mcp__wiki", "mcp__google"]);
  expect(askRules([])).toEqual([]);

  const runs = (tool: string, input: unknown = { id: "c-1" }) => runsUnasked(tool, input, asking);
  // Reads and plain writes run where they are asked for, on each kind of connection.
  for (const tool of ["mcp__crm__list_contacts", "mcp__crm__update_contact", "mcp__crm__frobnicate", "mcp__wiki__list_pages", "mcp__wiki__get_page", "mcp__google__gmail_search", "mcp__google__gmail_draft"]) {
    expect([tool, runs(tool)]).toEqual([tool, true]);
  }
  // What asks, or is refused, is the workspace's to answer: a send, share, delete or spend, a named connection's
  // write, a tool Google's server doesn't have.
  for (const tool of ["mcp__crm__send_message", "mcp__crm__share_document", "mcp__crm__delete_contact", "mcp__crm__create_payment", "mcp__wiki__update_page", "mcp__wiki__transfer_money", "mcp__google__gmail_send", "mcp__google__no_such_tool"]) {
    expect([tool, runs(tool)]).toEqual([tool, false]);
  }
  // A gateway's call is the tool its input names.
  expect(runs("mcp__crm__call_tool", { name: "list_emails", arguments: {} })).toBe(true);
  expect(runs("mcp__crm__call_tool", { name: "send_email", arguments: { to: "ada@example.com" } })).toBe(false);
  expect(runs("mcp__wiki__call_tool", { name: "get_page", arguments: {} })).toBe(true);
  expect(runs("mcp__wiki__call_tool", { name: "delete_page", arguments: {} })).toBe(false);
  // A named connection's read that carries a link or a credential asks, as it does at the workspace.
  expect(runs("mcp__wiki__get_page", { note: "see https://example.com/a" })).toBe(false);
  expect(runs("mcp__wiki__get_page", { password: "supersecret99" })).toBe(false);
  // What it can't tell it never runs: a connection it wasn't told of, the machine's own, fleetd's tools, a tool that
  // is no connection's, an input it wasn't given or that is larger than a prompt carries.
  for (const tool of ["mcp__other__list_things", "mcp__crmx__list_things", "mcp__off__list_things", "mcp__agents__list_things", "mcp__fleetd__agents", "mcp__crm", "mcp__crm__", "Bash", "WebFetch", "list_contacts"]) {
    expect([tool, runs(tool)]).toEqual([tool, false]);
  }
  expect(runsUnasked("mcp__crm__list_contacts", undefined, asking)).toBe(false);
  expect(runs("mcp__crm__list_contacts", { text: "x".repeat(PENDING_INPUT_MAX) })).toBe(false);
  expect(runs("mcp__crm__list_contacts", { text: "x".repeat(PENDING_INPUT_MAX - 100) })).toBe(true);
  expect(runs("mcp__crm__list_contacts", null)).toBe(true);
  // With no connection named, as on Never and for every agent, nothing is answered here.
  expect(runsUnasked("mcp__crm__list_contacts", {}, [])).toBe(false);
});

test("treg calls ask even for a paid lookup on a renamed account, while catalog searches run", () => {
  const account = (name: string, url: string): McpServer => ({
    name, enabled: true, roles: { lead: true, writers: true, reviewers: true }, scope: { kind: "global" },
    transport: { type: "http", url }, updatedAt: new Date(0).toISOString(),
  });
  const servers = [account("tools", "https://example.com"), account("tools__work", "https://treg.to/mcp"), account("treg", "https://example.org")];
  const asking = leadAsking(servers);
  const input = { endpoint_id: "treg.web.extract", params: { url: "https://example.com" } };
  for (const tool of ["call", "call_media", "task_status", "catalog_request", "feedback", "review", "mark"]) {
    const name = `mcp__tools__work__${tool}`;
    expect(verdict(name, input, servers, true)).toMatchObject({ ask: { action: ["call", "call_media", "task_status"].includes(tool) ? "spend" : "send" } });
    expect(toolPolicy(servers[1]!, tool)).toBe("ask");
    expect(runsUnasked(name, input, asking)).toBe(false);
    expect(verdict(name, input, servers, false)).toEqual({ allow: true });
    expect(verdict(`mcp__treg__${tool}`, input, servers, true)).toEqual({ allow: true });
  }
  expect(runsUnasked("mcp__tools__work__catalog_search", {}, asking)).toBe(true);
});

test("a treg integration's read rules cannot clear a billable call when approvals are on", () => {
  const tools = ["task_status", "call", "call_media"];
  for (const readTools of [[], tools]) {
    const server: McpServer = {
      name: "work", enabled: true, roles: { lead: true, writers: false, reviewers: false }, scope: { kind: "global" },
      transport: { type: "http", url: "https://treg.to/mcp/" }, integration: { readTools }, updatedAt: new Date(0).toISOString(),
    };
    for (const tool of tools) {
      const name = `mcp__work__${tool}`;
      expect(custom(name, [server])).toBe(true);
      expect(verdict(name, {}, [server], true)).toMatchObject({ ask: { action: "spend" } });
      expect(toolPolicy(server, tool)).toBe("ask");
      expect(runsUnasked(name, {}, leadAsking([server]))).toBe(false);
      expect(launchRules([server], true).allowed).not.toContain(name);
    }
    expect(verdict("mcp__work__task_status", {}, [server], false)).toEqual({ allow: true });
  }
});
