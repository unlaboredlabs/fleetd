// What every screen of a paired hub reads: its session, the state it shows, the pairing, and the way out.
import type { CompositeScreenProps, NavigatorScreenParams } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { createContext, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import type { AccountPreview } from "./accountDelete";
import type { BillingFailure, Got } from "./billing";
import type { KeptHub, SavedAccount } from "./cloud/account";
import type { AgentProviderId, CommandApprovalItem, CouncilGroup, PairFailure, SkillOrigin } from "./desktop";
import type { WorkspaceUsageCounts } from "../../desktop/src/shared/contracts";
import type { OnSignedIn } from "./screens/Cloud";
import type { AgentMessage } from "./screens/dms/model";
import type { AgentLine } from "./screens/manage/model";
import type { VaultItemSummary, VaultKind } from "./screens/vault/types";
import type { Filter } from "./lists";
import type { Session } from "./session";
import type { Key, State } from "./store";

export interface HubContextValue {
  readonly session: Session;
  readonly state: State;
  /** The hub shown. */
  readonly paired: KeptHub;
  /** Asks first, then signs this phone out on the hub and forgets it. */
  readonly disconnect: () => void;
  /**
   * Forgets the hub shown with no sign-out: a team deleted, whose key opens nothing now. `why` is the first screen's line
   * when no hub is left. Once the hub has left (its deletion's close came first), it does nothing.
   */
  readonly forget: (why?: string) => void;
  /** Every hub this phone keeps a key for, the one shown among them. */
  readonly hubs: readonly KeptHub[];
  /** Who is signed in to fleetd cloud, or null. */
  readonly account: SavedAccount | null;
  /** Shows another hub this phone keeps, whose notifications then come here in this one's place. */
  readonly switchTo: (hub: KeptHub) => void;
  /** Keeps a sign-in's teams beside the hubs kept, and shows the first. */
  readonly signedIn: OnSignedIn;
  /** Asks first, then drops this phone's key on every team of the account and ends its session. */
  readonly signOutCloud: () => Promise<void>;
  /** What deleting the fleetd account would take, read on one of its workspaces before asking. */
  readonly previewCloudAccount: () => Promise<Got<AccountPreview>>;
  /** Deletes the fleetd account for good (`email` its email typed again), then forgets its workspaces; else the cloud's refusal. */
  readonly deleteCloudAccount: (email: string) => Promise<BillingFailure | null>;
}

/** Stable pairing metadata and actions that never change with live hub state (chat deltas, events). */
export type HubMeta = Omit<HubContextValue, "state">;

export const HubMetaContext = createContext<HubMeta | null>(null);

export const useHubMeta = (): HubMeta => {
  const meta = useContext(HubMetaContext);
  const direct = useContext(HubContext);
  if (meta !== null) return meta;
  if (direct !== null) return direct;
  throw new Error("useHubMeta outside a paired hub");
};

export const HubContext = createContext<HubContextValue | null>(null);

export const useHub = (): HubContextValue => {
  const direct = useContext(HubContext);
  const meta = useContext(HubMetaContext);
  const store = useContext(HubStoreContext);
  const state = useSyncExternalStore(
    direct === null && store !== null ? store.subscribe : noSubscribe,
    () => (direct === null && store !== null ? store.getState() : undefined),
  );
  return useMemo(() => {
    if (direct !== null) return direct;
    if (meta === null || state === undefined) throw new Error("useHub outside a paired hub");
    return { ...meta, state };
  }, [direct, meta, state]);
};

/** The state as a view follows it: the session's, or the copy a covered screen holds (ui/Covered.tsx). */
export interface HubStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getState: () => State;
}

export const HubStoreContext = createContext<HubStore | null>(null);

const noSubscribe = () => () => undefined;

/** Shallow equality on plain record objects, for multi-field useHubSelect selectors. */
export const shallowEqual = <T extends Record<string, unknown>>(a: T, b: T): boolean => {
  if (Object.is(a, b)) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
};

/**
 * One value from the state, for a view that shows a small part of it (a row's bot, one chat's slice): it draws again
 * only when that value changes (`equal` or Object.is), not with every change to the state as a useHub() reader does.
 * Undefined outside a paired hub.
 */
export const useHubSelect = <T>(select: (state: State) => T, equal?: (a: T, b: T) => boolean): T | undefined => {
  const store = useContext(HubStoreContext);
  const cache = useRef<{ has: boolean; value: T | undefined }>({ has: false, value: undefined });
  const getSnapshot = (): T | undefined => {
    if (store === null) return undefined;
    const next = select(store.getState());
    if (
      cache.current.has &&
      (Object.is(cache.current.value, next) ||
        (equal !== undefined && cache.current.value !== undefined && next !== undefined && equal(cache.current.value, next)))
    ) {
      return cache.current.value;
    }
    cache.current = { has: true, value: next };
    return next;
  };
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, getSnapshot);
};

