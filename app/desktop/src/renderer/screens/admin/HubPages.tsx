// Settings' Workspace group (#/settings/hub/<page>, D211): the workspace's owners' and admins' pages, in the Settings
// window and shown to nobody else; the workspace refuses anyone else's change too. One page per thing it connects or
// keeps. People (roles, Invite someone and the invites open, then on a fleetd cloud workspace who may join and how they
// sign in, Signin.tsx). Connections: the workspace's GitHub App (github/AdminGithub.tsx), then the apps and servers its
// agents use (connections/ConnectionsSheet.tsx, the sheet the app's sidebar opens, in the page's column). Machines (the
// machines, Add machine at the title's end or in the empty list, each machine's page with Repair while it isn't well,
// what is wrong with it, its role, its screens, its max agents and Remove; then updates, Updates.tsx: where the
// workspace and each machine stand, Update now and Update automatically; Share links; on a fleetd cloud workspace that
// can, Browser address; on a self-hosted one an owner can move, Move to the cloud at its foot). Usage & billing: Usage,
// and on a fleetd cloud workspace with fleetd's computers Billing beside it under tabs, Delete workspace at the foot of
// the last. Audit log. Every bot: the instructions and skills every bot gets, and the workspace-wide built-in prompts
// from its foot. Setup is no page: its address opens the setup guide (setup/reopen.ts), whose steps embed these pages'
// own controls. With several workspaces the group manages one at a time, named above every page, and switches between
// the ones this person administers: nothing here acts on a workspace the page doesn't name.
import { useEffect, useState, type ReactNode } from "react";
import { Text, Truncate } from "../../ui";
import type { HubView } from "../../src/data/hubs";
import { HubScope, useHub, useHubs, useSeveralHubs } from "../../src/data/react";
import { HUB_COLOR } from "../shell/hubColor";
import { AddMachine, type View } from "../addMachine";
import { ProvidersGroup, WhatRunsWhere } from "../settings/Places";
import { FleetCap } from "../settings/FleetCap";
import { BuiltInPrompts, HubInstructions } from "../settings/Instructions";
import { Part, UsageFrame } from "../settings/Frames";
import { PageHead, SettingsSection } from "../settings/parts";
import { revealNext, useReveal } from "../settings/search";
import { hostedReveal, RUNNER_ID } from "../../../shared/providers";
import { HUB_PAGES } from "../../../shared/settingsPages";
import { Prompts } from "../settings/Prompts";
import { replaceHash, type SettingsRoute } from "../settings/route";
import { HubSkills } from "../settings/Skills";
import { navigate } from "../shell/navigation";
import { parseHash, toHash, type HubTab } from "../shell/routes";
import { ConnectionsSheet } from "../connections/ConnectionsSheet";
import { AuditLog } from "./AuditLog";
import { ShareLinks } from "./ShareLinks";
import { Billing } from "./Billing";
import { useBillingShown } from "./billingQuery";
import { DeleteWorkspace } from "./DeleteTeam";
import { AddMachineButton, MachineList, useTeamMachines } from "./MachineList";
import { MachinePage } from "./MachinePage";
import { MoveToCloud } from "./MoveToCloud";
import { People } from "./People";
import { Usage } from "./Usage";
import { AdminGithub } from "../github/AdminGithub";
import { guideScreen } from "../setup/reopen";
import { setupGithubReturn } from "../start/kept";
import { ListenRow } from "./Listen";
import { Signin } from "./Signin";
import { BrowserAddress } from "./BrowserAddress";
import { Updates } from "./Updates";
import { useAdministers, useHubRole, type HubRoleView } from "./role";
import s from "../settings/settings.module.css";
import a from "./admin.module.css";

/** A hub's colour as a small mark before its name; none without a colour. */
export const HubMark = ({ hub }: { hub: HubView }) =>
  hub.color === undefined ? null : <span className={a.hubMark} style={{ background: HUB_COLOR[hub.color] }} aria-hidden />;

/**
 * A hub to manage: listed when this person administers it there (and the one managed now, whatever its answer); on
 * Billing, only a hub that has it, so no choice leads to a page that isn't there.
 */
function HubChoice({ hub, tab, current, onPick }: { hub: HubView; tab: HubTab; current: boolean; onPick: () => void }) {
  const administers = useAdministers();
  const billing = useBillingShown(tab === "hub.billing" && !current);
  if (!current && (!administers || (tab === "hub.billing" && !billing))) return null;
  return (
    <button type="button" className={a.hubChoice} aria-current={current ? "page" : undefined} data-admin-hub={hub.id} onClick={onPick}>
      <HubMark hub={hub} />
      <Truncate size="xs" tone="inherit" strong={current} expand="none">
        {hub.label}
      </Truncate>
    </button>
  );
}

