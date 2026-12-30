// Also exported as fleetd/apps/analytics. Check the entire JSON event before adding PostHog's
// transport fields (token, distinct_id, session and timestamp). No arbitrary property bags.

type Rule = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Rule>>;

const oneOf = (...values: string[]): Rule => (v) => typeof v === "string" && values.includes(v);
const pattern = (re: RegExp): Rule => (v) => typeof v === "string" && re.test(v);
const optional = (check: Rule): Rule => (v) => v === undefined || check(v);
const flag: Rule = (v) => typeof v === "boolean";
const coordinate: Rule = (v) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 100_000_000;
const object = (fields: Fields): Rule => (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  return Object.keys(v).every((key) => Object.prototype.hasOwnProperty.call(fields, key))
    && Object.entries(fields).every(([key, check]) => check((v as Record<string, unknown>)[key]));
};

const uuid = pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const flags = { test: optional(flag), internal: optional(flag) };
const tag = optional(pattern(/^[a-z0-9._-]{1,64}$/u));
const source = { utm_source: tag, utm_medium: tag, utm_campaign: tag, utm_content: tag, utm_term: tag, $referring_domain: tag };
const plan = oneOf("solo", "team", "scale");
const serviceArea = oneOf(
  "frame", "accounts", "analytics", "app", "artifacts", "audit", "automations", "billing", "browser", "chat",
  "connections", "decisions", "github", "google", "hosted", "hosts", "keys", "leads", "link", "login", "machines",
  "mcp_servers", "oauth", "ops", "orders", "pair", "people", "projects", "share_links", "status", "tailnet", "tasks",
  "train", "transfer", "vault", "web",
);

export const appScreen = oneOf(
  "home", "project", "screens", "factory", "time", "projects.add", "connections", "onboarding", "setup", "start", "session",
  "agents", "sessions", "prs", "train", "checklist", "artifacts", "pinned", "phone", "activity", "decisions", "asked", "skills",
  "general", "accounts", "ai", "vault", "your-memory", "devices", "hubs", "projects", "bot-memory", "automations", "rules",
  "prompts", "project-vault", "hub.people", "hub.usage", "hub.machines", "hub.providers", "hub.github", "hub.billing",
  "hub.signin", "hub.browser", "hub.audit", "hub.share", "hub.updates", "hub.agents", "hub.profiles", "hub.tools",
  "hub.prompts", "hub.accounts", "hub.vault", "hub.setup",
);

