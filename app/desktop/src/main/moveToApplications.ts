// Move to Applications (Mac S3): an app opened straight from the disk image or Downloads runs from a read-only copy
// macOS makes for each launch (App Translocation), where the updater can't replace it, so it never updates. Once its
// window shows, a release build outside /Applications asks to move itself there; Move relaunches it from there. "Don't
// ask again" is kept in the app's data, and a copy of fleetd already running in /Applications is never replaced. Every
// box is a sheet on that window: one with no parent runs modal inside the call on macOS and holds the main process,
// so the app's workspaces and updater stood still while the question was open.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, type BaseWindow } from "electron";
import { showMessageBox } from "./dialogs";

/** Whether to ask: a Mac release build outside /Applications that wasn't told not to, and isn't on sample data. */
export const shouldOfferMove = (s: { readonly mac: boolean; readonly release: boolean; readonly inApplications: boolean; readonly declined: boolean; readonly fixture: boolean }): boolean =>
  s.mac && s.release && !s.inApplications && !s.declined && !s.fixture;

/** What to do when /Applications holds a fleetd already: replace an old copy, never one that is running. */
export const replaceOnConflict = (conflict: "exists" | "existsAndRunning"): boolean => conflict === "exists";

const file = (): string => join(app.getPath("userData"), "move-to-applications.json");

const declined = (): boolean => {
  try {
    return (JSON.parse(readFileSync(file(), "utf8")) as { declined?: unknown }).declined === true;
  } catch {
    return false;
  }
};

/** Asks on `parent`, the window just shown, and moves when the person says so: true when the app is moving (it quits
 * and opens again from there). */
export const offerMoveToApplications = async (parent: BaseWindow, opts: { readonly release: boolean; readonly fixture: boolean }): Promise<boolean> => {
  const mac = process.platform === "darwin";
  if (!shouldOfferMove({ mac, release: opts.release, inApplications: mac && app.isInApplicationsFolder(), declined: mac && declined(), fixture: opts.fixture })) return false;
  const answer = await showMessageBox(parent, {
    type: "question",
    message: "Move fleetd to Applications?",
    detail: "fleetd can only update itself from the Applications folder. It opens again from there.",
    buttons: ["Move to Applications", "Not Now"],
    defaultId: 0,
    cancelId: 1,
    checkboxLabel: "Don't ask again",
    noLink: true,
  });
  if (answer.response !== 0) {
    if (answer.checkboxChecked) {
      try {
        writeFileSync(file(), JSON.stringify({ declined: true }));
      } catch {
        // Not kept: it asks again next launch.
      }
    }
    return false;
  }
  const seen = { running: false };
  try {
    const moving = app.moveToApplicationsFolder({
      conflictHandler: (conflict) => {
        seen.running = conflict === "existsAndRunning";
        return replaceOnConflict(conflict);
      },
    });
    if (!moving && seen.running)
      await showMessageBox(parent, {
        type: "info",
        message: "fleetd is open from Applications already",
        detail: "Quit that one first, then open this one again to move it. Or use the one in Applications.",
        noLink: true,
      });
    return moving;
  } catch (error) {
    await showMessageBox(parent, {
      type: "warning",
      message: "fleetd couldn't move itself",
      detail: `Drag fleetd to the Applications folder in Finder, then open it from there. (${error instanceof Error ? error.message : String(error)})`,
      noLink: true,
    });
    return false;
  }
};