/**
 * The session alone, which never changes while paired: for a view that only calls the hub (a picture loading), so it
 * doesn't draw again with every change to the state (a streamed word).
 */
export const SessionContext = createContext<Session | null>(null);

export const useSession = (): Session => {
  const session = useContext(SessionContext);
  if (session === null) throw new Error("useSession outside a paired hub");
  return session;
};

export type RootParams = {
  /** Chats; Open Approvals (a Shortcuts action) opens it on Needs You. */
  Home: NavigatorScreenParams<ChatsParams> | undefined;
  /** The person's avatar on Chats opens it; the chats list's first run opens it at Billing or a provider's page. */
  Settings: NavigatorScreenParams<SettingsParams> | undefined;
  /**
   * `messageId`: a search hit; `requestId`: an approval, at its card. Either is scrolled to and lit for a moment.
   * `tap`: one notification tap from the next, so a second tap on the same one while the chat is open lands again (a
   * chat's own, with no message or approval, at its newest). `at`: opened again after the app was closed, scrolled
   * where it was (cache.ts OpenChat): `offset` points up from its newest end, its newest `rows` drawn from the first.
   */
  Chat: { key: Key; messageId?: string; requestId?: string; tap?: number; at?: { offset: number; rows: number } };
  /** What waits for you in a chat (inbox.ts), over it; then one question of it on its own page (screens/inbox). */
  Inbox: { key: Key };
  InboxQuestion: { key: Key; id: string };
  /** A project's or agent's live screen, full screen over its chat (screens/Screen.tsx). */
  Screen: { key: Key; sessionId: string };
  /** A chat's open screens, a sheet from its strip over the composer (screens/ScreenList.tsx). */
  ScreenList: { key: Key };
  /** The Mac's real iPhone that agents borrow, a sheet from a chat's Info (screens/Phone.tsx). */
  Phone: { key: Key };
  /** All that creating a proposed bot makes, a sheet from its card (screens/BotCard.tsx). */
  BotDetails: { key: Key; item: CommandApprovalItem };
} & ManageParams;
/** The chats list's own stack: `filter` picks one, each time `at` changes (a link opened again). */
export type ChatsParams = {
  Chats: { filter?: Filter; at?: number } | undefined;
};
/** A project's own screens (screens/manage): made from the Chats list's +, opened from a chat's header. */
type ManageParams = {
  NewProject: undefined;
  /** A screen of the person's own for a project: its kind and machine, then its live view (NewScreen.tsx). */
  NewScreen: { key: Key };
  /** A project's screen and what it opens, a stack of their own over its chat (manage/index.tsx ChatInfo). */
  ChatInfo: NavigatorScreenParams<ChatInfoParams>;
  /** Its icon: its bot, or a photo (IconPicker.tsx). */
  Icon: { key: Key };
  /** A photo as picked, moved and scaled in a circle to become the chat's picture; with no `key`, the person's own. */
  Photo: { key?: Key | undefined; uri: string; width: number; height: number; mime: "image/jpeg" | "image/png" | "image/webp" };
};
export type ChatInfoParams = {
  Info: { key: Key };
  Rename: { key: Key };
  /** Its watchers (Watching.tsx), and one to add or change. */
  Watching: { key: Key };
  Watcher: { key: Key; automationId?: string };
  /** How its risky actions are approved, and what ran without asking (Approvals.tsx). */
  Approvals: { key: Key };
  /** What it remembers, with who taught each line, and the lines held for an admin's OK (BotMemory.tsx). */
  Memory: { key: Key; page?: "Always on" | "Recent changes" | "Waiting for an admin"; topic?: string };
  /** Who merges its PRs, and its risk rules (WhoMerges.tsx). */
  WhoMerges: { key: Key };
  /** All that ran without asking, read in pages as it scrolls (ApprovedLog.tsx). */
  ApprovedLog: { key: Key };
  /** The card it pays with and what it bought (Payments.tsx). */
  Payments: { key: Key };
  /** Its skills (Skills.tsx), a skill's view, its editor, its history and one version's change. */
  Skills: { key: Key };
  Skill: { key: Key; origin: SkillOrigin; name: string };
  SkillEdit: { key: Key; name: string };
  SkillHistory: { key: Key; origin: SkillOrigin; name: string };
  SkillVersion: { key: Key; origin: SkillOrigin; name: string; version: number };
  /** The chat's artifacts (screens/artifacts), and one of them: its newest version, or `version`. */
  Artifacts: { key: Key };
  Artifact: { key: Key; name: string; version?: number | undefined };
  /** An artifact's versions, on Android (iOS picks them from the bar's menu); `shown`, the one open under it. */
  ArtifactVersions: { key: Key; name: string; shown?: number | undefined };
  /** Its agents' DMs to each other, newest first (screens/dms), and one of them with who got it when. */
  Dms: { key: Key };
  Dm: { key: Key; message: AgentMessage };
  /** Its setup commands and the image its agents' computers start from, each repo's (Computer.tsx), and a failed build's log. */
  Computer: { key: Key };
  ComputerLog: { log: string };
  /** A PR, from its card in the chat (screens/pr): its review as one verdict. `title` shows until pr_get answers. */
  Pr: { key: Key; repo: string; number: number; title?: string | undefined };
  ReviewNotes: { group: CouncilGroup };
  ApprovalDetails: { requestId: string };
  TurnSteps: { key: Key; since?: number | undefined };
  /** One of its agents (screens/agent): at work, or once it ended, the record the workspace kept of it. */
  AgentGroup: { key: Key; group: "Idle" | "Finished"; agents: readonly AgentLine[] };
  Agent: { key: Key; laneId: string; taskId?: string | undefined; title: string };
  AgentStep: { title: string; detail: string };
} & VaultParams;
/**
 * The Vault's screens (screens/vault), in Settings for the team's logins, cards and addresses, and in a project's
 * screen for its variables (`key`). `item` is the row's metadata, shown while the item is read again; never a value.
 */
