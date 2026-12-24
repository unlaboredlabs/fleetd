// Deleting a bot: project_remove stops its claude processes and erases it. A bot's settings open it at their bottom, and
// the sidebar's right-click menu at its bottom, for an admin, one rule for every bot (D287): a short confirm naming the
// bot and what goes, a red Delete and Cancel, no name to type; everything fleetd keeps for it erased with its fleetd
// worktrees (`removeWorktrees`), and a tickbox, off by default, naming its folder that deletes the folder too
// (`removeFolder`). A bot on fleetd's computers has no tickbox: its folder always goes, and the confirm says so. Its
// pull requests stay either way, and its branches with its folder. The workspace answers at once and the bot leaves
// every list then; its machine stops its agents and takes it out after. The phone's sheet says the same words
// (projects/model.ts `deleteWords`).
//
// Delete is pressed only once the bot's worktrees were listed fresh, so the confirm names every one with uncommitted
// changes: a caller that read them (its settings) gives them in `deleting`; else the dialog reads them as it opens
// (the sidebar), and while its machine can't list them it says why and Delete stays off.
// A bot whose machine the hub no longer has (a fresh snapshot lacks it) has no files on any machine to keep or
// remove: its dialog only forgets it in fleetd, which the hub does without a node.

import { useEffect, useState } from "react";
import { Button, Checkbox, Dialog, Text, toast } from "../../ui";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { useEveryone } from "../admin/role";
import { unsavedWorktrees } from "../settings/projectModel";
import { isOwn } from "../settings/repoModel";
import { RUNNER_ID } from "../../../shared/providers";
import { HubText } from "./HubText";
import { deleteWords } from "./model";
import { tilde } from "./source";
import { openAddProject } from "./store";

/** The workspace answers at once; the slow part (its agents stopping) goes on after. A margin for a slow link. */
const REMOVE_MS = 20_000;

type Unsaved = ReadonlyArray<{ readonly path: string; readonly branch?: string | undefined }>;

export interface RemoveTarget {
  readonly machineId: string;
  readonly projectId: string;
  readonly title: string;
  readonly path: string;
  /**
   * Its worktrees as just read: `unsaved` are the ones holding uncommitted changes; `plain` is a project that is a
   * folder rather than a git repo, with no branches or pull requests. Absent, the dialog reads them itself.
   */
  readonly deleting?: {
    readonly unsaved: Unsaved;
    readonly plain?: boolean;
  };
}

/** Its worktrees' check: being read, read (with the ones it would lose work in), or not possible now and why. */
type Check = { readonly t: "reading" } | { readonly t: "read"; readonly unsaved: Unsaved } | { readonly t: "blocked"; readonly why: string };

