// Mounted once by the shell: New project, a modal over whatever is on screen (`#/projects/add` opens it and gives the
// address back to the screen behind, which stays mounted as it was), the palette's "New project…" and its machines,
// and a folder or a GitHub link dropped anywhere on the window, a lead chat included (a link dragged out of a browser
// works too). Files dropped on a chat are its composer's (see dropOwner); any other file is ignored, never turned into
// an Add project.

import { hostOf, pathOf } from "../../../shared/gitHost";
import { useEffect, useMemo, useState } from "react";
import { Arriving, Text } from "../../ui";
import { useCommands, useSource, type Command, type Source } from "../palette";
import type { DataLayer } from "../../src/data/queries";
import { HubScope, useDataLayer, useHubs, useNoOwnMachine } from "../../src/data/react";
import { hubNow, selectMachines } from "../../src/data/selectors";
import { AddProjectScreen } from "./addScreen";
import { machineParts } from "./machineText";
import { githubRepo, linkUrl, otherHost, tilde } from "./source";
import { screenHash } from "../shell/navigation";
import { parseHash } from "../shell/routes";
import { localMachine, openAddProject, useAddState, useAddUi, type Note } from "./store";
import type { HubId } from "../../../shared/hubs";
import s from "./projects.module.css";

/** The palette's machines, read from the data layer's store while the palette is open. The hub's runner for hosted
 * sandboxes is none: its provider's row is in Settings, as Machines lists it (admin/MachineList.tsx). */
const machinesSource = (layer: DataLayer): Source => ({
  id: "projects.machines",
  items: (): ReadonlyArray<Command> => {
    const d = layer.store.getState();
    const now = hubNow(d, Date.now());
    return (selectMachines(d) ?? []).filter(({ machine: m }) => m.runner !== true).map(({ machine: m, live }) => ({
      id: `machine:${m.machineId}`,
      title: m.name,
      detail: machineParts(m, live, now).map((p) => p.text).join(" · ") || m.status,
      group: "machines",
      run: () => {
        window.location.hash = `#/settings/hub/machines/${m.machineId}`;
      },
    }));
  },
  subscribe: (onChange) => layer.store.subscribe((next, prev) => {
    if (next.machines !== prev.machines || next.live.machines !== prev.live.machines) onChange();
  }),
});

/** What a drop means for Add project, or null when it is nothing it can use. `ours`: the team has no machine of its own. */
const fromDrop = async (data: DataTransfer, ours: boolean): Promise<{ text: string; note?: Note } | null> => {
  const file = data.files[0];
  if (file) {
    const info = await window.fleetd.projects.readDrop(file);
    // An image, a document: not a project, so nothing happens.
    if (info.kind === "other") return null;
    if (info.kind === "link") return { text: info.repo, note: { text: `From ${file.name}.`, problem: false } };
    const local = localMachine();
    if (local) {
      const note = info.git
        ? `A folder on this computer, which is ${local.name}.`
        : `${tilde(info.path)} isn't a git checkout yet: run git init there first, or pick its repo's folder.`;
      return { text: info.path, note: { text: note, problem: !info.git } };
    }
    if (info.repo !== undefined) {
      return { text: info.repo, note: { text: `${ours ? "" : "This computer isn't one of your machines, so "}fleetd clones ${pathOf(info.repo)} from ${hostOf(info.repo).name}${ours ? "" : " instead"}.`, problem: false } };
    }
    return {
      text: "",
      note: {
        text: ours ? `fleetd couldn’t find a remote it can clone in ${tilde(info.path)}. Paste the repo’s URL.` : `${tilde(info.path)} is on this computer, which isn't one of your machines, and fleetd couldn’t find a remote it can clone. Paste the repo’s URL, or add this computer with fleetd machine add --local.`,
        problem: true,
      },
    };
  }
  const text = data.getData("text/uri-list").split("\n").find((l) => l.trim() !== "" && !l.startsWith("#")) ?? data.getData("text/plain");
  const t = text.trim();
  if (t === "") return null;
  const link = linkUrl(t) ?? (githubRepo(t) !== null ? t : null);
  if (link !== null) return { text: link };
  const other = otherHost(t, ours);
  return other === null ? null : { text: t, note: { text: other, problem: true } };
};

export type DropOwner = "taken" | "field" | "projects";

/**
 * Who handles a drop. A lead chat's composer listens on the document, before this window listener, and attaches
 * the files dropped on the chat (that drop arrives here already defaultPrevented: "taken"). It passes folders and
 * links on, so a folder or a GitHub link opens Add project anywhere, chat included. A text field takes dropped
 * text (never files: one would open in the window).
 */
export const dropOwner = (drop: { readonly taken: boolean; readonly inField: boolean; readonly hasFiles: boolean }): DropOwner =>
  drop.taken ? "taken" : drop.inField && !drop.hasFiles ? "field" : "projects";

