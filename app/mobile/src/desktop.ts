// What the phone app takes from the desktop app, all in one place: the /app protocol's generated types, the pairing
// rules, a file's trip to and from the hub, the chat reducers, whose a project is and the tools it calls, the Add
// project flow, its watchers' words, its approvals', who merges' and payments' words, the prose
// diff a skill's history shows, the Update button's run and its wording, the characters an approval card marks, the
// state glyph's frames, the lead's turn line's words and how it holds steady, a chat row's second line, a finished agent's words and an order's whole time (finished.ts), the New screen picker's machines, the device a phone screen shows (deviceModel), custom MCPs and Tailscale's words and logo, a cloud bot waking and the working row (wake.ts), steps in plain words (steps.ts), an artifact link's target (artifactTarget.ts),
// the services a bot asks to connect (connect.ts), fleetd cloud's accounts call and the workspace pickers' words (workspaces.ts), what tells bots of one name apart (twins.ts), whether Google is connected, and
// GitCafe's and Origin's state in a line, and what the app's icon counts, and the
// events and errors PostHog gets with their one list of what may leave (analytics.ts). Pure modules that import no packages, so Metro and vitest read them as they are (metro.config.js); ci.yml
// runs this app's checks when they change.
export { BOTS_EACH, botsOf, withBotOrders } from "../../desktop/src/shared/bots";
export { asksBack, INBOX_ARM_MS, INBOX_LAST_MS, INBOX_NEXT_MS, INBOX_UNDO_MS, inboxCount, inboxDated, inboxFailed, inboxHeld, inboxLabel, inboxList, inboxNext, inboxWaits, type InboxLike } from "../../desktop/src/shared/inbox";
export { twinLines } from "../../desktop/src/shared/twins";
export { inARow } from "../../desktop/src/shared/inARow";
export { cardOpen, CHAT_UNREAD, QUESTIONS_DISMISS, wroteHere } from "../../desktop/src/shared/chatUnseen";
export { greeting, questionParts, questionTail, streamWords } from "../../desktop/src/shared/chatQuestions";
export { hostNames, hostOf, projectHosts, prUrl, repoText } from "../../desktop/src/shared/gitHost";
export { onlyHello, showBlock, SIMPLE_DESCRIPTION } from "../../desktop/src/shared/simpleBot";
export { agentsLine, nothingPending, questionsWait, readWaiting, requestsForMe, upcoming, waitingKey, workList, yoursToMerge } from "../../desktop/src/shared/simplePanel";
export type {
  AgentKeyInfo,
  AiChipModel,
  AiPreset,
  AppAnalytics,
  ChatChip,
  ModelChip,
  AppBuild,
  AppErrorReport,
  Automation,
  AutomationWatch,
  KnownWatchEvery,
  KnownWatchKind,
  ApprovalDecision,
  AttachmentGetOutput,
  AttachmentMime,
  AttachmentRef,
  ArtifactFormat,
  ArtifactPublished,
  ArtifactSummary,
  ArtifactVersion,
  ChatFile,
  AvatarCrop,
  ChatReplyTo,
  ChatSection,
  ChatDelta,
  ChatFindHas,
  ChatFindHit,
  WorkspaceFindOutput,
  ChatFindInput,
  ChatHistoryOutput,
  HostApp,
  HostAppReposOutput,
  ChatMention,
  ChatMentionEventData,
  ChatMentionInput,
  ChatMentionOrigin,
  ChatMentionableBot,
  ChatMentionablePerson,
  ChatMentionsOutput,
  ChatMessagePin,
  ChatMessagePinsEventData,
  ChatActivityEventData,
  ChatWaitNotice,
  ChatMessage,
  ChatMessageEventData,
  McpServer,
  MemoryChange,
  CommandApprovalItem,
  SecretRequestItem,
  SignInField,
  FleetStatus,
  HubRole,
  HubEvent,
  InboxItem,
  HubRestartOutput,
  HubUpdateData,
  HumanRequest,
  ModelStop,
  ProjectChatState,
  ProjectRef,
  ProjectStatusRow,
  ProjectSummary,
  PersonRef,
  ToolInput,
  ToolName,
  ToolOutput,
  ToolPreview,
  UpdateRun,
  AgentRow,
  Task,
  TaskFile,
  ThreadRef,
  WorkStep,
  AgentMessage,
  AgentMessageOutcome,
  AgentMessageRecipient,
  AgentMessagesOutput,
  MachineRolesEntry,
  MachinePhone,
  PhoneAct,
  PhoneHolder,
  OrderCard,
  PrRow,
  PrGetOutput,
  PrMergeOutput,
  PrCouncil,
  PrCouncilChoice,
  PrCouncilFinding,
  PrCouncilLane,
  ReviewAmendInput,
  ReviewAssignment,
  ReviewSlot,
  ReviewChoice,
  ReviewChooseOutput,
  AntigravityStatusOutput,
  ProjectSettings,
  Merger,
  MergeMode,
  MergeShared,
  RiskRules,
  UpToDateRule,
  ComputerImage,
  WorktreeSetup,
  TodoItem,
  ApprovalMode,
  ProjectApprovalsOutput as ApprovalsOutput,
  ProjectPurchasesOutput as PurchasesOutput,
  OnePasswordCardsOutput,
  SkillOrigin,
  SkillSummary,
  Activity,
  CloneProgressData,
  LiveFrame,
  BrowserFrame,
  ScreenThumb,
  BrowserInput,
  BrowserSession,
  BrowserSessionEventData,
  KnownVaultKind,
  VaultAuditEntry as WireVaultAuditEntry,
  VaultImportCandidate as WireVaultImportCandidate,
  VaultImportCard as WireVaultImportCard,
  VaultItemSummary as WireVaultItemSummary,
  VaultStatusOutput,
  PushChats,
  PushNotify,
} from "../../desktop/src/shared/contracts";
export {
  ACCOUNTS_ACCEPT_PATH,
  ACCOUNTS_APP_ACCOUNT_DELETE_PATH,
  ACCOUNTS_APP_ACCOUNT_PATH,
  ACCOUNTS_APP_REDIRECT,
  ACCOUNTS_DEMO_SIGN_IN_PATH,
  ACCOUNTS_HANDOFF_PATH,
  ACCOUNTS_SIGN_IN_PATH,
  ACCOUNTS_SIGN_OUT_PATH,
  ACCOUNTS_TEAM_INFO_PATH,
  ACCOUNTS_TEAM_PATH,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_PART_BYTES,
  type AccountsInvitation,
  type AccountsDemoSignInInput,
  type AccountsHandoffInput,
  type AccountsSignInInput,
  type AccountsTeam,
  botLookOf,
} from "../../desktop/src/shared/contracts";
export { cloudDomain, madeTeam, invitationLine, invitationTitle, readAccepted, readHandoff, readSignIn, teamOrigin, type SignedIn } from "../../desktop/src/shared/accounts";
export { appPhoneLink, isPhoneLink, parsePhoneLink, phoneLink } from "../../desktop/src/shared/phoneLink";
export { ago, orderedWorkspaces, preselected, readTeamInfo, workspaceFacts, type TeamInfo } from "../../desktop/src/shared/workspaces";
export type { CallOutcome, HubError, HubState } from "../../desktop/src/shared/hub";
export { allowedEvent } from "../../desktop/src/shared/analytics";
export { AppMetrics } from "../../desktop/src/shared/appMetrics";
export { REPORTS_PER_HOUR } from "../../desktop/src/shared/errorReport";
export { analyticsKey, liveGrant, type MetricsAction } from "../../desktop/src/shared/metricsGrant";
export { SHARE_USAGE } from "../../desktop/src/shared/shareUsage";
export { ASK_OWNER, BOT_ADMIN_ONLY, botLocked, NOT_IN_WORKSPACE, notInWords, KEY_REFUSED, refusedWords, serves, WORKSPACE_DELETED } from "../../desktop/src/shared/hub";
export { FLEETD_COMPUTERS, machineLabel, noneOwn, RUNNER_ID } from "../../desktop/src/shared/providers";
export { signInWait, WHY_COMPUTER, type SignInWait } from "../../desktop/src/shared/signInWait";
export { CONNECT_NOTE, PICK_NOTE, SERVICE_ACCOUNTS, loginPicker, type PickedSignIn, type SignInPicker } from "../../desktop/src/shared/signInPicker";
export { artifactTarget, botNamed } from "../../desktop/src/shared/artifactTarget";
export { settingsPath } from "../../desktop/src/shared/settingsPages";
export { countOf as toolOptionsCount, listed } from "../../desktop/src/renderer/screens/settings/tool-options/model";
export { CODE_SHAPE, hubOrigin, normalizeCode, type PairFailure } from "../../desktop/src/shared/pairing";
export { initials, tintIndex } from "../../desktop/src/shared/avatar";
export { ARTIFACT_LINK, ARTIFACT_SAVE, dataUrl, linkOf as linkIn, PAGE_FILE_MAX, PAGE_FILE_TOO_BIG, PAGE_FILE_UNREADABLE, saveOf } from "../../desktop/src/shared/artifactLink";
export { glyphOf, kindOf, mimeOfFile, pageFileName, TAKES, type FileGlyph } from "../../desktop/src/shared/files";
export { FIRST_PIECE_BYTES, PREVIEW_SIDE, UP_LAST_PIECE_BYTES, readFile, readPreview, sendFile, type Read, type TransferCall, type Wait } from "../../desktop/src/shared/transfer";
export { advanceRig, BODY, BOT_BODIES, REACH, BOT_COLORS, BOT_PAINT, BOT_SHAPES, botColorLabel, botShapeLabel, botStateOf, colorOf, shapeOf, CROP, DIMMED, drawnAt, frameOf, LARGE, listRest, moment, newRig, paintOf, random, setRigState, type BotColorName, type BotIn, type BotShapeName, type BotState, type Frame, type Rig } from "../../desktop/src/shared/bot";
export { baseScale, clampPan, clampZoom, cropOf, MAX_ZOOM, zoomAbout } from "../../desktop/src/shared/crop";
export * from "../../desktop/src/renderer/src/data/chat";
export { archivedWords, deletedWords, deleterOf, deleteWords, isArchived, type Deleter, NAME_MAX, nameProblem, PROJECT_TOOLS } from "../../desktop/src/renderer/screens/projects/model";
export { APP_HOSTS, cardOf, hostName } from "../../desktop/src/renderer/screens/gitHosts/model";
export { addSource, baseName, NO_FOLDERS, otherHost, tilde } from "../../desktop/src/renderer/screens/projects/source";
export { discovery, pickLabel, projectHome, refusedRepo, repoSearch, repoSuggestions, target, type Discovery, type Found, type RepoPick } from "../../desktop/src/renderer/screens/projects/discovery";
export {
  botAtFolder,
  botHolding,
  botName,
  busy as createBusy,
  createStep,
  failedWords,
  initialCreate,
  needsUpdate,
  failedLine,
  ownRepo,
  repoKey,
  repoLabel,
  typedRepo,
  type Call as CreateCall,
  type CopyChoice,
  type CreateMsg,
  type CreateState,
  type RepoDraft,
  type RepoJob,
} from "../../desktop/src/renderer/screens/projects/create";
export { connectionModel } from "../../desktop/src/shared/connections";
export { modelFrom, modelLabel, modelName, modelWords, ranName } from "../../desktop/src/shared/modelLabel";
export { googleConnected, type AgentProviderId } from "../../desktop/src/shared/agentProviders";
export { type Connect, type ConnectAsk, connectAsk, CONNECT_STEP, connectedLine, connectOf, CONNECTS, reaches } from "../../desktop/src/shared/contracts/connect";
export { NAMED, namedInput } from "../../desktop/src/renderer/screens/settings/namedServers";
export { TAILSCALE_MARK } from "../../desktop/src/renderer/screens/connections/logos";
export {
  isTailnetHost,
  type Tested,
} from "../../desktop/src/renderer/screens/connections/model";
export { canConnect as tailnetCanConnect, lineOf as tailnetLineOf, MACHINES_URL as TAILSCALE_MACHINES_URL, waiting as tailnetWaits, wordOf as tailnetWordOf } from "../../desktop/src/renderer/screens/settings/tailscaleModel";
export { FLOORS, logWhy, MODES as APPROVAL_MODES } from "../../desktop/src/renderer/screens/settings/approvalsModel";
export {
  CHECKIN_ABOUT,
  CHECKIN_TITLE,
  checkInInput,
  checkInLast,
  EVERY_OPTIONS,
  isCheckIn,
  isWatcher,
  kindLabel,
  offered,
  SENTENCE_MAX,
  sentenceProblem,
  watchersAbout,
  watcherInput,
  watchLine,
} from "../../desktop/src/renderer/screens/automations/watchModel";
export { linesOf, mergesOf, newBotHost, newBotMerges, NEW_BOT_MERGES_SWITCH, newBotMergesWhat, RULES_CHANGED, RULES_WORDS, rulesText, WHO_MERGES, whoMergesWords } from "../../desktop/src/renderer/screens/settings/whoMergesModel";
export { MERGE_MODE_WORDS, MERGE_MODES, mergeLimits, mergeModeOf, sharedText, upToDateText } from "../../desktop/src/renderer/screens/settings/mergeModeModel";
export { cardLabel, cardOptions, NO_CARD, PAYMENTS_HELP, purchaseLine, purchaseState, totalWords } from "../../desktop/src/renderer/screens/projects/payments";
export { addPage as addApprovedPage, FIRST_PAGE as APPROVED_FIRST_PAGE, fold as foldApproved, hasMore as moreApproved, PAGE as APPROVED_PAGE, SHOWN as APPROVED_SHOWN, showAllWord, timesWord, type LogRow as ApprovedRow, type Pages as ApprovedPages } from "../../desktop/src/renderer/screens/settings/approvedLog";
export { codeOnly, signInAsks, signInReady, signInSend, type SignInDraft } from "../../desktop/src/shared/signInForm";
export { moveSection, removeSection, renameSection, SECTION_NAME_MAX, SECTIONS_MAX } from "../../desktop/src/shared/sectionList";
export { ARTIFACT_CSP as DESKTOP_ARTIFACT_CSP } from "../../desktop/src/shared/artifactPage";
export { mergeLines } from "../../desktop/src/shared/mergeLines";
export { diffChunks, diffLines, type DiffChunk, type DiffLine, type Piece as DiffPiece } from "../../desktop/src/renderer/screens/settings/diff";
export { versionLabel, type UpdatesState } from "../../desktop/src/shared/updates";
export { askSheet, firstOf, googleAsk, person, textStart, type AskLine, type AskPiece, type AskSheet, type GoogleAsk } from "../../desktop/src/shared/googleAsk";
export { answerWords, blockedWords, confirmStep, readCall } from "../../desktop/src/shared/toolCall";
export { HIDDEN_WARNING, hasHidden, marked, pieces, shellWord, unquoted } from "../../desktop/src/shared/hidden";
export { botCardWords, botDetails, botLine, botStage, botStageWords, clonePercent, proposal, type BotStage, type Proposal } from "../../desktop/src/shared/proposal";
export { clockAt, updateStatus, type Row as UpdateRow, type Status } from "../../desktop/src/renderer/screens/updates/model";
export { loadRun, resetFlow, startUpdate, useAuto, useFlow, useReady, useRun, type Auto, type Flow, type FlowDeps } from "../../desktop/src/renderer/screens/updates/flow";
export { cellFrames, CELLS, GRAIN_BEATS, phaseOf, SHAPES, stillOf, type GlyphState } from "../../desktop/src/shared/glyph";
export { doingWords, leadLaneId, sentenceCase, workedFor, workedToward, type TurnSpan } from "../../desktop/src/shared/turnWords";
export { blockOf, lineWords, requestWhat, rowLine as rowSay, TO_MERGE, waitsOnYou, type Block, type RowLine, type Waiting } from "../../desktop/src/shared/rowLine";
export { changeStat, changeTotals, computerWord, endedWord, fileParts, ranFor, reviewModel, runModel, withLevel } from "../../desktop/src/shared/finished";
export {
  blockedStatus,
  askedAt,
  ColdTurns,
  heldWords,
  idleWait,
  leadRun,
  leadStart,
  type LeadStart,
  leadWaitingFor,
  replied,
  SLOW_MS,
  START_STALE_MS,
  endedAt,
  waitEndedAtOf,
  followUpUntil,
  FOLLOW_UP_MS,
  startOf,
  STIR_MS,
  waitingFor,
  atWork,
  turnClock,
  workingLine,
  chatWake,
  lineKey,
  wakeOf,
  messagePlaceholder,
  needsModel,
  wakePose,
  WAITS_FOR_COMPUTER,
  wakeShown,
  wakeWords,
  type Wake,
  type WakeIn,
} from "../../desktop/src/shared/wake";
export { restartNote, tryAgainNote, tryAgainNow } from "../../desktop/src/shared/tryAgain";
export {
  activeTransientStatus,
  isChatVisible,
  isPendingRequest,
  keptStop,
  latestLeadAt,
  noticeStatusOf,
  pickTransientStatus,
  endsStop,
  stoppedOf,
  TRANSIENT_STATUS_MS,
  transientStatusExpiryMs,
  type TransientStatus,
} from "../../desktop/src/shared/chatActivity";
export { useSteady } from "../../desktop/src/shared/steady";
export { MIN_SHOWN_MS, ownTurn, SHOW_AFTER_MS, useOwnTurn, useWakeHold } from "../../desktop/src/shared/wakeHold";
export { noPageYet } from "../../desktop/src/shared/noPage";
export { startWait } from "../../desktop/src/shared/startWait";
export { activityLabel, mergeSteps, plainStep, stepLabel, type StepLabel } from "../../desktop/src/shared/steps";
export { resumeNote } from "../../desktop/src/shared/usageResume";
export {
  adminNames,
  adminWho,
  askLine,
  hostsFor,
  idleFor,
  idleWords,
  KINDS as SCREEN_KINDS,
  openWord,
  pickHost,
  pickModel,
  simModels,
  slotLine,
  whyOff,
  type OffReason,
  type ScreenKind,
} from "../../desktop/src/renderer/screens/sessions/pickScreen";
export { appearanceWord, CONTROL_WORD, latLon, otherAppearance, PLACES, POSTURE, railOf, shotName, stripOf, TEXT_SIZES, textSizeWord, type StripControl } from "../../desktop/src/renderer/screens/sessions/strip";
export { bodyOf, flatOf, poseOf, type Body, type Pose } from "../../desktop/src/renderer/screens/sessions/deviceModel";
export { FrameCounts, GRAPH_H, GRAPH_W, graphOf, groupsOf, HISTORY, verdictOf, type Group, type GraphSecond, type PerfNow, type Row, type Verdict, type ViewerSecond } from "../../desktop/src/renderer/screens/sessions/perfModel";
export { moveOf, turnBetween } from "../../desktop/src/renderer/screens/sessions/turn";
export { before, change, count, hours, idle, money, ticks, wait } from "../../desktop/src/shared/usage";
export { checksWord, findingsWord, reviewerWords, reviewsShort, reviewsWord, stat, stateLine, verdictWord } from "../../desktop/src/renderer/screens/prs/words";
export {
  choiceWords,
  councilOf,
  councilState,
  councilTone,
  groupsOf as councilGroups,
  isMerged,
  laneName,
  laneWords,
  NEEDS_YOU,
  placeOf,
  primaryChoice,
  PROVEN_BY_TEST,
  type Group as CouncilGroup,
} from "../../desktop/src/renderer/screens/prs/councilWords";