/** Reads the bot's worktrees fresh as the dialog opens, unless its caller already did. */
function useWorktreeCheck(project: RemoveTarget | null): Check {
  const data = useDataLayer();
  const [read, setRead] = useState<{ key: string; check: Check } | null>(null);
  const key = project === null ? null : `${project.machineId}/${project.projectId}`;
  const given = project?.deleting;
  // Closed, the read goes with it: opening again, on this bot too, waits for a fresh one before Delete is on, since
  // its worktrees may hold new work by then.
  const [openOn, setOpenOn] = useState(key);
  if (openOn !== key) {
    setOpenOn(key);
    if (key === null) setRead(null);
  }
  useEffect(() => {
    if (project === null || key === null || given !== undefined) return;
    let gone = false;
    void data.call("project_settings_get", { machineId: project.machineId, projectId: project.projectId }).then((out) => {
      if (gone) return;
      const settings = out.ok ? out.output.settings : undefined;
      const check: Check = !out.ok
        ? { t: "blocked", why: out.error.message }
        : settings?.worktrees === undefined
          ? { t: "blocked", why: settings?.worktreesUnknown ?? "its machine hasn't listed them yet." }
          : { t: "read", unsaved: unsavedWorktrees(settings).map((w) => ({ path: w.path, branch: w.branch })) };
      setRead({ key, check });
    });
    return () => {
      gone = true;
    };
    // One read per bot the dialog opens on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, given === undefined]);
  if (given !== undefined) return { t: "read", unsaved: given.unsaved };
  return read !== null && read.key === key ? read.check : { t: "reading" };
}

export function RemoveProjectDialog({ project, onClose, onRemoved }: { project: RemoveTarget | null; onClose: () => void; onRemoved?: () => void }) {
  const data = useDataLayer();
  const [busy, setBusy] = useState(false);
  const [folderToo, setFolderToo] = useState(false);
  const [error, setError] = useState<{ message: string; fix?: string } | null>(null);
  const check = useWorktreeCheck(project);
  const everyone = useEveryone();
  const summary = useData((d) => (project === null ? undefined : d.projects[projectKey(project)]));
  // A folder rather than a git repo: the hub knows no repo of its own.
  const plain = project?.deleting?.plain ?? (project === null ? true : !(summary?.repos ?? []).some((r) => isOwn(r, project)));

  const close = () => {
    setBusy(false);
    setError(null);
    setFolderToo(false);
    onClose();
  };

  const remove = async (p: RemoveTarget) => {
    setBusy(true);
    setError(null);
    const out = await data.call(
      "project_remove",
      {
        machineId: p.machineId,
        projectId: p.projectId,
        removeWorktrees: true,
        ...(folderToo ? { removeFolder: true } : {}),
      },
      { timeoutMs: REMOVE_MS },
    );
    setBusy(false);
    if (!out.ok) {
      setError(out.error.fix ? { message: out.error.message, fix: out.error.fix } : { message: out.error.message });
      return;
    }
    close();
    onRemoved?.();
    if (folderToo || p.machineId === RUNNER_ID) {
      toast({ title: `${p.title} deleted`, description: "Its folder is gone too." });
      return;
    }
    // Its folder is still there, so a new bot can start in it again: as a new one, with nothing it had.
    toast({
      title: `${p.title} deleted`,
      description: plain ? "Its folder stays." : "Its checkout and branches stay.",
      action: { label: "Add the folder again", onClick: () => openAddProject({ text: p.path }) },
    });
  };

  const words = project === null ? null : deleteWords(project.title, project.machineId === RUNNER_ID, tilde(project.path), everyone);
  const unsaved = check.t === "read" ? check.unsaved : [];
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      title={project ? `Delete ${project.title}?` : ""}
      description={words?.message ?? ""}
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy || check.t !== "read"} onClick={() => project && void remove(project)}>
            {busy ? "Deleting…" : "Delete"}
          </Button>
        </>
      }
    >
      {project && words ? (
        <>
          {unsaved.length > 0 ? (
            <div role="alert">
              <Text tone="warning">
                {unsaved.length === 1 ? "This working copy has" : "These working copies have"} changes that were never committed, and they are lost:
              </Text>
              <ul>
                {unsaved.map((w) => (
                  <li key={w.path}>
                    <Text size="sm" mono>
                      {w.branch ?? w.path}
                    </Text>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {check.t === "reading" ? (
            <Text as="p" size="sm" tone="quiet">
              Checking its working copies for unsaved work…
            </Text>
          ) : null}
          {check.t === "blocked" ? (
            <Text as="p" size="sm" tone="warning">
              <HubText>{`Its working copies can't be checked for unsaved work right now: ${check.why} Delete it once they can.`}</HubText>
            </Text>
          ) : null}
          {words.folder === undefined ? null : (
            <Checkbox checked={folderToo} onCheckedChange={(on) => setFolderToo(on === true)} disabled={busy} label={words.folder.label} description={words.folder.note} />
          )}
        </>
      ) : null}
      {error ? (
        <div role="alert">
          <Text tone="danger">
            <HubText>{error.message}</HubText>
          </Text>
          {error.fix ? (
            <Text as="p" tone="quiet">
              <HubText>{error.fix}</HubText>
            </Text>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}