export type VaultParams = {
  Vault: { key?: Key } | undefined;
  /** `notUsed`: on a bot's Vault, why that bot doesn't get this variable (another of its name wins), in words. */
  VaultItem: { itemId: string; item?: VaultItemSummary; key?: Key; notUsed?: string };
  /** A new item of `kind`, or `item` changed. */
  VaultEdit: { kind: VaultKind; item?: VaultItemSummary; key?: Key };
  /** Items picked from the person's 1Password, brought into the team vault. */
  VaultImport: undefined;
  /** A set-aside variable added to a project picked here. */
  VaultMove: { item: VaultItemSummary };
};
/** A ChatInfo screen's props: its own stack's, and the root stack's above it (Photo, back to the chats list). */
export type ChatInfoProps<T extends keyof ChatInfoParams> = CompositeScreenProps<NativeStackScreenProps<ChatInfoParams, T>, NativeStackScreenProps<RootParams>>;
/** Settings, a stack of its own from the avatar on Chats (App.tsx SettingsScreens), and what it pushes. */
export type SettingsParams = {
  Settings: undefined;
  Bots: undefined;
  Bot: { key: Key; title: string };
  ConnectModel: undefined;
  /** The person's devices on the workspace, from a new sign-in's notification, to sign one out (tapped.ts devicesStack). */
  Devices: undefined;
  /** The hub's Claude API key and its endpoint, for admins: the chats list's first run › Anthropic. */
  Claude: undefined;
  /** Google's sign-in on each machine, and the bots with a Gemini key: the first run › Google. */
  Google: undefined;
  /** The workspace's OpenAI key and its endpoint, for admins: the first run › OpenAI. */
  OpenAI: undefined;
  /** A fleetd cloud team's plan, credits, computer time and spend cap, for its owners and admins: the first run's fleetd's computers. */
  Billing: undefined;
  /** A fleetd cloud team's Agent connector: its address, the apps and keys connected (AgentConnector.tsx). */
  AgentConnector: undefined;
  /** One app or key connected: its bots, access, webhook and Disconnect. `name` titles it before the list is read. */
  ConnectorConnection: { id: string; name: string };
  /** The app's version, fleetd.sh's legal pages, and what the app is built from, each with its licence (Licences.tsx). */
  About: undefined;
  /** One package's licence text. */
  Licence: { name: string };
} & VaultParams;
/** A Settings screen's props: its own stack's, and the root stack's above it (New Project). */
export type SettingsProps<T extends keyof SettingsParams> = CompositeScreenProps<NativeStackScreenProps<SettingsParams, T>, NativeStackScreenProps<RootParams>>;
export type PairParams = {
  /** `grant`: Open on your phone's, scanned or from a link, which the welcome's Sign In takes once. */
  Welcome: { grant?: string | undefined } | undefined;
  /** Use Your Own Hub, from a first screen that offers fleetd cloud's Sign In too: the welcome with the pairing's two ways. */
  OwnHub: undefined;
  Scan: undefined;
  /** App Review's way in (D737): the demo address and its fixed code, instead of WorkOS's page. */
  ReviewSignIn: undefined;
  /** A scanned or opened pairing link's hub and code, which `auto` pairs with at once. */
  Pair: { hub?: string; code?: string; auto?: boolean } | undefined;
};