const ownerOf = (e: DragEvent): DropOwner => {
  const el = e.target instanceof Element ? e.target : null;
  return dropOwner({
    taken: e.defaultPrevented,
    inField: el instanceof HTMLElement && (el.isContentEditable || el.closest("input, textarea, [contenteditable='true']") !== null),
    hasFiles: e.dataTransfer?.types.includes("Files") === true,
  });
};

/** Media and documents are never a project; a folder (no MIME type), a link file or a link may be. */
const NOT_A_PROJECT = /^(?:image|video|audio)\/|^application\/pdf$/u;

/**
 * Whether a drag may be something Add project takes, from what a drag tells before the drop: the item kinds and
 * their MIME types. Only a drag of nothing but media and documents is ruled out, so the overlay doesn't promise an
 * Add project for an image.
 */
export const mayBeProject = (types: ReadonlyArray<string>, files: ReadonlyArray<{ readonly kind: string; readonly type: string }>): boolean => {
  if (types.includes("text/uri-list") || (types.includes("text/plain") && !types.includes("Files"))) return true;
  if (!types.includes("Files")) return false;
  const items = files.filter((i) => i.kind === "file");
  return items.length === 0 || items.some((i) => !NOT_A_PROJECT.test(i.type));
};

const accepts = (data: DataTransfer | null): boolean =>
  data !== null && mayBeProject([...data.types], [...data.items].map((i) => ({ kind: i.kind, type: i.type })));

/**
 * `#/projects/add` (the sidebar's +, links, the QA harness) opens the modal and puts the address back to the screen
 * behind it, so Back never reopens it. One naming a hub adds to that hub, over the screen it opened from.
 */
const useAddRoute = (): void => {
  useEffect(() => {
    const take = () => {
      const r = parseHash(window.location.hash);
      if (r.id !== "projects.add") return;
      openAddProject(undefined, r.at);
      window.location.replace(screenHash() || "#/");
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
};

/**
 * The New bot dialog, mounted by the shell outside the hub-keyed frame, in the scope of the hub it adds to: the one
 * picked in Adds to (or named by its link, or a bot is being made on), else `on`, the hub on view. A switch of Adds to
 * keeps the dialog, its backdrop and its fields mounted (no flash, no lost focus), and the screen under it stays as
 * it was; only what it reads moves to the other hub. Mounted while closed too, so the flow follows that hub's events.
 */
export function NewBot({ on }: { on: HubId }) {
  const hubs = useHubs();
  const { open, hub: picked } = useAddState();
  const hub = hubs.find((h) => h.id === picked) ?? hubs.find((h) => h.id === on) ?? hubs[0];
  if (hub === undefined) return null;
  return (
    <HubScope hub={hub}>
      <Flow />
      {open ? (
        <Arriving fallback={null}>
          <AddProjectScreen />
        </Arriving>
      ) : null}
    </HubScope>
  );
}

/** Feeds the flow from the scope's hub (store.ts connect). */
function Flow() {
  useAddUi();
  return null;
}

export function ProjectsHost() {
  const [over, setOver] = useState(false);
  const ours = useNoOwnMachine();
  useAddRoute();

  const commands = useMemo<ReadonlyArray<Command>>(
    () => [
      {
        // Overrides the palette's default with one that keeps a running add and returns where it came from.
        id: "go:projects.add",
        title: "New bot…",
        detail: ours ? "Start a chat with its own lead, with a repo or without" : "Start a chat with its own lead: in a new folder, a git repo copied onto a machine, or a folder already on one",
        group: "actions",
        keywords: ["add bot", "new", "clone", "repo", "github", "folder"],
        run: () => openAddProject(),
      },
    ],
    [ours],
  );
  useCommands(commands, [ours]);
  const layer = useDataLayer();
  useSource(useMemo(() => machinesSource(layer), [layer]));

  useEffect(() => {
    // Counts nested enter/leave pairs so moving over child elements doesn't flicker the overlay.
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (ownerOf(e) !== "projects" || !accepts(e.dataTransfer)) return;
      depth += 1;
      setOver(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setOver(false);
    };
    const overHandler = (e: DragEvent) => {
      if (ownerOf(e) !== "projects") return;
      // A file Add project won't take must still never open in the window.
      if (!accepts(e.dataTransfer)) {
        if (e.dataTransfer?.types.includes("Files") === true) e.preventDefault();
        return;
      }
      // Without this the drop navigates the window to the file or link.
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const drop = (e: DragEvent) => {
      depth = 0;
      setOver(false);
      if (ownerOf(e) !== "projects") return;
      const data = e.dataTransfer;
      e.preventDefault();
      if (data === null) return;
      // A folder or a GitHub link opens Add project; anything else (an image beside the composer) is ignored.
      void fromDrop(data, ours).then((prefill) => {
        if (prefill === null) return;
        openAddProject(prefill);
      });
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", overHandler);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", overHandler);
      window.removeEventListener("drop", drop);
    };
  }, [ours]);

  return (
    <>
      {over ? (
        <div className={s.dropOverlay} aria-hidden>
          <Text size="lg" strong>
            Drop a folder or a repo link to add it as a bot
          </Text>
        </div>
      ) : null}
    </>
  );
}
