// @vitest-environment happy-dom
// You › Your memory against a hub that keeps the person's memory: a person edits an entry, deletes one and undoes the
// delete from its toast, and edits the whole file as text, past the cap too; topics open as their own page in the list's place, and the last tidy's
// line sits on top with its Undo. The same cards serve a
// project's files and the hub's Shared memory (Memory.tsx).
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { MemoryFile, MemoryGetOutput, MemorySetInput } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { heldOnReload } from "../../src/held";
import { UiProvider } from "../../ui";
import { DetailHost } from "./ListDetail";
import { YourMemory } from "./Memory";
import { domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const dom = domRoot();

const AT = "2026-10-19T10:21:00.000Z";

/** A hub with user.md as `text`, a note for the line the lead wrote, and every memory_set kept. */
async function mount(text: string, refuse?: HubError, extra: Partial<MemoryGetOutput> = {}) {
  const hub = {
    text,
    sets: [] as MemorySetInput[],
    calls: [] as { tool: string; input: unknown }[],
    /** Leaves the page, or opens it again, in the same window. */
    show: async (open: boolean) => {
      act(() => dom.root.render(page(open)));
      await settle();
    },
  };
  const user = (): MemoryFile => ({
    scope: "user",
    text: hub.text,
    chars: Array.from(hub.text).length,
    cap: 4000,
    notes: [{ text: "Concise. State first.", at: AT, projectRef: project, messageId: "m12" }],
  });
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const api: HubApi = {
    call: (tool, input) => {
      hub.calls.push({ tool, input });
      if (tool === "memory_set") {
        if (refuse) return Promise.resolve({ ok: false, error: refuse });
        const set = input as MemorySetInput;
        // Written a moment later, as over the link: a second click lands while the first write is out.
        return new Promise((done) =>
          setTimeout(() => {
            hub.sets.push(set);
            // A topic saved empty is gone, as on the hub.
            if (set.topic === undefined) hub.text = set.text;
            else extra.userFiles = (extra.userFiles ?? []).map((f) => (f.topic === set.topic ? { ...f, text: set.text } : f)).filter((f) => f.text !== "");
            done({ ok: true, output: { file: user() } });
          }, 0),
        );
      }
      if (tool === "memory_get") return Promise.resolve({ ok: true, output: { user: user(), ...extra } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(api);
  const page = (open: boolean) => (
    <UiProvider>
      <DataProvider layer={layer}>
        <DetailHost>{open ? <YourMemory /> : null}</DetailHost>
      </DataProvider>
    </UiProvider>
  );
  await act(async () => {
    dom.root.render(page(true));
    await Promise.resolve();
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  return hub;
}

/** Lets the queries, calls and refetches finish. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });

const button = (name: string): HTMLButtonElement => {
  const found = Array.from(document.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === name || b.textContent.trim() === name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
};

const click = async (name: string) => {
  act(() => {
    button(name).click();
  });
  await settle();
};

const type = (field: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  act(() => {
    const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const textarea = (label: string): HTMLTextAreaElement => {
  const found = Array.from(document.querySelectorAll("textarea")).find(
    (t) => t.getAttribute("aria-label") === label || (t.id !== "" && document.querySelector(`label[for="${t.id}"]`)?.textContent === label),
  );
  if (!found) throw new Error(`no textarea ${label}`);
  return found;
};

const FILE = "# Style\n- Concise. State first.\n- No npm.\n- Never estimate time.\n";

it("links a bot's memory source but leaves a setup rule from before the first bot unlinked", async () => {
  const text = "- Agents run on Opus.\n- Concise. State first.\n";
  await mount(text, undefined, {
    user: {
      scope: "user",
      text,
      chars: text.length,
      cap: 4000,
      notes: [
        { text: "Agents run on Opus.", at: AT, projectRef: { machineId: "hosted", projectId: "workspace" }, messageId: "m11" },
        { text: "Concise. State first.", at: AT, projectRef: project, messageId: "m12" },
      ],
    },
  });
  const row = (line: string) => button(`Edit “${line}”`).closest("li");
  expect(row("Agents run on Opus.")?.querySelector("a, [aria-label*='in workspace']")).toBeNull();
  expect(row("Concise. State first.")?.querySelector("a[aria-label$='in storefront']")?.getAttribute("href")).toContain("activity");
});

it("applies two quick deletes one after the other, so the second never puts the first back", async () => {
  const hub = await mount(FILE);
  act(() => {
    button("Delete “No npm.”").click();
    button("Delete “Never estimate time.”").click();
  });
  await settle();
  expect(hub.sets.map((x) => x.text)).toEqual(["# Style\n- Concise. State first.\n- Never estimate time.\n", "# Style\n- Concise. State first.\n"]);
  expect(hub.text).toBe("# Style\n- Concise. State first.\n");
});

it("builds an edit from the file as the hub has it now, keeping what the lead wrote since the page read it", async () => {
  const hub = await mount(FILE);
  hub.text = `- Plain words.\n${FILE}`;
  await click("Edit “No npm.”");
  type(textarea("Edit the entry in your memory"), "No npm: use pnpm.");
  await click("Save");
  expect(hub.text).toBe("- Plain words.\n# Style\n- Concise. State first.\n- No npm: use pnpm.\n- Never estimate time.\n");
});

it("keeps what the bot added while the whole file was edited as text: nothing is written until both are seen", async () => {
  const hub = await mount(FILE);
  await click("Edit as text");
  type(textarea("All of your memory"), FILE.replace("- No npm.", "- No npm: use pnpm."));
  hub.text = `${FILE}- Plain words.\n`;
  await click("Save");
  expect(hub.sets).toEqual([]);
  expect(textarea("All of your memory").value).toBe("# Style\n- Concise. State first.\n- No npm: use pnpm.\n- Never estimate time.\n- Plain words.\n");
  expect(document.body.textContent).toContain("this file changed since you opened it");
  await click("Save");
  expect(hub.text).toBe("# Style\n- Concise. State first.\n- No npm: use pnpm.\n- Never estimate time.\n- Plain words.\n");
  // Saved: nothing left to save.
  expect(document.body.textContent).toContain("Saved. New sessions get it.");
  expect(Array.from(document.querySelectorAll("button")).some((b) => b.textContent === "Save")).toBe(false);
});

it("keeps an unsaved line and an unsaved file when the page is left, until they are saved or cancelled", async () => {
  const hub = await mount(FILE);
  await click("Edit “No npm.”");
  type(textarea("Edit the entry in your memory"), "No npm: use pnpm.");
  await hub.show(false);
  expect(heldOnReload()).toBe(true);
  // The bot adds a line above it meanwhile.
  hub.text = `- Plain words.\n${FILE}`;
  await hub.show(true);
  expect(textarea("Edit the entry in your memory").value).toBe("No npm: use pnpm.");
  await click("Save");
  expect(hub.text).toContain("- No npm: use pnpm.");
  await click("Edit as text");
  type(textarea("All of your memory"), "- Only this.\n");
  await hub.show(false);
  await hub.show(true);
  expect(textarea("All of your memory").value).toBe("- Only this.\n");
  await click("Discard changes");
  await hub.show(false);
  expect(heldOnReload()).toBe(false);
});

it("keeps what you typed over a line the bot took out meanwhile, saying so", async () => {
  const hub = await mount(FILE);
  await click("Edit “No npm.”");
  type(textarea("Edit the entry in your memory"), "No npm: use pnpm.");
  await hub.show(false);
  hub.text = FILE.replace("- No npm.\n", "");
  await hub.show(true);
  // A write reads the file again.
  await click("Delete “Never estimate time.”");
  expect(textarea("Edit the entry in your memory").value).toBe("No npm: use pnpm.");
  expect(document.body.textContent).toContain("no longer in it");
  await click("Cancel");
  expect(document.querySelector("textarea")).toBeNull();
});

const styleTopic = (): MemoryFile => ({ scope: "user", topic: "style", text: "- Plain words.\n- No emoji.\n", chars: 27, cap: 4000, notes: [] });

/** Edit as text on the topic's own page, which is after the list's in the document. */
const topicAsText = async () => {
  act(() => {
    Array.from(document.querySelectorAll("button")).findLast((b) => b.textContent === "Edit as text")?.click();
  });
  await settle();
};

it("drops a line's unsaved edit with the topic you delete, so nothing holds a reload", async () => {
  await mount(FILE, undefined, { userFiles: [styleTopic()] });
  await click("style");
  await click("Edit “Plain words.”");
  type(textarea("Edit the entry in style.md"), "Plain words, short ones.");
  await topicAsText();
  await click("Delete style.md");
  expect(document.querySelector('[data-memory-topic="style"]')).toBeNull();
  expect(heldOnReload()).toBe(false);
});

it.each(["a line", "the whole file"])("keeps what you typed over %s of a topic the bot deleted, to save or drop", async (over) => {
  const extra: Partial<MemoryGetOutput> = { userFiles: [styleTopic()] };
  const hub = await mount(FILE, undefined, extra);
  const label = over === "a line" ? "Edit the entry in style.md" : "All of style.md";
  await click("style");
  await (over === "a line" ? click("Edit “Plain words.”") : topicAsText());
  type(textarea(label), "- Plain words, short ones.");
  await hub.show(false);
  // The bot deletes the topic; the page reads the files again after a write.
  extra.userFiles = [];
  await hub.show(true);
  await click("Delete “No npm.”");
  expect(document.querySelector('[data-memory-topic="style"]')?.textContent).toContain("not saved");
  await click("style");
  expect(textarea(label).value).toBe("- Plain words, short ones.");
  await click(over === "a line" ? "Cancel" : "Discard changes");
  expect(document.querySelector('[data-memory-topic="style"]')).toBeNull();
  expect(heldOnReload()).toBe(false);
});

it("shows a topic whole, not filtered by the search that led to it, and marks one with unsaved text", async () => {
  const topic: MemoryFile = { scope: "user", topic: "style", text: "- Plain words.\n- No emoji.\n", chars: 27, cap: 4000, notes: [] };
  await mount(FILE, undefined, { userFiles: [topic] });
  const search = document.querySelector<HTMLInputElement>('input[type="search"]');
  if (!search) throw new Error("no search");
  type(search, "emoji");
  await click("style");
  expect(button("Edit “Plain words.”")).toBeDefined();
  await click("Edit “Plain words.”");
  type(textarea("Edit the entry in style.md"), "Plain words, short ones.");
  await click("Back to Memory");
  expect(document.querySelector('[data-memory-topic="style"]')?.textContent).toContain("not saved");
});