const frame = (filename: Rule) => object({
  platform: oneOf("custom"), lang: oneOf("javascript"), filename, function: optional(oneOf("?")),
  lineno: coordinate, colno: coordinate, in_app: (v) => v === true, resolved: (v) => v === true,
});
// The phone's: an offset into its one Hermes bundle. PostHog reads it back to a source line from the map uploaded under
// chunk_id (.github/release/mobile-maps.mjs): an over-the-air bundle's hash, or a native build's platform and number.
const phoneFrame = object({
  platform: oneOf("hermes"), lang: oneOf("javascript"), filename: oneOf("main.jsbundle"), function: oneOf("?"),
  colno: coordinate, in_app: (v) => v === true, chunk_id: pattern(/^(?:[0-9a-f]{32}|(?:ios|android)-\d{1,10})$/u),
});
const exception = (validFrame: Rule): Rule => {
  const entry = object({
    type: oneOf("Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "AggregateError"),
    value: oneOf(""),
    mechanism: object({ handled: flag, synthetic: (v) => v === false }),
    stacktrace: object({ type: oneOf("raw"), frames: (v) => Array.isArray(v) && v.length <= 20 && v.every(validFrame) }),
  });
  return (v) => Array.isArray(v) && v.length === 1 && entry(v[0]);
};

const service: Fields = {
  ...flags, surface: oneOf("service"), release: pattern(/^[A-Za-z0-9._-]{1,40}$/u), workspace_id: optional(uuid),
};
const app: Fields = {
  // The replay it happened in, while one runs.
  ...flags, surface: oneOf("web", "desktop", "phone"), workspace_id: uuid, $session_id: optional(uuid),
  release: pattern(/^(?:dev|web|unknown|[0-9a-f]{7,40}|\d{1,10}|\d+\.\d+\.\d+(?:\+\d{8}\.[0-9a-f]{7,12}|-edge\.[\d.]+)?)$/u),
};
// Reviewed chunk stems from out/{web,renderer}/assets (strip the eight-character
// build hash), plus the main process. Unknown filenames never leave the app.
const bundles = new Set(`
AddProjectScreen AdminGithub AgentCard AgentRows Agents AgentsPane Ai Approvals Ask AuditLog Billing BotItem
BotMemory BotMenu BotRelay Boundary BrowserAddress Button Chart ChatScreen ChecklistPane Choice CloudAccount Code
ColorPick ConnectAction ConnectionsSheet ContextMenuPanel DeleteAccountDialog DeleteTeam Devices DialogPanel Diff DiffBlock
EmptyChat EventBody Exact FactoryScreen FactoryTabs FilterBar Find FirstRun FleetCap Gate Geist-Medium-basic Geist-Medium-latin
Geist-Medium-more Geist-Regular-basic Geist-Regular-latin Geist-Regular-more Geist-SemiBold-basic
Geist-SemiBold-latin Geist-SemiBold-more GeistMono-Regular-basic GeistMono-Regular-latin GeistMono-Regular-more
GitHosts Github GithubMark GoogleSignIn Guide HandMarks HubPages
HubStatus Hubs ImageStrip ImageViewer ImportMemory InboxPanel InlineChatItem Limits ListDetail Listen MacSetup MachinePage
Mark Markdown.module MarkdownBody Members Memory Memory.module MentionLine MentionPicker MenuBar Misc.module MissingBot ModelList ModelMenu
Models MoveToCloud Name NewScreen NewWorkspace OnboardingScreen OnePassword Overlay.module Palette Palette.module
PauseNotice People PersonalComputerLine PersonalComputerPermissions PhoneDialog PhonePane PictureChip Places PrCard PreviewCard PrDetail ProjectList ProjectPanel Projects
Prompts Providers RecentSteps Remembered RemoveProjectDialog ReportBlock RestartLine ScreenCard Screens
ScreensPage ScreensPill SectionName Segmented Select SessionRows SessionView SessionWindow SettingsScreen
SettingsSheet SetupScreen ShareLinks Shell ShortcutsSheet SignIn SignInForm Signin SkillList Skills SkillsPane StartScreen
Tabs Tailscale TimeScreen Toast ToastList TurnList Updates UpdatesHost Usage UsageTokens Vault VaultForms VaultImportCard
WorkspaceRow account accounts actions activity addMachine admin.module agentsModel app app-window appMetrics appReplay
arrow-left artifactLink artifactPage attachments auditModel automations back base64 billing blocks.module
browserAddress bubbles catalog check checks chevron-left chevron-right circle circle-check circle-dashed circle-x
claudeEndpoint claudeModel claudeParts claudeToken clipboard clock cloud commands connect connections connector core
counts createLucideIcon credit-card css data devicesModel diff dist editor efforts engine-javascript external-link
feed files filters finished first focusProject folds format github globe go hand held hidden hooks html hub hubFeed icons
icons-later idle index invites javascript json jsx kept key-round key-square keys laptop legal lib
libsodium-wrappers live lock machineText mail main map-pin markdown marked message-square-text model modelChips
navigation onboarding.module oneAtATime overlays page palette panes parts payments pdf phone phoneLink pickScreen picture pin plug preload-helper
profiles projectModel projects projects.module prose provided providers python queries reach react Replays recorder removal reopen
reportPage reveal role rolldown-runtime route routes rust scene screens search secret sessions.module settings.module settingsPages
setupsRead shell shellscript shortcuts sidebarLayout signInPicker signin simplePanel skillsModel sliders-horizontal source
spec sql start start.module startLeft state stepWords steps store stray stream strip timing toml toolOptions transfer trash triangle-alert
tsx typescript ui under undo-2 updates useHostApps usePeople vault vaultModel vaultParts view.module viewer.module waits
wake web when whoMergesModel windows words workspaces yaml yourWork YouRows
`.trim().split(/\s+/u).map((name) => `${name}.js`));
export const bundle: Rule = (value) => typeof value === "string" && bundles.has(value);
const appException = object({ ...app, surface: oneOf("web", "desktop"), screen: appScreen, $exception_list: exception(frame(bundle)) });
const phoneException = object({ ...app, surface: oneOf("phone"), screen: appScreen, $exception_list: exception(phoneFrame) });
const serviceException = object({
  ...service, area: optional(serviceArea),
  $exception_list: exception(frame(pattern(/^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.ts$/u))),
});

const events: Fields = {
  sign_up_completed: object({ ...service, ...source, method: oneOf("email", "google", "apple", "github", "sso", "other") }),
  signed_in: object({ ...service, method: oneOf("email", "google", "apple", "github", "sso", "other") }),
  workspace_created: object({ ...service, ...source, kind: oneOf("first", "additional", "move") }),
  first_bot_created: object(service),
  first_message_sent: object(service),
  first_agent_started: object({ ...service, kind: oneOf("lead", "agent") }),
  first_merged_change: object(service),
  first_payment_completed: object({ ...service, payment_kind: oneOf("plan", "topup"), plan: optional(plan) }),
  plan_ended: object({ ...service, plan, end_reason: oneOf("cancelled", "expired", "deleted") }),
  app_opened: object(app),
  screen_opened: object({ ...app, screen: appScreen }),
  account_connected: object(app),
  approval_answered: object(app),
  $exception: (v) => appException(v) || phoneException(v) || serviceException(v),
};

export const allowedEvent = (event: string, properties: unknown): boolean =>
  Object.prototype.hasOwnProperty.call(events, event) && events[event]?.(properties) === true;
