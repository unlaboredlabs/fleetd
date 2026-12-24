// What saving a file says, wherever it was saved from: that it is saved, with a way to see it in its folder, or why it
// isn't. The folder never opens by itself: its window would cover the app while the person goes on typing. Quiet when
// the save was cancelled, and on the web, whose browser shows its own downloads.
import type { SaveOutcome } from "../../../shared/hub";
import { toast } from "../../ui";

const show = async (path: string) => {
  const out = await window.fleetd.files.show(path).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
  if (!out.ok) toast({ tone: "danger", title: "Couldn’t show the file", description: out.message });
};

/** `name`: the file's, for a save that failed. `to`: where it went, when the person didn't pick it ("Downloads"). */
export const saySaved = (out: SaveOutcome, name: string, to?: string): void => {
  if (!out.ok) {
    if (out.cancelled !== true) toast({ tone: "danger", title: `Couldn’t save ${name}`, description: out.message });
    return;
  }
  if (!("path" in out)) return;
  toast({
    tone: "success",
    title: to === undefined ? `Saved ${out.name}` : `Saved ${out.name} to ${to}`,
    action: { label: window.fleetd.platform === "darwin" ? "Show in Finder" : "Show in folder", onClick: () => void show(out.path) },
  });
};