/** The Hub page the route names, for an owner or admin; anyone else who follows a link here is told why not. */
export function HubPage({ tab, route }: { tab: HubTab; route: SettingsRoute }) {
  const role = useHubRole();
  // A fresh snapshot (a machine that just joined brings one) drops hub_info's answer until it is read again: the page
  // stays as the last answer had it meanwhile, so what is open on it (a machine's line, waiting) isn't lost.
  const [settled, setSettled] = useState<HubRoleView>();
  if (!role.pending && (settled?.administers !== role.administers || settled.me !== role.me || settled.offline !== role.offline)) setSettled(role);
  const view = role.pending && settled !== undefined ? settled : role;
  return (
    <>
      <Managing tab={tab} />
      {page(tab, route, view)}
    </>
  );
}

/**
 * With several hubs, the one every page here acts on, by its name and colour, above the page, and the others this
 * person administers beside it to switch to, keeping the page.
 */
function Managing({ tab }: { tab: HubTab }) {
  const several = useSeveralHubs();
  const hub = useHub();
  const hubs = useHubs();
  if (!several) return null;
  return (
    <div className={a.managing}>
      <div className={a.managingLine} role="note" aria-label={`Managing ${hub.label}`} data-managing={hub.id}>
        <Text size="sm" tone="quiet" className={a.managingLabel}>
          Managing
        </Text>
        <div className={a.hubChoices} role="group" aria-label="Workspace to manage">
          {hubs.map((h) => (
            <HubScope key={h.id} hub={h}>
              <HubChoice hub={h} tab={tab} current={h.id === hub.id} onPick={() => navigate({ id: "settings", tab, at: h.id })} />
            </HubScope>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * `#/settings/hub/machines/hosted`: the hosted sandboxes are a provider's, so the link lands on Machines at the
 * provider's row (its state and limit) and the address becomes Machines', never a machine page with controls that do
 * nothing for them.
 */
function ToProviders() {
  useEffect(() => {
    revealNext(hostedReveal());
    const here = parseHash(window.location.hash);
    if (here.id !== "settings") return;
    // Its hub (`at`) stays.
    const { machine: _hosted, ...machines } = here;
    replaceHash(toHash(machines));
  }, []);
  return <Machines />;
}

/**
 * `#/settings/hub/setup`, Setup's address once (a link, a bookmark): the setup guide, in its place. GitHub's trip that
 * came back to it (the cloud sent the web app's install back there) opens GitHub's page instead, which says how it ended.
 */
function ToGuide() {
  const { id, cloud } = useHub();
  useEffect(() => {
    if (setupGithubReturn() !== null) {
      const here = parseHash(window.location.hash);
      if (here.id === "settings") replaceHash(toHash({ ...here, tab: "hub.github" }));
      return;
    }
    navigate(guideScreen({ id, cloud }), { replace: true });
  }, [id, cloud]);
  return null;
}

function page(tab: HubTab, route: SettingsRoute, { administers, me, pending, offline }: HubRoleView): ReactNode {
  if (!administers) {
    // A member who follows a link here sees why, and nothing else; with no hub, there is no one to ask yet.
    const [screen, text] = offline
      ? ["settings.hub.offline", "Connect to a workspace to see and change this."]
      : pending
        ? ["settings.hub.loading", "Loading…"]
        : ["settings.hub.denied", "This page is for the workspace's owners and admins. Ask one of them for what you need."];
    return (
      <div className={s.scroll} data-screen={screen}>
        <div className={s.column}>
          <PageHead title="Workspace" />
          <Text tone="quiet">{text}</Text>
        </div>
      </div>
    );
  }
  switch (tab) {
    // Sign-in is a part of People; Updates, Share links and Browser address of Machines; Tools & skills and Instructions
    // of Every bot; Hub accounts (Setup's once) of Connections, the GitHub App's page once (settings/route.ts).
    case "hub.people":
    case "hub.signin":
      return (
        <People me={me}>
          <Signin />
        </People>
      );
    case "hub.usage":
    case "hub.billing":
      return <UsageAndBilling tab={tab} />;
    case "hub.audit":
      return <AuditLog />;
    case "hub.machines":
      return route.machine === undefined ? <Machines /> : route.machine === RUNNER_ID ? <ToProviders /> : <MachinePage machineId={route.machine} />;
    case "hub.updates":
    case "hub.share":
    case "hub.browser":
      return <Machines />;
    case "hub.agents":
    case "hub.tools":
    case "hub.instructions":
      return <EveryBot />;
    case "hub.prompts":
      return <Prompts where="hub" route={{ tab: "hub.prompts", prompt: route.prompt, for: null }} />;
    case "hub.github":
    case "hub.accounts":
      return <Connections />;
    case "hub.setup":
      return <ToGuide />;
    // The vault key is Vault's (settings/route.ts): Settings opens that page for it, never this one.
    case "hub.vault":
      return null;
  }
}

/**
 * One page, in the order a person comes to it (D550): the workspace's machines and how each is (a row each, its state a
 * dot, opening its own page with everything about it; Add machine at the title's end adds one, its steps opening above
 * the list, and with none yet the empty list holds the button instead); the fleet cap over them all; the providers the
 * workspace connects with its own keys, one list, each with what it can run (Tailscale is Connections'); what runs
 * where, a row per kind of work with the same choice; then updates, the one status of them and the Update automatically
 * switch; Share links; Browser address, where the workspace can send it elsewhere; and Move to the cloud at the foot.
 * Updates, Share links and Browser address were pages of their own once: a link to one lands on its part.
 */
function Machines() {
  const [open, setOpen] = useState<{ view: View; at: number }>();
  const add = () => setOpen({ view: { kind: "choose" }, at: Date.now() });
  // With none yet, the empty list holds the one Add machine.
  const none = useTeamMachines()?.length === 0;
  // A search for "add machine" lands on the button.
  const addRef = useReveal<HTMLSpanElement>("hub.add-machine");
  return (
    <div className={s.scroll} data-screen="settings.hub.machines">
      <div className={s.column}>
        <PageHead
          title={HUB_PAGES.machines}
          aside={
            none ? undefined : (
              <span ref={addRef}>
                {/* Off while its steps are open under it, titled Add machine too. */}
                <AddMachineButton disabled={open !== undefined} onClick={add} />
              </span>
            )
          }
        />
        <AddMachine open={open} closed={open === undefined} onClose={() => setOpen(undefined)} />
        <MachineList onAdd={add} />
        <FleetCap />
        <ListenRow />
        <ProvidersGroup />
        <WhatRunsWhere />
        <Updates />
        <Part reveal="hub.share" screen="settings.hub.share">
          <ShareLinks />
        </Part>
        <BrowserAddress />
        <MoveToCloud />
      </div>
    </div>
  );
}

/**
 * Usage & billing: Usage, and on a fleetd cloud workspace that has it Billing beside it under tabs (Frames.tsx), each at
 * its own address (#/settings/hub/usage, #/settings/hub/billing). Delete workspace, an owner's, is at the foot of the
 * last: Billing's, else Usage's.
 */
function UsageAndBilling({ tab }: { tab: "hub.usage" | "hub.billing" }) {
  const billing = useBillingShown();
  const on = billing && tab === "hub.billing" ? "hub.billing" : "hub.usage";
  return (
    <UsageFrame tab={on} billing={billing}>
      {on === "hub.billing" ? <Billing foot={<DeleteWorkspace />} /> : <Usage foot={billing ? null : <DeleteWorkspace />} />}
    </UsageFrame>
  );
}

/**
 * Connections: everything the workspace connects, one page: its GitHub App, then the apps and servers its agents use
 * (the sheet the app's sidebar opens, here in the page's column).
 */
function Connections() {
  return (
    <div className={s.scroll} data-screen="settings.hub.github">
      <div className={s.column}>
        <PageHead title={HUB_PAGES.connections} />
        <AdminGithub title="GitHub" />
        <ConnectionsSheet inline onClose={() => undefined} />
      </div>
    </div>
  );
}

/**
 * Every bot: what every bot gets before its own: the instructions, then the skills, and the workspace-wide built-in
 * prompts at the foot. Bot defaults' Agents and Instructions tabs once: a link to one lands on its part.
 */
function EveryBot() {
  return (
    <div className={s.scroll} data-screen="settings.hub.agents">
      <div className={s.column}>
        <PageHead title={HUB_PAGES.everyBot} />
        <Part reveal="hub.instructions" screen="settings.hub.instructions">
          <SettingsSection title="Instructions" hint="What every agent of every bot is told, the lead too, before a bot's own." bare>
            <HubInstructions />
          </SettingsSection>
        </Part>
        <Part reveal="hub.tools" screen="settings.hub.tools">
          <HubSkills />
        </Part>
        <BuiltInPrompts project={null} />
      </div>
    </div>
  );
}
